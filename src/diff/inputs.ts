// 비교 입력 생성: 경계값과 그 앞뒤, 타입의 끝값, 시드를 고정한 무작위 값.
import type { Binding, Param } from "../ledger/types.ts";

export type Case = { real: string[]; lean: string; label: string };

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
