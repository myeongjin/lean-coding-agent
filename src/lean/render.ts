// 원장 상태에서 Lean 파일 조각을 만든다. 모델은 정해진 자리만 채우고, 나머지는 여기서 만든다.
import { activeProps, implComplete } from "../ledger/ledger.ts";
import type { Item, State } from "../ledger/types.ts";
import type { Block } from "./runner.ts";

export const indent = (text: string, n: number) =>
	text
		.split("\n")
		.map((l) => (l.trim() ? " ".repeat(n) + l : l))
		.join("\n");

const oneLine = (s: string) => s.replace(/\s+/g, " ").replace(/-\//g, "- /").trim();

export function vocabSource(state: State): string {
	const lines: string[] = [];
	for (const t of state.vocab.types) lines.push(t, "");
	lines.push("structure System where");
	for (const f of state.vocab.fields) {
		if (f.doc) lines.push(`  /-- ${oneLine(f.doc)} -/`);
		lines.push(`  ${f.name} : ${f.type}`);
	}
	return lines.join("\n");
}

export function itemSource(item: Item, tag?: string): string {
	const src = item.source.by === "user" ? ` "${oneLine(item.source.quote)}" (${item.source.message})` : "";
	const doc = `/-- ${item.id}${tag ? ` [${tag}]` : ""} ${oneLine(item.text)}${src} -/`;
	return `${doc}\ndef ${item.id} (s : System) : Prop :=\n${indent(item.lean ?? "True", 2)}`;
}

export function implSource(state: State): string {
	if (!state.impl) return "";
	const lines: string[] = [];
	if (state.impl.helpers) lines.push(state.impl.helpers, "");
	lines.push("def impl : System where");
	for (const f of state.vocab.fields) lines.push(`  ${f.name} :=\n${indent(state.impl.fields[f.name] ?? "sorry", 4)}`);
	return lines.join("\n");
}

/** 어휘, 유효한 명제, 구현. 모든 검사 파일의 앞부분 */
export function prelude(state: State, opts: { impl?: boolean } = {}): Block[] {
	const blocks: Block[] = [{ key: "vocab", code: vocabSource(state) }];
	for (const item of activeProps(state)) blocks.push({ key: `item:${item.id}`, code: itemSource(item) });
	if (opts.impl !== false && implComplete(state)) blocks.push({ key: "impl", code: implSource(state) });
	return blocks;
}

const defs = (names: string[]) => names.join(", ");

/** 목표를 닫는 자동 전술 묶음 */
export const autoProve = (names: string[]) =>
	`first | decide | (simp [${defs(names)}]; done) | (intros; simp_all [${defs(names)}]; done) | (intros; simp_all [${defs(names)}] <;> omega) | (intros; omega) | grind [${defs(names)}] | (intros; simp_all [${defs(names)}, Bool.eq_false_iff, Nat.ble_eq, Nat.blt_eq, Nat.beq_eq] <;> omega)`;

/** 가정에서 False를 끌어내는 자동 전술 묶음 */
export const autoFalse = (names: string[]) => `first | (simp_all [${defs(names)}]; done) | grind [${defs(names)}] | omega`;

let counter = 0;
const fresh = (base: string) => `la_${base}_${++counter}`;

/** 증인 w가 명제들을 모두 만족하는지. 블록 키: `${key}:def`, `${key}:${id}` */
export function witnessBlocks(key: string, witness: string, props: Item[], proof?: string): { blocks: Block[]; name: string } {
	const name = fresh("w");
	const blocks: Block[] = [{ key: `${key}:def`, code: `def ${name} : System :=\n${indent(witness, 2)}` }];
	for (const p of props) {
		const thm = fresh(`w_${p.id}`);
		blocks.push({ key: `${key}:${p.id}`, theorem: thm, code: `theorem ${thm} : ${p.id} ${name} := by\n  ${autoProve([p.id, name])}` });
		if (proof) {
			// 모델이 낸 증명. 증인의 이름은 w로 쓸 수 있게 한다
			const user = fresh(`wu_${p.id}`);
			blocks.push({ key: `${key}:${p.id}:user`, theorem: user, code: `theorem ${user} : ${p.id} ${name} := by\n  unfold ${p.id} ${name}\n${indent(proof, 2)}` });
		}
	}
	return { blocks, name };
}

/** 명제 집합이 모순인지. 가정 이름은 h<ID> */
export function conflictBlock(key: string, ids: string[], proof?: string): Block {
	const thm = fresh("conflict");
	const hyps = ids.map((id) => `(h${id} : ${id} s)`).join(" ");
	const body = proof ? indent(proof, 2) : `  ${autoFalse(ids)}`;
	return { key, theorem: thm, code: `theorem ${thm} (s : System) ${hyps} : False := by\n${body}` };
}

/** 공허함 검사: 항상 참이거나 항상 거짓인 명제 */
export function vacuityBlocks(id: string): Block[] {
	const t = fresh(`vac_true_${id}`);
	const f = fresh(`vac_false_${id}`);
	return [
		{ key: `vac_true:${id}`, theorem: t, code: `theorem ${t} (s : System) : ${id} s := by\n  ${autoProve([id])}` },
		{ key: `vac_false:${id}`, theorem: f, code: `theorem ${f} (s : System) (h : ${id} s) : False := by\n  ${autoFalse([id])}` },
	];
}

/** Lean 구현이 항목을 만족하는지. 전제(가정) 이름은 h<ID> */
export function implProofBlock(key: string, id: string, uses: string[], proof?: string): Block {
	const thm = fresh(`impl_${id}`);
	const hyps = uses.map((u) => `(h${u} : ${u} impl) `).join("");
	const body = proof ? indent(proof, 2) : `  ${autoProve([id, "impl", ...uses])}`;
	return { key, theorem: thm, code: `theorem ${thm} ${hyps}: ${id} impl := by\n${body}` };
}

/** 빈틈: 모든 요구를 만족하면서 claim도 만족하는 증인이 있는지 */
export function gapBlocks(key: string, witness: string, claim: string, props: Item[]): Block[] {
	const w = witnessBlocks(key, witness, props);
	const claimName = fresh("gap_claim");
	const thm = fresh("gap");
	return [
		...w.blocks,
		{ key: `${key}:claim_def`, code: `def ${claimName} (s : System) : Prop :=\n${indent(claim, 2)}` },
		{ key: `${key}:claim`, theorem: thm, code: `theorem ${thm} : ${claimName} ${w.name} := by\n  ${autoProve([claimName, w.name])}` },
	];
}

export function evalBlock(key: string, expr: string): Block {
	return { key, code: `#eval (${expr.replace(/\n/g, " ")})` };
}
