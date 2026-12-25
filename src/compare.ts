// Application.lean과 실제 코드에 같은 입력을 넣고 결과를 비교한다.
// 연결은 .lean-agent/compare.json에 적는다.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "./project.ts";

export type Param = {
	name: string;
	type: "nat" | "int" | "bool" | "enum" | "string";
	values?: { lean: string; real: string }[];
	min?: number;
	max?: number;
	boundaries?: number[];
};

export type Binding = {
	name: string;
	call: string; // Lean 식 템플릿. {name}이 인자로 바뀐다
	params: Param[];
	command: string; // 표준 입력의 한 줄(탭 구분)마다 결과 한 줄을 출력
	compare?: "eq" | "le" | "ge";
};

export type Mismatch = { input: string; lean: string; real: string };
export type Comparison = { name: string; command: string; total: number; ok: boolean; mismatches: Mismatch[]; error?: string };
export type Exec = (command: string, stdin: string) => Promise<{ code: number; stdout: string; stderr: string }>;
export type Case = { real: string[]; lean: string; label: string };

export function loadBindings(project: Project): { bindings: Binding[]; error?: string } {
	const file = join(project.dir, "compare.json");
	if (!existsSync(file)) return { bindings: [] };
	try {
		const data = JSON.parse(readFileSync(file, "utf8"));
		if (!Array.isArray(data)) return { bindings: [], error: "compare.json은 배열이어야 합니다." };
		for (const b of data) {
			if (!b?.name || !b?.call || !b?.command) return { bindings: [], error: "compare.json의 각 항목에는 name, call, command가 필요합니다." };
			b.params ??= [];
			for (const p of b.params) if (!String(b.call).includes(`{${p.name}}`)) return { bindings: [], error: `${b.name}: call에 {${p.name}}이 없습니다.` };
		}
		return { bindings: data as Binding[] };
	} catch (e) {
		return { bindings: [], error: `compare.json을 읽지 못했습니다: ${(e as Error).message}` };
	}
}

function mulberry32(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

type Value = { lean: string; real: string };

const U32_MAX = 4294967295;
const I32_MIN = -2147483648;
const I32_MAX = 2147483647;

/** 경계값과 그 앞뒤, 타입의 끝값, 시드를 고정한 무작위 값 */
export function valuesFor(p: Param, rand: () => number, randomCount = 4): Value[] {
	switch (p.type) {
		case "bool":
			return [
				{ lean: "true", real: "true" },
				{ lean: "false", real: "false" },
			];
		case "enum":
		case "string":
			return p.values ?? [];
		case "nat":
		case "int": {
			const min = p.type === "nat" ? Math.max(0, p.min ?? 0) : (p.min ?? I32_MIN);
			const max = p.max ?? (p.type === "nat" ? U32_MAX : I32_MAX);
			const set = new Set<number>([min, max]);
			for (const base of [0, 1, -1]) set.add(base);
			for (const b of p.boundaries ?? []) for (const d of [-1, 0, 1]) set.add(b + d);
			for (let i = 0; i < randomCount; i++) set.add(min + Math.floor(rand() * (max - min + 1)));
			return [...set]
				.filter((n) => Number.isInteger(n) && n >= min && n <= max)
				.sort((a, b) => a - b)
				.map((n) => ({ real: String(n), lean: n < 0 ? `(${n})` : String(n) }));
		}
		default:
			return [];
	}
}

/** 인자 값의 조합. 조합 수가 limit 이하면 전부, 넘으면 시드를 고정해 고른다. */
export function generateCases(binding: Binding, opts: { seed?: number; limit?: number } = {}): Case[] {
	const rand = mulberry32(opts.seed ?? 20261225);
	const limit = opts.limit ?? 400;
	const perParam = binding.params.map((p) => valuesFor(p, rand));
	if (perParam.some((v) => v.length === 0)) return [];
	let combos: Value[][] = [[]];
	for (const vals of perParam) combos = combos.flatMap((c) => vals.map((v) => [...c, v]));
	if (combos.length > limit) {
		for (let i = combos.length - 1; i > 0; i--) {
			const j = Math.floor(rand() * (i + 1));
			[combos[i], combos[j]] = [combos[j], combos[i]];
		}
		combos = combos.slice(0, limit);
	}
	return combos.map((combo) => {
		let lean = binding.call;
		binding.params.forEach((p, i) => {
			lean = lean.split(`{${p.name}}`).join(combo[i].lean);
		});
		return { real: combo.map((v) => v.real), lean, label: combo.map((v) => v.real).join(", ") };
	});
}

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
	if (!mode || mode === "eq") return a === b;
	const x = Number(a);
	const y = Number(b);
	if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
	return mode === "le" ? y <= x : y >= x;
}

export async function compareOne(project: Project, binding: Binding, exec: Exec): Promise<Comparison> {
	const base = { name: binding.name, command: binding.command };
	const fail = (total: number, error: string): Comparison => ({ ...base, total, ok: false, mismatches: [], error });
	const cases = generateCases(binding);
	if (!cases.length) return fail(0, "비교할 입력이 없습니다. params의 values를 확인하세요.");

	const leanOut = await project.eval(cases.map((c) => `#eval (${c.lean})`), ["Application"]);
	const bad = leanOut.findIndex((r) => !r.ok);
	if (bad >= 0) return fail(cases.length, `Application.lean을 실행하지 못했습니다 (${cases[bad].lean}): ${leanOut[bad].error}`);

	const out = await exec(binding.command, cases.map((c) => c.real.join("\t")).join("\n") + "\n");
	if (out.code !== 0) return fail(cases.length, `비교 명령이 실패했습니다 (종료 코드 ${out.code}): ${(out.stderr || out.stdout).trim().slice(-800)}`);
	const realOut = out.stdout.replace(/\n$/, "").split("\n");
	if (realOut.length !== cases.length) return fail(cases.length, `비교 명령은 입력 ${cases.length}줄에 결과 ${cases.length}줄을 출력해야 하는데 ${realOut.length}줄을 출력했습니다.`);

	const mismatches: Mismatch[] = [];
	cases.forEach((c, i) => {
		if (!same(leanOut[i].out, realOut[i], binding.compare)) mismatches.push({ input: c.label, lean: leanOut[i].out.trim(), real: realOut[i].trim() });
	});
	return { ...base, total: cases.length, ok: mismatches.length === 0, mismatches: mismatches.slice(0, 20) };
}

export function formatComparison(c: Comparison): string {
	if (c.error) return `✗ 비교 실패 \`${c.name}\`: ${c.error}`;
	if (c.ok) return `✓ 실제 코드 \`${c.name}\` (${c.command}): ${c.total}개 입력에서 Application.lean과 일치`;
	return [`✗ 불일치 \`${c.name}\`: ${c.total}개 입력 중 다음에서 실제 코드가 Application.lean과 다릅니다`, ...c.mismatches.slice(0, 5).map((m) => `    입력 (${m.input}) → Lean ${m.lean}, 실제 ${m.real}`)].join("\n");
}
