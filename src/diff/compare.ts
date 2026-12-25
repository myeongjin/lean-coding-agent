// Lean 구현과 실제 코드에 같은 입력을 넣고 결과를 비교한다.
import { comparisonBasis } from "../ledger/ledger.ts";
import type { Binding, Comparison, Mismatch, State } from "../ledger/types.ts";
import { evalBlock, prelude } from "../lean/render.ts";
import type { LeanRunner } from "../lean/runner.ts";
import { generateCases } from "./inputs.ts";

export type Exec = (command: string, stdin: string) => Promise<{ code: number; stdout: string; stderr: string; run: string }>;

/** 출력 표기 차이를 없앤다: 따옴표, `Role.admin`의 접두사, 대소문자 */
export function normalize(s: string): string {
	let t = s.trim();
	const str = /^"(.*)"$/s.exec(t);
	if (str) return str[1];
	if (/^[A-Za-z_][\w.]*$/.test(t)) t = t.split(".").pop()!.toLowerCase();
	return t;
}

function same(lean: string, real: string, mode: Binding["compare"]): boolean {
	const a = normalize(lean);
	const b = normalize(real);
	if (mode === "eq") return a === b;
	const x = Number(a);
	const y = Number(b);
	if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
	return mode === "le" ? y <= x : y >= x;
}

export async function compareField(state: State, field: string, lean: LeanRunner, exec: Exec, workspace: string): Promise<Comparison> {
	const binding = state.bindings[field];
	const base = { field, workspace, basis: comparisonBasis(state, field) };
	const cases = generateCases(binding);
	if (!cases.length) return { ...base, run: "", total: 0, ok: false, mismatches: [], error: "비교할 입력이 없습니다. params의 values를 확인하세요." };

	const blocks = [...prelude(state), ...cases.map((c, i) => evalBlock(`case:${i}`, c.lean))];
	const res = await lean.run(blocks);
	const leanOut: string[] = [];
	for (let i = 0; i < cases.length; i++) {
		const r = res.results.get(`case:${i}`)!;
		if (!r.ok || !r.infos.length) {
			const why = r.errors[0] ?? "출력이 없습니다";
			return { ...base, run: "", total: cases.length, ok: false, mismatches: [], error: `Lean 구현을 실행하지 못했습니다 (${cases[i].lean}): ${why}` };
		}
		leanOut.push(r.infos.join("\n"));
	}

	const stdin = cases.map((c) => c.real.join("\t")).join("\n") + "\n";
	const out = await exec(binding.command, stdin);
	if (out.code !== 0) {
		return { ...base, run: out.run, total: cases.length, ok: false, mismatches: [], error: `비교 명령이 실패했습니다 (종료 코드 ${out.code}): ${(out.stderr || out.stdout).trim().slice(-800)}` };
	}
	const realOut = out.stdout.replace(/\n$/, "").split("\n");
	if (realOut.length !== cases.length) {
		return { ...base, run: out.run, total: cases.length, ok: false, mismatches: [], error: `비교 명령은 입력 ${cases.length}줄에 결과 ${cases.length}줄을 출력해야 하는데 ${realOut.length}줄을 출력했습니다.` };
	}
	const mismatches: Mismatch[] = [];
	cases.forEach((c, i) => {
		if (!same(leanOut[i], realOut[i], binding.compare)) mismatches.push({ input: c.label, lean: leanOut[i].trim(), real: realOut[i].trim() });
	});
	return { ...base, run: out.run, total: cases.length, ok: mismatches.length === 0, mismatches: mismatches.slice(0, 20) };
}
