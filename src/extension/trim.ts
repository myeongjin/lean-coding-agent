// 모델에 보낼 메시지를 만든다: 원장 스냅숏 + 최근 대화 + 이번 턴의 도구 호출 (README 5.7절).
// pi의 타입에 기대지 않도록 메시지는 느슨한 모양으로 다룬다.

export type Msg = { role: string; content?: unknown; timestamp?: number; customType?: string; [k: string]: unknown };

export type TrimOptions = {
	snapshot: string;
	/** 사용자 메시지의 timestamp → 번호(m3) */
	labels: Map<number, string>;
	/** 아직 원장에 정리되지 않은 사용자 메시지 번호. 이 메시지들은 빼지 않는다 */
	unsettled: Set<string>;
	/** 원문으로 남길 이전 주고받음의 수 */
	recent: number;
};

export const SNAPSHOT_HEADER = "[원장 스냅숏: 프로그램이 만든 것이며 사용자 메시지가 아니다. 대화 기록 대신 이것을 기준으로 삼는다]";

function withLabel(m: Msg, label: string): Msg {
	const tag = `[${label}] `;
	if (typeof m.content === "string") return { ...m, content: tag + m.content };
	if (Array.isArray(m.content)) {
		let done = false;
		const content = m.content.map((c: any) => {
			if (!done && c?.type === "text") {
				done = true;
				return { ...c, text: tag + c.text };
			}
			return c;
		});
		return { ...m, content: done ? content : [{ type: "text", text: tag.trim() }, ...content] };
	}
	return m;
}

/** 지난 주고받음에서는 말만 남기고 도구 호출과 결과를 뺀다 */
function stripOld(m: Msg): Msg | undefined {
	if (m.role === "toolResult") return undefined;
	if (m.role === "custom" && String(m.customType ?? "").startsWith("lean-agent")) return undefined;
	if (m.role === "assistant" && Array.isArray(m.content)) {
		const text = m.content.filter((c: any) => c?.type === "text" && String(c.text ?? "").trim());
		if (!text.length) return undefined;
		return { ...m, content: text };
	}
	return m;
}

export function trimContext(messages: Msg[], opts: TrimOptions): Msg[] {
	// 화면에만 보이는 메시지는 모델에 보내지 않는다
	const msgs = messages.filter((m) => !(m.role === "custom" && m.customType === "lean-agent-view"));
	const userIdx = msgs.flatMap((m, i) => (m.role === "user" ? [i] : []));
	const snap: Msg = { role: "user", content: [{ type: "text", text: `${SNAPSHOT_HEADER}\n\n${opts.snapshot}` }], timestamp: 0 };
	if (!userIdx.length) return [snap, ...msgs];

	const labelOf = (m: Msg) => (typeof m.timestamp === "number" ? opts.labels.get(m.timestamp) : undefined);
	let cut = userIdx[Math.max(0, userIdx.length - 1 - opts.recent)];
	for (const i of userIdx) {
		const l = labelOf(msgs[i]);
		if (l && opts.unsettled.has(l) && i < cut) {
			cut = i;
			break;
		}
	}
	// 압축 요약 같은 앞머리 메시지는 그대로 둔다
	const head = msgs.slice(0, userIdx[0]).filter((m) => m.role !== "toolResult" && m.role !== "assistant");
	const current = userIdx[userIdx.length - 1];
	const out: Msg[] = [snap, ...(cut > userIdx[0] ? [] : head)];
	for (let i = cut; i < msgs.length; i++) {
		let m: Msg | undefined = msgs[i];
		if (i < current) m = stripOld(m);
		if (!m) continue;
		if (m.role === "user") {
			const l = labelOf(m);
			if (l) m = withLabel(m, l);
		}
		out.push(m);
	}
	return out;
}
