// 변경안 적용, Lean 검사, 단계 판단을 잇는다. pi에 의존하지 않는다.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { compareField, type Exec } from "../diff/compare.ts";
import { guard } from "../lean/guard.ts";
import { conflictBlock, gapBlocks, implProofBlock, prelude, vacuityBlocks, witnessBlocks } from "../lean/render.ts";
import { type Block, type BlockResult, LeanRunner } from "../lean/runner.ts";
import {
	activeProps,
	allProved,
	cleanliness,
	fieldsUsed,
	implBasis,
	implComplete,
	isProved,
	itemsOf,
	openQuestions,
	plan,
	PROP_KINDS,
	propsBasis,
	reduce,
	targets,
} from "../ledger/ledger.ts";
import { Store } from "../ledger/store.ts";
import type { Comparison, Consistency, Env, EventBody, Item, Op, State } from "../ledger/types.ts";

export type Mode = "lean" | "natural";
export type Phase = "talk" | "lean" | "develop";

/** 화면과 모델에 보여 줄 검사 결과 한 건 */
export type CheckLog = { title: string; ok: boolean; log: string[] };

export type ApplyResult = {
	ok: boolean;
	errors: string[];
	logs: CheckLog[];
	added: string[];
	notes: string[];
};

export type CompareResult = { comparisons: Comparison[]; unbound: string[] };

const lines = (errors: string[]) => errors.flatMap((e) => `error: ${e}`.split("\n"));

export class Engine {
	readonly root: string;
	readonly mode: Mode;
	readonly store: Store;
	readonly lean: LeanRunner;
	state: State;
	/** 아직 해결되지 않은 실패. 컨텍스트에 넣는다 */
	failures: CheckLog[] = [];

	constructor(root: string, opts: { mode?: Mode; timeoutMs?: number } = {}) {
		this.root = root;
		this.mode = opts.mode ?? "lean";
		this.store = new Store(root);
		const work = join(root, ".lean-agent", "lean-work");
		mkdirSync(work, { recursive: true });
		this.lean = new LeanRunner({ workDir: work, timeoutMs: opts.timeoutMs });
		this.state = this.store.load();
	}

	reload(): State {
		this.state = this.store.load();
		return this.state;
	}

	// ---------- 단계 ----------

	clean(state = this.state): { clean: boolean; reasons: string[] } {
		if (this.mode === "natural") {
			const reasons = openQuestions(state).map((q) => `${q.id}: 답이 필요한 질문이 있습니다 ("${q.text}")`);
			return { clean: reasons.length === 0, reasons };
		}
		return cleanliness(state);
	}

	phase(building: boolean, state = this.state): Phase {
		if (!building) return "talk";
		if (!this.clean(state).clean) return "talk";
		if (this.mode === "natural") return "develop";
		return allProved(state) ? "develop" : "lean";
	}

	// ---------- 변경안 적용 ----------

	private guardOps(ops: Op[]): string[] {
		const errors: string[] = [];
		const check = (text: string | undefined, slot: "term" | "decl", where: string) => {
			if (!text) return;
			const e = guard(text, slot, where);
			if (e) errors.push(e);
		};
		ops.forEach((op, i) => {
			const w = `ops[${i}] ${op.op}`;
			if (op.op === "extend_vocab") {
				check(op.types, "decl", `${w}.types`);
				for (const f of op.fields ?? []) check(f.type, "term", `${w}.fields.${f.name}`);
			} else if (op.op === "add" || op.op === "formalize") check(op.lean, "term", `${w}.lean`);
			else if (op.op === "implement") {
				check(op.helpers, "decl", `${w}.helpers`);
				for (const f of op.fields ?? []) check(f.value, "term", `${w}.fields.${f.name}`);
			} else if (op.op === "prove") {
				check(op.witness, "term", `${w}.witness`);
				check(op.claim, "term", `${w}.claim`);
				check(op.proof, "term", `${w}.proof`);
			} else if (op.op === "bind") {
				check(op.call, "term", `${w}.call`);
				for (const p of op.params ?? []) for (const v of p.values ?? []) check(v.lean, "term", `${w}.params.${p.name}`);
			}
		});
		return errors;
	}

