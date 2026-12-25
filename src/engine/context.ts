// 모델과 사용자에게 보여 줄 글을 만든다: 원장 스냅숏(5.7절), 도구 결과, 최종 보고.
import { implSource, itemSource, vocabSource } from "../lean/render.ts";
import { activeProps, fieldsUsed, implComplete, isProved, itemsOf, openQuestions, proposed, requirementStatus, targets, type ReqStatus } from "../ledger/ledger.ts";
import type { Item, State } from "../ledger/types.ts";
import type { ApplyResult, CheckLog, CompareResult, Engine, Phase } from "./engine.ts";

export const PHASE_NAME: Record<Phase, string> = { talk: "대화", lean: "Lean 구현", develop: "개발" };

const STATUS_NAME: Record<ReqStatus, string> = { open: "미증명", proved: "증명됨", met: "충족", mismatch: "불일치" };

export function quoteLog(log: string[], max = 40): string {
	const shown = log.slice(0, max).map((l) => `> ${l}`);
	if (log.length > max) shown.push(`> ... (${log.length - max}줄 더)`);
	return shown.join("\n");
}

export function formatLogs(logs: CheckLog[]): string {
	return logs.map((l) => `${l.ok ? "✓" : "✗"} ${l.title}${l.log.length ? "\n" + quoteLog(l.log) : ""}`).join("\n\n");
}

export function counts(engine: Engine, workspace: string) {
	const s = engine.state;
	const reqs = targets(s);
	const st = reqs.map((r) => requirementStatus(s, r.id, workspace));
	return {
		requirements: reqs.length + proposed(s).length,
		proved: st.filter((x) => x !== "open").length,
		met: st.filter((x) => x === "met").length,
		mismatch: st.filter((x) => x === "mismatch").length,
		conflict: s.consistency.status === "conflict" ? s.consistency.items.length : 0,
		questions: openQuestions(s).length,
	};
}

export function statusLine(engine: Engine, phase: Phase, workspace: string): string {
	const c = counts(engine, workspace);
	if (engine.mode === "natural") return `[${PHASE_NAME[phase]}] 요구 ${c.requirements} · 질문 ${c.questions}`;
	return `[${PHASE_NAME[phase]}] 요구 ${c.requirements} · 증명 ${c.proved} · 일치 ${c.met} · 충돌 ${c.conflict}${c.mismatch ? ` · 불일치 ${c.mismatch}` : ""}${c.questions ? ` · 질문 ${c.questions}` : ""}`;
}

function nextSteps(engine: Engine, phase: Phase, building: boolean): string[] {
	const s = engine.state;
	const out: string[] = [];
	if (s.consistency.status === "conflict") out.push(`요구 ${s.consistency.items.join(", ")}가 충돌한다. 어느 쪽을 바꿀지 사용자에게 묻는다. 스스로 한쪽을 고르지 않는다.`);
	for (const q of openQuestions(s)) out.push(`${q.id}의 답을 사용자에게 받는다: ${q.text}`);
	for (const p of proposed(s)) out.push(`${p.id}를 Lean 명제로 옮긴다(formalize). 기준이 모호하면 사용자와 구체화한다.`);
	if (engine.mode === "lean" && s.consistency.status === "unknown") out.push("요구들이 양립하는지 보인다: prove(kind: consistency, witness) 또는 prove(kind: conflict, items, proof).");
	if (out.length) return out;
	if (phase === "talk") {
		out.push(building ? "요구 검증이 끝나면 하던 개발을 이어 간다." : "사용자가 개발을 요청하면 start_build를 부른다. 요청이 없으면 실제 코드를 고치지 않는다.");
		if (engine.mode === "lean") out.push("경계값의 앞뒤, 역할·상태의 모든 종류, 빈 값에서 요구가 동작을 정하는지 확인하고, 빈틈이 있으면 prove(kind: gap)으로 확인한 뒤 묻는다.");
	} else if (phase === "lean") {
		if (!implComplete(s)) out.push("implement로 System의 모든 필드에 Lean 구현을 낸다.");
		for (const t of targets(s).filter((t) => !isProved(s, t.id))) out.push(`${t.id}를 증명한다: prove(kind: impl, item: "${t.id}", proof). 구현이 틀렸으면 implement로 고친다.`);
		out.push("요구는 바꿀 수 없다. 요구가 모호하거나 틀렸다고 판단되면 사용자에게 묻는다.");
	} else {
		out.push("증명된 Lean 구현을 기준으로 실제 코드를 쓴다. 핵심 로직과 입출력을 나눈다.");
		if (engine.mode === "lean") {
			const used = new Set(targets(s).flatMap((t) => fieldsUsed(s, t.lean ?? "")));
			const unbound = [...used].filter((f) => !s.bindings[f]);
			if (unbound.length) out.push(`필드 ${unbound.join(", ")}를 실제 코드와 연결한다(bind). 비교 코드는 .lean-agent/ledger/bindings/ 아래에 쓴다.`);
			out.push("작업을 마치면(도구 호출 없이 답하면) 프로그램이 Lean 구현과 실제 코드를 비교한다.");
		}
	}
	return out;
}

