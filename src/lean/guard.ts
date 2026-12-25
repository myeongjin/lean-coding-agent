// 모델이 쓴 Lean 조각을 파일에 넣기 전에 거른다.
// 금지 목록은 우회될 수 있으므로 주 방어선이 아니다. 주 방어선은 샌드박스와 공리 검사다.

const DANGEROUS =
	/(#[A-Za-z_]\w*|\b(run_cmd|run_elab|run_meta|macro|macro_rules|elab|elab_rules|syntax|declare_syntax_cat|initialize|builtin_initialize|unsafe|import|axiom|sorry|admit|native_decide|sorryAx|implemented_by|extern|csimp|opaque|partial|set_option|open|namespace|section|end|attribute|notation|infix|infixl|infixr|prefix|postfix|universe|variable|export|mutual|local|scoped|instance|IO|unsafeCast|ofReduceBool|trustCompiler)\b)/;

const DECLARATION = /\b(def|theorem|lemma|abbrev|structure|inductive|class|example|deriving|private|protected|noncomputable)\b/;

export type Slot = "term" | "decl";

/** 문제가 없으면 undefined, 있으면 이유 */
export function guard(text: string, slot: Slot, where: string): string | undefined {
	const stripped = text.replace(/"(?:[^"\\]|\\.)*"/g, '""');
	if (stripped.includes("/-") || stripped.includes("-/")) return `${where}: 블록 주석(/- -/)은 쓸 수 없습니다.`;
	const noComments = stripped.replace(/--.*$/gm, "");
	const d = DANGEROUS.exec(noComments);
	if (d) return `${where}: "${d[0]}"는 쓸 수 없습니다.`;
	if (slot === "term") {
		const m = DECLARATION.exec(noComments);
		if (m) return `${where}: 이 자리에는 식만 쓸 수 있습니다 ("${m[0]}" 선언 불가).`;
	}
	const open = (noComments.match(/[([{⟨]/g) ?? []).length;
	const close = (noComments.match(/[)\]}⟩]/g) ?? []).length;
	if (open !== close) return `${where}: 괄호의 짝이 맞지 않습니다.`;
	return undefined;
}

export const ALLOWED_AXIOMS = new Set(["propext", "Quot.sound", "Classical.choice"]);