	async apply(ops: Op[], env: Env, onProgress?: (msg: string) => void): Promise<ApplyResult> {
		const { state, result } = await this.store.transact<ApplyResult>(async (state) => {
			const fail = (errors: string[], logs: CheckLog[] = [], events: EventBody[] = []) => ({
				events,
				result: { ok: false, errors, logs, added: [], notes: [] } as ApplyResult,
			});
			if (!Array.isArray(ops) || ops.length === 0) return fail(["ops가 비어 있습니다."]);

			if (this.mode === "natural") {
				// 자연어 원장: Lean 명제 없이 항목만 관리한다
				ops = ops
					.filter((o) => !["extend_vocab", "implement", "prove", "bind", "formalize"].includes(o.op))
					.map((o) => (o.op === "add" && PROP_KINDS.includes(o.kind) ? { ...o, lean: "True" } : o));
				if (!ops.length) return fail(["자연어 원장에서는 add, retract, resolve, no_change만 쓸 수 있습니다."]);
			}

			const guardErrors = this.mode === "lean" ? this.guardOps(ops) : [];
			if (guardErrors.length) return fail(guardErrors);

			const p = plan(state, ops, env);
			if (p.errors.length) return fail(p.errors);
			let draft = state;
			for (const e of p.events) draft = reduce(draft, e);
			if (this.mode === "natural") return { events: p.events, result: { ok: true, errors: [], logs: [], added: p.added, notes: [] } };

			const checked = await this.check(state, draft, ops, p.added, onProgress);
			if (!checked.ok) {
				const persisted = checked.failedItems
					.filter((f) => state.items[f.id])
					.map((f): EventBody => ({ type: "check_failed", id: f.id, log: f.log }));
				return fail(checked.errors, checked.logs, persisted);
			}
			return { events: [...p.events, ...checked.events], result: { ok: true, errors: [], logs: checked.logs, added: [...p.added, ...checked.added], notes: checked.notes } };
		});
		this.state = state;
		const failed = result.logs.filter((l) => !l.ok);
		if (result.ok || failed.length) this.failures = failed;
		return result;
	}