function tagOf(engine: Engine, item: Item, workspace: string): string | undefined {
	if (engine.mode !== "lean") return undefined;
	if (item.kind === "assumption") return "가정";
	return STATUS_NAME[requirementStatus(engine.state, item.id, workspace)];
}

function naturalItem(item: Item): string {
	const src = item.source.by === "user" ? ` — "${item.source.quote}" (${item.source.message})` : item.source.by === "tool" ? ` — 실행 ${item.source.run}` : "";
	return `- ${item.id} ${item.text}${src}`;
}

export type SnapshotOptions = { phase: Phase; building: boolean; workspace: string; budget?: number; pending?: string[] };

/** 모델이 대화 기록 대신 보는 원장 */
export function snapshot(engine: Engine, opts: SnapshotOptions): string {
	const s = engine.state;
	const out: string[] = [`# Lean Agent 원장 — 단계: ${PHASE_NAME[opts.phase]}`, ""];
	const props = activeProps(s);
	const budget = opts.budget ?? 24_000;

	if (engine.mode === "natural") {
		const active = itemsOf(s, (i) => i.status === "active");
		out.push("## 유효한 항목", active.length ? active.map(naturalItem).join("\n") : "(없음)", "");
	} else {
		if (s.vocab.fields.length || s.vocab.types.length) out.push("## 어휘", "```lean", vocabSource(s), "```", "");
		// 한도를 넘으면 관련 있는 명제만 전부 보여 준다
		const full = (ids: Set<string>) => props.filter((p) => ids.has(p.id)).map((p) => itemSource(p, tagOf(engine, p, opts.workspace))).join("\n\n");
		let chosen = new Set(props.map((p) => p.id));
		if (full(chosen).length > budget) {
			const unresolved = props.filter((p) => p.kind !== "assumption" && requirementStatus(s, p.id, opts.workspace) !== "met");
			const hot = new Set(unresolved.flatMap((p) => fieldsUsed(s, p.lean ?? "")));
			chosen = new Set(
				props
					.filter((p, i) => unresolved.includes(p) || i >= props.length - 5 || fieldsUsed(s, p.lean ?? "").some((f) => hot.has(f)) || (s.consistency.status === "conflict" && s.consistency.items.includes(p.id)))
					.map((p) => p.id),
			);
		}
		if (props.length) {
			out.push("## 유효한 명제", "```lean", full(chosen), "```", "");
			const rest = props.filter((p) => !chosen.has(p.id));
			if (rest.length) out.push("그 밖의 유효한 명제 (전문은 /lean 또는 recall):", ...rest.map((p) => `- ${p.id} [${tagOf(engine, p, opts.workspace)}] ${p.text}`), "");
		} else out.push("## 유효한 명제", "(없음)", "");
		const pend = proposed(s);
		if (pend.length) out.push("## Lean으로 옮기지 못한 항목", ...pend.map(naturalItem), "");

		const c = s.consistency;
		const consText =
			c.status === "empty" ? "명제 없음" : c.status === "consistent" ? "양립함 (증인 있음)" : c.status === "conflict" ? `충돌: ${c.items.join(", ")}` : "아직 모름";
		out.push(`## 일관성: ${consText}`);
		if (c.status === "consistent") out.push("```lean", `-- 증인\n${c.witness}`, "```");
		out.push("");

		if (s.impl) {
			out.push(`## Lean 구현${implComplete(s) ? "" : " (어휘가 늘어 다시 채워야 함)"}`, "```lean", implSource(s), "", ...targets(s).map((t) => `-- impl_${t.id} : ${isProved(s, t.id) ? "증명됨" : "미증명"}`));
			for (const b of Object.values(s.bindings)) {
				const cmp = s.comparisons[b.field];
				const valid = cmp && cmp.workspace === opts.workspace ? "유효" : "낡음";
				const res = !cmp ? "아직 비교하지 않음" : cmp.error ? `실패: ${cmp.error}` : cmp.ok ? `${cmp.total}개 입력 일치 (run ${cmp.run}, ${valid})` : `${cmp.total}개 입력 중 불일치 (run ${cmp.run}, ${valid})`;
				out.push(`-- 비교: ${b.field} ↔ ${b.command}, ${res}`);
			}
			out.push("```", "");
		}
	}

	const others = itemsOf(s, (i) => (i.kind === "question" || i.kind === "observation") && (i.status === "active" || i.status === "stale"));
	if (others.length) out.push("## 질문과 관찰", ...others.map((i) => `${naturalItem(i)}${i.status === "stale" ? " [낡음: 파일이 바뀜]" : ""}`), "");

	const gone = itemsOf(s, (i) => i.status === "superseded" || i.status === "retracted").filter((i) => i.kind !== "observation");
	if (gone.length) out.push("## 대체되거나 철회된 항목", ...gone.map((i) => `- ${i.id} ${i.text} (${i.status === "superseded" ? `${i.supersededBy}로 대체됨` : "철회됨"})`), "");

	if (engine.failures.length) out.push("## 해결되지 않은 실패", formatLogs(engine.failures), "");
	if (opts.pending?.length) out.push(`## 아직 원장에 정리하지 않은 사용자 메시지: ${opts.pending.join(", ")}`, "요구·결정·철회가 있으면 ledger로 반영하고, 없으면 no_change로 표시한다.", "");
	out.push("## 다음에 할 일", ...nextSteps(engine, opts.phase, opts.building).map((x) => `- ${x}`));
	return out.join("\n");
}

