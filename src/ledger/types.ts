// 원장의 타입. 이 폴더는 pi, 모델, Lean을 import하지 않는다.

export type ItemKind = "requirement" | "decision" | "observation" | "assumption" | "question";

export type ItemStatus =
	| "proposed" // Lean 명제가 아직 없다
	| "active"
	| "superseded"
	| "retracted"
	| "resolved" // 질문만: 답을 받음
	| "stale"; // 관찰만: 근거가 된 파일이 바뀜

export type Source =
	| { by: "user"; session: string; message: string; quote: string; context?: string[] }
	| { by: "tool"; run: string }
	| { by: "agent"; reason: string };

export type Item = {
	id: string; // R1, D2, O3, A4, Q5
	kind: ItemKind;
	text: string;
	source: Source;
	lean?: string; // `s : System`을 쓰는 Prop 본문
	status: ItemStatus;
	supersedes: string[];
	supersededBy?: string;
	failures: string[]; // 실패 로그 (정정 이력)
};

export type Field = { name: string; type: string; doc?: string };

export type Vocab = { types: string[]; fields: Field[] };

export type Impl = { fields: Record<string, string>; helpers: string };

export type Consistency =
	| { status: "empty"; basis: string }
	| { status: "consistent"; basis: string; witness: string }
	| { status: "conflict"; basis: string; items: string[]; proof: string }
	| { status: "unknown"; basis: string; witness?: string };

export type ImplProof = { item: string; proof: string; uses: string[]; basis: string; axioms: string[] };

export type Param = {
	name: string;
	type: "nat" | "int" | "bool" | "enum" | "string";
	values?: { lean: string; real: string }[];
	min?: number;
	max?: number;
	boundaries?: number[];
};

export type Binding = {
	field: string;
	call: string; // Lean 식 템플릿. {name}이 인자로 바뀐다
	params: Param[];
	command: string; // 표준 입력의 한 줄(탭 구분)마다 결과 한 줄을 출력
	compare: "eq" | "le" | "ge";
};

export type Mismatch = { input: string; lean: string; real: string };

export type Comparison = {
	field: string;
	run: string;
	workspace: string;
	basis: string; // impl + binding 해시
	total: number;
	ok: boolean;
	mismatches: Mismatch[];
	error?: string;
};

export type Gap = { id: number; claim: string; witness: string; text: string; question?: string };

export type State = {
	vocab: Vocab;
	items: Record<string, Item>;
	order: string[];
	counters: Record<string, number>;
	impl?: Impl;
	consistency: Consistency;
	implProofs: Record<string, ImplProof>;
	bindings: Record<string, Binding>;
	comparisons: Record<string, Comparison>;
	gaps: Gap[];
	settled: Record<string, true>; // "<session>:<message>"
	restorePoints: string[];
	seq: number;
};

export type EventBody =
	| { type: "vocab_extended"; types?: string; fields: Field[] }
	| { type: "item_added"; item: Item }
	| { type: "item_formalized"; id: string; lean: string }
	| { type: "item_status"; id: string; status: ItemStatus; by?: string; source?: Source }
	| { type: "check_failed"; id: string; log: string }
	| { type: "impl_set"; impl: Impl }
	| { type: "consistency_set"; consistency: Consistency }
	| { type: "impl_proof_set"; proof: ImplProof }
	| { type: "gap_recorded"; gap: Gap }
	| { type: "binding_set"; binding: Binding }
	| { type: "comparison_set"; comparison: Comparison }
	| { type: "message_settled"; session: string; message: string }
	| { type: "restore_point"; ref: string };

export type LedgerEvent = EventBody & { seq: number; ts: string };

// 모델이 `ledger` 도구로 내는 변경안
export type SourceRef = { message: string; quote: string };

export type Op =
	| { op: "extend_vocab"; types?: string; fields?: Field[] }
	| {
			op: "add";
			kind: ItemKind;
			text: string;
			source?: SourceRef;
			context?: string[];
			reason?: string;
			run?: string;
			lean?: string;
			supersedes?: string[];
			resolves?: string[];
	  }
	| { op: "formalize"; id: string; lean: string }
	| { op: "retract"; id: string; source?: SourceRef; reason?: string }
	| { op: "resolve"; id: string; source: SourceRef }
	| { op: "implement"; fields: { name: string; value: string }[]; helpers?: string }
	| {
			op: "prove";
			kind: "consistency" | "conflict" | "gap" | "impl";
			witness?: string;
			items?: string[];
			claim?: string;
			text?: string;
			item?: string;
			uses?: string[];
			proof?: string;
	  }
	| { op: "bind"; field: string; call: string; params?: Param[]; command: string; compare?: "eq" | "le" | "ge" }
	| { op: "no_change"; message: string };

/** 불변식 검사에 필요한 바깥 정보. 확장이 주입한다. */
export type Env = {
	session: string;
	/** 사용자 메시지 원문. 사용자 메시지가 아니면 undefined */
	userMessage(label: string): string | undefined;
	runExists(run: string): boolean;
};