	private async check(
		_before: State,
		draft: State,
		ops: Op[],
		added: string[],
		onProgress?: (msg: string) => void,
	): Promise<{ ok: boolean; errors: string[]; logs: CheckLog[]; events: EventBody[]; added: string[]; notes: string[]; failedItems: { id: string; log: string }[] }> {
		const errors: string[] = [];
		const logs: CheckLog[] = [];
		const events: EventBody[] = [];
		const notes: string[] = [];
		const extraAdded: string[] = [];
		const failedItems: { id: string; log: string }[] = [];
		const done = (ok: boolean) => ({ ok, errors, logs, events, added: extraAdded, notes, failedItems });

		const props = activeProps(draft);
		const ids = props.map((p) => p.id);
		const blocks: Block[] = prelude(draft);

		// 공허함 검사: 이번에 새로 생긴 명제
		const formalized = ops.flatMap((o) => (o.op === "formalize" ? [o.id] : []));
		const newProps = [...added, ...formalized].filter((id) => props.some((p) => p.id === id));
		for (const id of newProps) blocks.push(...vacuityBlocks(id));

		// 일관성
		const consOps = ops.flatMap((o, i) => (o.op === "prove" && o.kind === "consistency" ? [{ o, i }] : []));
		const conflictOps = ops.flatMap((o, i) => (o.op === "prove" && o.kind === "conflict" ? [{ o, i }] : []));
		const basis = propsBasis(draft);
		const stale = draft.consistency.basis !== basis || draft.consistency.status === "unknown";
		const needCons = props.length > 0 && (stale || consOps.length > 0 || conflictOps.length > 0);
		const witnesses: { key: string; text: string; fromOp: boolean; proof?: string }[] = [];
		const holds = (wkey: string, id: string) => r(`${wkey}:${id}`).ok || (run.results.has(`${wkey}:${id}:user`) && r(`${wkey}:${id}:user`).ok);
		if (needCons) {
			consOps.forEach(({ o, i }) => witnesses.push({ key: `wit:op${i}`, text: o.witness!, fromOp: true, proof: o.proof }));
			const prev = draft.consistency;
			if ((prev.status === "consistent" || prev.status === "unknown") && prev.witness) witnesses.push({ key: "wit:prev", text: prev.witness, fromOp: false });
			for (const w of witnesses) blocks.push(...witnessBlocks(w.key, w.text, props, w.proof).blocks);
			blocks.push(conflictBlock("conflict:auto", ids));
			conflictOps.forEach(({ o, i }) => blocks.push(conflictBlock(`conflict:op${i}`, o.items!, o.proof)));
		}

		// 빈틈
		const gapOps = ops.flatMap((o, i) => (o.op === "prove" && o.kind === "gap" ? [{ o, i }] : []));
		gapOps.forEach(({ o, i }) => blocks.push(...gapBlocks(`gap:${i}`, o.witness!, o.claim!, props)));

		// 구현 증명
		const implOps = ops.flatMap((o) => (o.op === "prove" && o.kind === "impl" ? [o] : []));
		const implAttempts: { id: string; key: string; proof: string; uses: string[]; kind: "op" | "stored" | "auto" }[] = [];
		if (implComplete(draft)) {
			for (const t of targets(draft)) {
				const mine = implOps.filter((o) => o.item === t.id);
				if (isProved(draft, t.id) && !mine.length) continue;
				mine.forEach((o, n) => implAttempts.push({ id: t.id, key: `impl:${t.id}:op${n}`, proof: o.proof!, uses: o.uses ?? [], kind: "op" }));
				const stored = draft.implProofs[t.id];
				if (stored && stored.proof && stored.uses.every((u) => draft.items[u]?.status === "active"))
					implAttempts.push({ id: t.id, key: `impl:${t.id}:stored`, proof: stored.proof, uses: stored.uses, kind: "stored" });
				implAttempts.push({ id: t.id, key: `impl:${t.id}:auto`, proof: "", uses: [], kind: "auto" });
			}
			for (const a of implAttempts) blocks.push(implProofBlock(a.key, a.id, a.uses, a.kind === "auto" ? undefined : a.proof));
		}

		onProgress?.("Lean 검사 중");
		const run = await this.lean.run(blocks);
		const r = (key: string): BlockResult => run.results.get(key) ?? { ok: false, errors: ["검사가 실행되지 않았습니다"], infos: [] };

		// 1. 어휘, 명제, 구현이 컴파일되는지
		if (!r("vocab").ok) {
			logs.push({ title: "컴파일 실패: 어휘(System)", ok: false, log: lines(r("vocab").errors) });
			errors.push("어휘가 Lean 문법이나 타입에 맞지 않습니다.");
			return done(false);
		}
		for (const p of props) {
			const res = r(`item:${p.id}`);
			if (!res.ok) {
				logs.push({ title: `컴파일 실패: ${p.id} "${p.text}"`, ok: false, log: lines(res.errors) });
				errors.push(`${p.id}의 명제가 컴파일되지 않습니다. 명제를 고치거나 System에 필요한 어휘를 추가하세요.`);
				failedItems.push({ id: p.id, log: res.errors.join("\n") });
			}
		}
		if (errors.length) return done(false);
		if (implComplete(draft) && !r("impl").ok) {
			logs.push({ title: "컴파일 실패: Lean 구현", ok: false, log: lines(r("impl").errors) });
			errors.push("Lean 구현이 컴파일되지 않습니다.");
			return done(false);
		}

		// 2. 공허함
		for (const id of newProps) {
			if (r(`vac_true:${id}`).ok) errors.push(`${id}의 명제는 어떤 시스템에서도 참입니다. 아무것도 제약하지 않으므로 받을 수 없습니다.`);
			else if (r(`vac_false:${id}`).ok) errors.push(`${id}의 명제는 어떤 시스템에서도 거짓입니다. 만족할 방법이 없으므로 받을 수 없습니다.`);
		}
		if (errors.length) return done(false);

		// 3. 일관성
		if (props.length === 0) {
			if (draft.consistency.status !== "empty") events.push({ type: "consistency_set", consistency: { status: "empty", basis } });
		} else if (needCons) {
			let next: Consistency | undefined;
			for (const w of witnesses) {
				const okDef = r(`${w.key}:def`).ok;
				const bad = okDef ? ids.filter((id) => !holds(w.key, id)) : [];
				if (okDef && bad.length === 0) {
					next = { status: "consistent", basis, witness: w.text };
					logs.push({ title: `양립 확인 (${ids.join(", ")}): 모두 만족하는 예가 있습니다`, ok: true, log: [] });
					break;
				}
				if (w.fromOp) {
					const errs = (id: string) => (run.results.has(`${w.key}:${id}:user`) ? r(`${w.key}:${id}:user`) : r(`${w.key}:${id}`)).errors;
					const why = okDef ? bad.flatMap((id) => [`-- ${id}`, ...lines(errs(id))]) : lines(r(`${w.key}:def`).errors);
					logs.push({ title: okDef ? `증인이 만족하는지 보이지 못한 항목: ${bad.join(", ")}` : "증인이 컴파일되지 않습니다", ok: false, log: [...why, ...(okDef ? ["증인이 실제로 이 항목을 어기는지, 증명만 못 찾은 것인지 구분하세요. 증인을 더 단순한 식(decide, if)으로 쓰거나 proof를 함께 내세요."] : [])] });
				}
			}
			if (!next) {
				const byOp = conflictOps.find(({ i }) => r(`conflict:op${i}`).ok);
				if (byOp) next = { status: "conflict", basis, items: byOp.o.items!, proof: byOp.o.proof! };
				else if (r("conflict:auto").ok) next = { status: "conflict", basis, items: await this.minimize(draft, ids, onProgress), proof: "auto" };
				for (const { o, i } of conflictOps) {
					if (!r(`conflict:op${i}`).ok) logs.push({ title: `모순 증명 실패: ${o.items!.join(", ")}`, ok: false, log: lines(r(`conflict:op${i}`).errors) });
				}
			}
			if (!next && (consOps.length || conflictOps.length)) {
				// 모델이 낸 증인이나 증명이 통하지 않았다
				errors.push("제출한 증인이나 모순 증명이 Lean 검사를 통과하지 못했습니다.");
				return done(false);
			}
			if (!next) next = { status: "unknown", basis };
			if (next.status === "conflict") {
				logs.push({
					title: `충돌 (${next.items.join(", ")}): 동시에 만족하는 시스템이 없습니다`,
					ok: false,
					log: next.items.map((id) => `${id}: ${draft.items[id].text}`),
				});
			} else if (next.status === "unknown") {
				logs.push({
					title: "양립 여부를 아직 모릅니다",
					ok: false,
					log: ["자동 검사로는 요구들이 양립하는지도, 충돌하는지도 보이지 못했습니다.", "prove(kind: consistency, witness)로 모든 요구를 만족하는 예를 내거나, prove(kind: conflict, items, proof)로 충돌을 증명하세요."],
				});
			}
			events.push({ type: "consistency_set", consistency: next });
		}

		// 4. 빈틈
		for (const { o, i } of gapOps) {
			const keys = [`gap:${i}:def`, ...ids.map((id) => `gap:${i}:${id}`), `gap:${i}:claim_def`, `gap:${i}:claim`];
			const bad = keys.filter((k) => !r(k).ok);
			if (bad.length) {
				logs.push({ title: "빈틈 확인 실패: 제출한 예가 성립하지 않습니다", ok: false, log: bad.flatMap((k) => [`-- ${k.split(":").pop()}`, ...lines(r(k).errors)]) });
				errors.push("빈틈의 증인이 Lean 검사를 통과하지 못했습니다. 증인이 모든 요구를 만족하면서 claim도 만족해야 합니다.");
				return done(false);
			}
			let d = draft;
			for (const e of events) d = reduce(d, e);
			const qid = `Q${(d.counters.question ?? 0) + 1}`;
			const q: Item = { id: qid, kind: "question", text: o.text!, source: { by: "agent", reason: "빈틈 검사" }, status: "active", supersedes: [], failures: [] };
			events.push({ type: "item_added", item: q });
			events.push({ type: "gap_recorded", gap: { id: d.gaps.length + 1, claim: o.claim!, witness: o.witness!, text: o.text!, question: qid } });
			extraAdded.push(qid);
			logs.push({ title: `빈틈 발견 (${qid}): ${o.text}`, ok: false, log: [`지금 요구를 모두 만족하면서 다음도 성립하는 구현이 있습니다:`, o.claim!] });
		}

		// 5. 구현 증명
		const byItem = new Map<string, typeof implAttempts>();
		for (const a of implAttempts) byItem.set(a.id, [...(byItem.get(a.id) ?? []), a]);
		for (const [id, attempts] of byItem) {
			const win = attempts.find((a) => r(a.key).ok);
			if (win) {
				events.push({
					type: "impl_proof_set",
					proof: { item: id, proof: win.kind === "auto" ? "" : win.proof, uses: win.uses, basis: implBasis(draft, id, win.uses), axioms: r(win.key).axioms ?? [] },
				});
				logs.push({ title: `증명됨 (${id}): Lean 구현이 만족합니다${win.uses.length ? ` (가정 ${win.uses.join(", ")} 사용)` : ""}`, ok: true, log: [] });
				continue;
			}
			const shown = attempts.find((a) => a.kind === "op") ?? attempts[attempts.length - 1];
			const log = lines(r(shown.key).errors);
			logs.push({ title: `구현 증명 실패: ${id} "${draft.items[id].text}"`, ok: false, log });
			failedItems.push({ id, log: log.join("\n") });
			if (attempts.some((a) => a.kind === "op")) errors.push(`${id}에 대한 증명이 Lean 검사를 통과하지 못했습니다.`);
			else events.push({ type: "check_failed", id, log: log.join("\n") });
		}
		if (errors.length) return done(false);
		if (implOps.length && !implComplete(draft)) {
			errors.push("Lean 구현이 System의 모든 필드를 채우지 않았습니다. implement를 먼저 하세요.");
			return done(false);
		}
		return done(true);
	}