/** ledger 도구의 결과 */
export function formatApply(engine: Engine, result: ApplyResult, phase: Phase, building: boolean): string {
	const out: string[] = [];
	if (!result.ok) {
		out.push("거부됨: 이번 호출의 변경은 하나도 반영되지 않았습니다.", ...result.errors.map((e) => `- ${e}`));
	} else {
		out.push(`반영됨${result.added.length ? `: ${result.added.join(", ")}` : ""}`);
	}
	if (result.logs.length) out.push("", formatLogs(result.logs));
	out.push("", `단계: ${PHASE_NAME[phase]}`, "다음에 할 일:", ...nextSteps(engine, phase, building).map((x) => `- ${x}`));
	return out.join("\n");
}

/** 최종 보고: 증명한 것, 비교한 것, 확인하지 않은 것. 신뢰 수준을 섞지 않는다 */
export function report(engine: Engine, workspace: string, cmp?: CompareResult): { done: boolean; text: string } {
	const s = engine.state;
	if (engine.mode === "natural") {
		const active = itemsOf(s, (i) => i.kind === "requirement" && i.status === "active");
		return { done: true, text: ["작업을 마쳤습니다. (자연어 원장: 증명과 비교는 하지 않았습니다)", ...active.map(naturalItem)].join("\n") };
	}
	const reqs = targets(s);
	const status = new Map(reqs.map((r) => [r.id, requirementStatus(s, r.id, workspace)]));
	const of = (st: ReqStatus) => reqs.filter((r) => status.get(r.id) === st);
	const done = reqs.every((r) => status.get(r.id) === "met");
	const out: string[] = [done ? "개발을 마쳤습니다." : "아직 끝나지 않았습니다. 남은 것을 아래에 적습니다."];

	const proved = reqs.filter((r) => status.get(r.id) !== "open");
	if (proved.length) out.push(`- 증명됨 (Lean 구현에 대해): ${proved.map((r) => r.id).join(", ")}`);
	for (const c of Object.values(s.comparisons)) {
		const b = s.bindings[c.field];
		if (!b) continue;
		const fresh = c.workspace === workspace;
		if (c.error) out.push(`- 비교 실패 \`${c.field}\`: ${c.error}`);
		else if (c.ok) out.push(`- 실제 코드 \`${c.field}\` (${b.command}): ${c.total}개 입력에서 Lean 구현과 일치${fresh ? "" : " — 그 뒤 파일이 바뀌어 낡은 결과"}`);
		else {
			out.push(`- 불일치 \`${c.field}\`: ${c.total}개 입력 중 다음에서 실제 코드가 Lean 구현과 다릅니다`);
			for (const m of c.mismatches.slice(0, 5)) out.push(`    입력 (${m.input}) → Lean ${m.lean}, 실제 ${m.real}`);
		}
	}
	const used = new Set<string>();
	for (const r of reqs) for (const u of s.implProofs[r.id]?.uses ?? []) if (isProved(s, r.id)) used.add(u);
	if (used.size) out.push("- 증명에 쓴 가정 (확인되지 않음):", ...[...used].map((u) => `    ${u} ${s.items[u]?.text}`));

	const unchecked: string[] = [];
	for (const r of of("open")) unchecked.push(`${r.id} "${r.text}": Lean 구현에서 증명되지 않음`);
	for (const r of of("proved")) unchecked.push(`${r.id} "${r.text}": 증명됐지만 실제 코드와는 비교하지 않음`);
	for (const f of cmp?.unbound ?? []) unchecked.push(`필드 \`${f}\`: 실제 코드와 연결되지 않음`);
	for (const p of proposed(s)) unchecked.push(`${p.id} "${p.text}": Lean 명제로 옮기지 못함`);
	unchecked.push("Lean 구현에 넣지 않은 입출력 코드(저장소, 네트워크, 화면)는 이 검사 범위 밖입니다");
	out.push("- 확인하지 않은 것:", ...unchecked.map((u) => `    ${u}`));
	return { done, text: out.join("\n") };
}

