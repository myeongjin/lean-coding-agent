// 원장의 상태 전이와 불변식. 외부 호출이 없는 순수 함수만 둔다.
import { createHash } from "node:crypto";
import type { Env, EventBody, Item, ItemKind, LedgerEvent, Op, Source, SourceRef, State } from "./types.ts";

const PREFIX: Record<ItemKind, string> = {
	requirement: "R",
	decision: "D",
	observation: "O",
	assumption: "A",
	question: "Q",
};

/** Lean 명제를 가져야 하는 종류 */
export const PROP_KINDS: ItemKind[] = ["requirement", "decision", "assumption"];

export function hash(...parts: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

export function emptyState(): State {
	return {
		vocab: { types: [], fields: [] },
		items: {},
		order: [],
		counters: {},
		consistency: { status: "empty", basis: hash([], []) },
		implProofs: {},
		bindings: {},
		comparisons: {},
		gaps: [],
		settled: {},
		restorePoints: [],
		seq: 0,
	};
}

export function reduce(state: State, ev: EventBody): State {
	const s: State = structuredClone(state);
	s.seq++;
	switch (ev.type) {
		case "vocab_extended":
			if (ev.types) s.vocab.types.push(ev.types);
			s.vocab.fields.push(...ev.fields);
			break;
		case "item_added": {
			const item = structuredClone(ev.item);
			s.items[item.id] = item;
			s.order.push(item.id);
			const n = Number(item.id.slice(1));
			s.counters[item.kind] = Math.max(s.counters[item.kind] ?? 0, n);
			break;
		}
		case "item_formalized":
			s.items[ev.id].lean = ev.lean;
			s.items[ev.id].status = "active";
			break;
		case "item_status":
			s.items[ev.id].status = ev.status;
			if (ev.status === "superseded") s.items[ev.id].supersededBy = ev.by;
			break;
		case "check_failed":
			if (s.items[ev.id]) s.items[ev.id].failures.push(ev.log);
			break;
		case "impl_set":
			s.impl = ev.impl;
			break;
		case "consistency_set":
			s.consistency = ev.consistency;
			break;
		case "impl_proof_set":
			s.implProofs[ev.proof.item] = ev.proof;
			break;
		case "gap_recorded":
			s.gaps.push(ev.gap);
			break;
		case "binding_set":
			s.bindings[ev.binding.field] = ev.binding;
			break;
		case "comparison_set":
			s.comparisons[ev.comparison.field] = ev.comparison;
			break;
		case "message_settled":
			s.settled[`${ev.session}:${ev.message}`] = true;
			break;
		case "restore_point":
			s.restorePoints.push(ev.ref);
			break;
	}
	return s;
}

export function replay(events: EventBody[]): State {
	return events.reduce(reduce, emptyState());
}

// ---------- 조회 ----------

export function itemsOf(state: State, pred: (i: Item) => boolean): Item[] {
	return state.order.map((id) => state.items[id]).filter(pred);
}

/** 유효한 요구·결정·가정 가운데 Lean 명제가 있는 것 (Γ) */
export function activeProps(state: State): Item[] {
	return itemsOf(state, (i) => i.status === "active" && PROP_KINDS.includes(i.kind) && !!i.lean);
}

/** Lean 구현이 만족해야 하는 항목: 유효한 요구와 결정 */
export function targets(state: State): Item[] {
	return activeProps(state).filter((i) => i.kind !== "assumption");
}

export function openQuestions(state: State): Item[] {
	return itemsOf(state, (i) => i.kind === "question" && i.status === "active");
}

export function proposed(state: State): Item[] {
	return itemsOf(state, (i) => i.status === "proposed" && PROP_KINDS.includes(i.kind));
}

export function propsBasis(state: State): string {
	return hash(
		state.vocab,
		activeProps(state).map((i) => [i.id, i.lean]),
	);
}

export function implBasis(state: State, itemId: string, uses: string[]): string {
	return hash(state.vocab, state.items[itemId]?.lean, state.impl, uses.map((u) => state.items[u]?.lean));
}

/** 구현이 System의 모든 필드를 채웠는지. 어휘가 늘면 다시 채워야 한다 */
export function implComplete(state: State): boolean {
	return !!state.impl && state.vocab.fields.every((f) => f.name in state.impl!.fields);
}

export function isProved(state: State, itemId: string): boolean {
	const p = state.implProofs[itemId];
	if (!p || !implComplete(state)) return false;
	if (!p.uses.every((u) => state.items[u]?.status === "active")) return false;
	return p.basis === implBasis(state, itemId, p.uses);
}

/** 명제가 쓰는 System 필드 */
export function fieldsUsed(state: State, lean: string): string[] {
	const names = new Set(state.vocab.fields.map((f) => f.name));
	const used = new Set<string>();
	for (const m of lean.matchAll(/\bs\.([A-Za-z_][A-Za-z0-9_']*)/g)) if (names.has(m[1])) used.add(m[1]);
	return [...used];
}

export function comparisonBasis(state: State, field: string): string {
	return hash(state.impl, state.bindings[field]);
}

export type ReqStatus = "open" | "proved" | "met" | "mismatch";

/** 5.3절의 요구별 상태. workspace는 현재 작업 폴더의 지문 */
export function requirementStatus(state: State, itemId: string, workspace: string): ReqStatus {
	if (!isProved(state, itemId)) return "open";
	const fields = fieldsUsed(state, state.items[itemId].lean ?? "");
	let met = fields.length > 0;
	for (const f of fields) {
		const c = state.comparisons[f];
		if (!c || c.basis !== comparisonBasis(state, f) || c.workspace !== workspace) {
			met = false;
			continue;
		}
		if (!c.ok) return "mismatch";
	}
	return met ? "met" : "proved";
}

/** 개발을 시작해도 되는지. 안 되면 이유를 돌려준다 */
export function cleanliness(state: State): { clean: boolean; reasons: string[] } {
	const reasons: string[] = [];
	for (const i of proposed(state)) reasons.push(`${i.id}: 아직 Lean 명제로 옮기지 못했습니다 ("${i.text}")`);
	const c = state.consistency;
	if (c.status === "conflict") reasons.push(`요구가 충돌합니다: ${c.items.join(", ")}`);
	if (c.status === "unknown" || (c.status !== "empty" && c.basis !== propsBasis(state)))
		reasons.push("요구들이 양립하는지 아직 확인하지 못했습니다");
	if (c.status === "empty" && activeProps(state).length > 0) reasons.push("요구들이 양립하는지 아직 확인하지 못했습니다");
	for (const q of openQuestions(state)) reasons.push(`${q.id}: 답이 필요한 질문이 있습니다 ("${q.text}")`);
	return { clean: reasons.length === 0, reasons };
}

export function allProved(state: State): boolean {
	const t = targets(state);
	if (t.length === 0) return true;
	return implComplete(state) && t.every((i) => isProved(state, i.id));
}

export function needsUser(state: State): boolean {
	return state.consistency.status === "conflict" || openQuestions(state).length > 0;
}

export function unsettled(state: State, session: string, labels: string[]): string[] {
	return labels.filter((l) => !state.settled[`${session}:${l}`]);
}

// ---------- 변경안 검증 (불변식) ----------

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

function userSource(ref: SourceRef | undefined, context: string[] | undefined, env: Env, errors: string[], where: string): Source | undefined {
	if (!ref) return undefined;
	const text = env.userMessage(ref.message);
	if (text === undefined) {
		errors.push(`${where}: ${ref.message}은 사용자 메시지가 아닙니다. 출처는 사용자 메시지여야 합니다.`);
		return undefined;
	}
	const quote = norm(ref.quote ?? "");
	if (!quote || !norm(text).includes(quote)) {
		errors.push(`${where}: 인용문 "${ref.quote}"이 ${ref.message}의 원문에 없습니다. 원문을 그대로 인용해야 합니다.`);
		return undefined;
	}
	for (const c of context ?? []) {
		if (!/^m\d+$/.test(c)) errors.push(`${where}: context "${c}"는 메시지 번호(m3)여야 합니다.`);
	}
	return { by: "user", session: env.session, message: ref.message, quote: ref.quote, ...(context?.length ? { context } : {}) };
}

export type Plan = { events: EventBody[]; errors: string[]; added: string[] };

/**
 * 변경안을 검증하고 이벤트로 바꾼다. Lean 검사는 하지 않는다.
 * errors가 하나라도 있으면 전체를 거부해야 한다.
 */
export function plan(state: State, ops: Op[], env: Env): Plan {
	const errors: string[] = [];
	const events: EventBody[] = [];
	const added: string[] = [];
	let draft = state;
	const push = (ev: EventBody) => {
		events.push(ev);
		draft = reduce(draft, ev);
	};
	const settle = (message: string) => {
		if (!draft.settled[`${env.session}:${message}`]) push({ type: "message_settled", session: env.session, message });
	};

	ops.forEach((op, idx) => {
		const where = `ops[${idx}] ${op.op}`;
		switch (op.op) {
			case "extend_vocab": {
				const fields = op.fields ?? [];
				for (const f of fields) {
					if (!/^[A-Za-z_][A-Za-z0-9_']*$/.test(f.name ?? "")) errors.push(`${where}: 필드 이름 "${f.name}"이 올바르지 않습니다.`);
					else if (draft.vocab.fields.some((x) => x.name === f.name)) errors.push(`${where}: 필드 "${f.name}"은 이미 있습니다. 타입을 바꾸려면 새 이름으로 추가하세요.`);
					if (!f.type?.trim()) errors.push(`${where}: 필드 "${f.name}"의 타입이 없습니다.`);
				}
				if (!fields.length && !op.types?.trim()) errors.push(`${where}: types나 fields가 필요합니다.`);
				if (!errors.length) push({ type: "vocab_extended", types: op.types?.trim() || undefined, fields });
				break;
			}
			case "add": {
				if (!op.text?.trim()) errors.push(`${where}: text가 필요합니다.`);
				if (!PREFIX[op.kind]) {
					errors.push(`${where}: kind "${op.kind}"를 알 수 없습니다.`);
					break;
				}
				let source: Source | undefined;
				const user = userSource(op.source, op.context, env, errors, where);
				if (op.kind === "requirement") {
					if (!op.source) errors.push(`${where}: 요구의 출처는 사용자 메시지여야 합니다 (source.message, source.quote).`);
					source = user;
				} else if (op.kind === "observation") {
					if (!op.run || !env.runExists(op.run)) errors.push(`${where}: 관찰은 실제 도구 실행 기록(run)을 가리켜야 합니다.`);
					else source = { by: "tool", run: op.run };
				} else {
					source = user ?? (op.reason?.trim() ? { by: "agent", reason: op.reason } : undefined);
					if (!source && !op.source) errors.push(`${where}: source(사용자 인용)나 reason(에이전트의 근거)이 필요합니다.`);
				}
				const supersedes = op.supersedes ?? [];
				for (const id of supersedes) {
					const old = draft.items[id];
					if (!old) errors.push(`${where}: 대체할 항목 ${id}가 없습니다.`);
					else if (old.status !== "active" && old.status !== "proposed") errors.push(`${where}: ${id}는 이미 ${old.status} 상태입니다.`);
					else if (old.kind === "requirement" && (op.kind !== "requirement" || !user))
						errors.push(`${where}: 요구 ${id}를 바꾸려면 사용자의 말을 출처로 한 새 요구가 필요합니다.`);
				}
				for (const id of op.resolves ?? []) {
					const q = draft.items[id];
					if (!q || q.kind !== "question") errors.push(`${where}: resolves의 ${id}는 질문이 아닙니다.`);
					else if (!user) errors.push(`${where}: 질문 ${id}를 닫으려면 사용자의 답을 source로 인용해야 합니다.`);
				}
				if (op.kind === "assumption" && op.lean) {
					const same = itemsOf(draft, (i) => i.kind === "requirement" && i.status === "active" && !!i.lean && norm(i.lean) === norm(op.lean!));
					if (same.length) errors.push(`${where}: 요구 ${same[0].id}를 그대로 반복한 가정은 받을 수 없습니다.`);
				}
				if (!source || errors.length) break;
				const id = `${PREFIX[op.kind]}${(draft.counters[op.kind] ?? 0) + 1}`;
				const hasProp = PROP_KINDS.includes(op.kind);
				const lean = hasProp ? op.lean?.trim() || undefined : undefined;
				const item: Item = {
					id,
					kind: op.kind,
					text: op.text.trim(),
					source,
					lean,
					status: hasProp && !lean ? "proposed" : "active",
					supersedes,
					failures: [],
				};
				push({ type: "item_added", item });
				added.push(id);
				for (const old of supersedes) push({ type: "item_status", id: old, status: "superseded", by: id });
				for (const q of op.resolves ?? []) push({ type: "item_status", id: q, status: "resolved", by: id, source });
				if (source.by === "user") {
					settle(source.message);
				}
				break;
			}
			case "formalize": {
				const it = draft.items[op.id];
				if (!it) errors.push(`${where}: ${op.id}가 없습니다.`);
				else if (it.status !== "proposed") errors.push(`${where}: ${op.id}는 proposed 상태가 아닙니다. 명제를 바꾸려면 새 항목으로 대체하세요.`);
				else if (!op.lean?.trim()) errors.push(`${where}: lean이 필요합니다.`);
				else push({ type: "item_formalized", id: op.id, lean: op.lean.trim() });
				break;
			}
			case "retract": {
				const it = draft.items[op.id];
				if (!it) {
					errors.push(`${where}: ${op.id}가 없습니다.`);
					break;
				}
				if (it.status !== "active" && it.status !== "proposed") errors.push(`${where}: ${op.id}는 이미 ${it.status} 상태입니다.`);
				const user = userSource(op.source, undefined, env, errors, where);
				if (it.kind === "requirement" && !op.source) errors.push(`${where}: 요구를 철회하려면 사용자의 말을 인용해야 합니다.`);
				const source: Source | undefined = user ?? (op.reason?.trim() && it.kind !== "requirement" ? { by: "agent", reason: op.reason } : undefined);
				if (!source && !errors.length) errors.push(`${where}: source나 reason이 필요합니다.`);
				if (!source || errors.length) break;
				push({ type: "item_status", id: op.id, status: "retracted", source });
				if (source.by === "user") settle(source.message);
				break;
			}
			case "resolve": {
				const it = draft.items[op.id];
				if (!it || it.kind !== "question") errors.push(`${where}: ${op.id}는 질문이 아닙니다.`);
				else if (it.status !== "active") errors.push(`${where}: ${op.id}는 이미 닫혔습니다.`);
				const user = userSource(op.source, undefined, env, errors, where);
				if (!user || errors.length) break;
				push({ type: "item_status", id: op.id, status: "resolved", source: user });
				if (user.by === "user") settle(user.message);
				break;
			}
			case "implement": {
				const fields: Record<string, string> = { ...(draft.impl?.fields ?? {}) };
				for (const f of op.fields ?? []) {
					if (!draft.vocab.fields.some((x) => x.name === f.name)) errors.push(`${where}: System에 "${f.name}" 필드가 없습니다.`);
					else if (!f.value?.trim()) errors.push(`${where}: "${f.name}"의 값이 없습니다.`);
					else fields[f.name] = f.value.trim();
				}
				const missing = draft.vocab.fields.filter((f) => !(f.name in fields)).map((f) => f.name);
				if (missing.length) errors.push(`${where}: 구현에 빠진 필드가 있습니다: ${missing.join(", ")}`);
				if (!errors.length) push({ type: "impl_set", impl: { fields, helpers: op.helpers?.trim() ?? draft.impl?.helpers ?? "" } });
				break;
			}
			case "prove": {
				if (op.kind === "impl") {
					const it = draft.items[op.item ?? ""];
					if (!it || !targets(draft).some((t) => t.id === it.id)) errors.push(`${where}: item은 유효한 요구나 결정이어야 합니다.`);
					if (!draft.impl) errors.push(`${where}: Lean 구현이 아직 없습니다. implement를 먼저 하세요.`);
					for (const u of op.uses ?? []) {
						const a = draft.items[u];
						if (!a || a.kind !== "assumption" || a.status !== "active" || !a.lean)
							errors.push(`${where}: 증명의 전제로는 유효한 가정만 쓸 수 있습니다 (${u}).`);
					}
					if (!op.proof?.trim()) errors.push(`${where}: proof가 필요합니다.`);
				} else if (op.kind === "conflict") {
					const ids = op.items ?? [];
					if (ids.length < 1) errors.push(`${where}: items가 필요합니다.`);
					for (const id of ids) if (!activeProps(draft).some((p) => p.id === id)) errors.push(`${where}: ${id}는 유효한 명제가 아닙니다.`);
					if (!op.proof?.trim()) errors.push(`${where}: proof가 필요합니다.`);
				} else if (op.kind === "consistency") {
					if (!op.witness?.trim()) errors.push(`${where}: witness(System 값)가 필요합니다.`);
				} else if (op.kind === "gap") {
					if (!op.witness?.trim() || !op.claim?.trim() || !op.text?.trim())
						errors.push(`${where}: witness, claim, text(빈틈을 쉬운 말로 푼 질문)가 필요합니다.`);
				} else errors.push(`${where}: kind를 알 수 없습니다.`);
				break; // 이벤트는 Lean 검사 뒤에 엔진이 만든다
			}
			case "bind": {
				if (!draft.vocab.fields.some((x) => x.name === op.field)) errors.push(`${where}: System에 "${op.field}" 필드가 없습니다.`);
				if (!op.call?.trim() || !op.command?.trim()) errors.push(`${where}: call과 command가 필요합니다.`);
				const params = op.params ?? [];
				for (const p of params) {
					if (!op.call?.includes(`{${p.name}}`)) errors.push(`${where}: call에 {${p.name}}이 없습니다.`);
					if (p.type === "enum" && !p.values?.length) errors.push(`${where}: enum 인자 "${p.name}"에는 values가 필요합니다.`);
					if (p.type === "string" && !p.values?.length) errors.push(`${where}: string 인자 "${p.name}"에는 values(예시 입력)가 필요합니다.`);
				}
				if (!errors.length) push({ type: "binding_set", binding: { field: op.field, call: op.call.trim(), params, command: op.command.trim(), compare: op.compare ?? "eq" } });
				break;
			}
			case "no_change": {
				if (env.userMessage(op.message) === undefined) errors.push(`${where}: ${op.message}은 사용자 메시지가 아닙니다.`);
				else settle(op.message);
				break;
			}
			default:
				errors.push(`ops[${idx}]: op "${(op as { op: string }).op}"를 알 수 없습니다.`);
		}
	});

	return { events: errors.length ? [] : events, errors, added };
}

export function stamp(events: EventBody[], fromSeq: number, now = new Date()): LedgerEvent[] {
	return events.map((e, i) => ({ ...e, seq: fromSeq + i + 1, ts: now.toISOString() }));
}