	/** 더 뺄 수 없는 작은 충돌 집합을 찾는다 */
	private async minimize(draft: State, ids: string[], onProgress?: (msg: string) => void): Promise<string[]> {
		let set = ids;
		while (set.length > 2) {
			onProgress?.(`충돌 범위를 좁히는 중 (${set.length}개)`);
			const blocks = [...prelude(draft, { impl: false }), ...set.map((id) => conflictBlock(`min:${id}`, set.filter((x) => x !== id)))];
			const run = await this.lean.run(blocks);
			const drop = set.find((id) => run.results.get(`min:${id}`)?.ok);
			if (!drop) break;
			set = set.filter((x) => x !== drop);
		}
		return set;
	}

	// ---------- 비교 ----------

	/** 요구가 쓰는 필드마다 Lean 구현과 실제 코드를 비교한다 */
	async compare(exec: Exec, workspace: string, onProgress?: (msg: string) => void): Promise<CompareResult> {
		const { state, result } = await this.store.transact<CompareResult>(async (state) => {
			const fields = new Set<string>();
			for (const t of targets(state)) for (const f of fieldsUsed(state, t.lean ?? "")) fields.add(f);
			const events: EventBody[] = [];
			const comparisons: Comparison[] = [];
			const unbound: string[] = [];
			let d = state;
			for (const field of fields) {
				if (!state.bindings[field]) {
					unbound.push(field);
					continue;
				}
				onProgress?.(`${field}: Lean 구현과 실제 코드를 비교하는 중`);
				const c = await compareField(state, field, this.lean, exec, workspace);
				comparisons.push(c);
				const add = (e: EventBody) => {
					events.push(e);
					d = reduce(d, e);
				};
				add({ type: "comparison_set", comparison: c });
				if (c.run) {
					const prefix = `비교 ${field}:`;
					for (const old of itemsOf(d, (i) => i.kind === "observation" && (i.status === "active" || i.status === "stale") && i.text.startsWith(prefix)))
						add({ type: "item_status", id: old.id, status: "superseded" });
					const id = `O${(d.counters.observation ?? 0) + 1}`;
					const text = `${prefix} ${c.error ? c.error : c.ok ? `${c.total}개 입력에서 Lean 구현과 일치` : `${c.total}개 입력 중 ${c.mismatches.length}개 이상 불일치`}`;
					add({ type: "item_added", item: { id, kind: "observation", text, source: { by: "tool", run: c.run }, status: "active", supersedes: [], failures: [] } });
				}
			}
			return { events, result: { comparisons, unbound } };
		});
		this.state = state;
		return result;
	}

	/** 파일이 바뀐 뒤의 관찰을 stale로 표시한다 */
	async markStale(workspace: string): Promise<void> {
		const need = (s: State) =>
			Object.values(s.comparisons)
				.filter((c) => c.workspace !== workspace)
				.flatMap((c) => itemsOf(s, (i) => i.kind === "observation" && i.status === "active" && i.text.startsWith(`비교 ${c.field}:`)));
		if (!need(this.state).length) return;
		const { state } = await this.store.transact(async (s) => ({
			events: need(s).map((i): EventBody => ({ type: "item_status", id: i.id, status: "stale" })),
			result: undefined,
		}));
		this.state = state;
	}

	async record(events: EventBody[]): Promise<void> {
		const { state } = await this.store.transact(async () => ({ events, result: undefined }));
		this.state = state;
	}
}