/** /why */
export function why(engine: Engine, id: string, workspace: string): string {
	const s = engine.state;
	const it = s.items[id];
	if (!it) return `${id}: 그런 항목이 없습니다.`;
	const out = [`${it.id} (${it.kind}, ${it.status}) ${it.text}`];
	if (it.source.by === "user") out.push(`출처: 사용자 메시지 ${it.source.message} "${it.source.quote}"${it.source.context ? ` (맥락: ${it.source.context.join(", ")})` : ""} [세션 ${it.source.session.slice(0, 8)}]`);
	else if (it.source.by === "tool") out.push(`출처: 도구 실행 ${it.source.run}`);
	else out.push(`출처: 에이전트 — ${it.source.reason}`);
	if (it.supersedes.length) out.push(`대체한 항목: ${it.supersedes.map((x) => `${x} "${s.items[x]?.text}"`).join(", ")}`);
	if (it.supersededBy) out.push(`${it.supersededBy}로 대체됨`);
	if (it.lean && engine.mode === "lean" && it.kind !== "assumption" && it.status === "active") {
		out.push(`상태: ${STATUS_NAME[requirementStatus(s, id, workspace)]}`);
		const p = s.implProofs[id];
		if (p && isProved(s, id)) out.push(`근거: Lean 구현에서 증명됨${p.uses.length ? `, 쓴 가정 ${p.uses.join(", ")}` : ""}${p.axioms.length ? `, 공리 ${p.axioms.join(", ")}` : ""}`);
		for (const f of fieldsUsed(s, it.lean)) {
			const c = s.comparisons[f];
			out.push(c ? `비교 ${f}: ${c.ok ? `${c.total}개 입력 일치` : "불일치 또는 실패"} (run ${c.run}${c.workspace === workspace ? "" : ", 낡음"})` : `비교 ${f}: 없음`);
		}
	}
	if (it.failures.length) out.push(`실패 이력 ${it.failures.length}건, 마지막:`, quoteLog(it.failures[it.failures.length - 1].split("\n"), 12));
	return out.join("\n");
}
