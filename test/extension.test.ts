// 가짜 pi 위에서 확장을 돌려 게이트, 샌드박스, 컨텍스트 구성을 확인한다. 모델은 부르지 않는다.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import leanAgent from "../src/extension/index.ts";
import { destructive, readOnlyCommand } from "../src/extension/guardrails.ts";
import { SNAPSHOT_HEADER, trimContext } from "../src/extension/trim.ts";
import { sandboxAvailable } from "../src/sandbox.ts";
import { tempRoot } from "./helpers.ts";

const root = tempRoot();
process.chdir(root);
process.env.LEAN_AGENT_READBACK = "0";
mkdirSync(join(root, "auth"));
writeFileSync(join(root, "auth", "lock.js"), "module.exports = {};\n");

type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const tools = new Map<string, any>();
const commands = new Map<string, any>();
const sent: { content: string; trigger: boolean }[] = [];
const entries: any[] = [];
let ts = 1000;

const user = (text: string) => entries.push({ type: "message", id: `e${entries.length}`, message: { role: "user", content: [{ type: "text", text }], timestamp: ts++ } });
const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t };
const ctx: any = {
	cwd: root,
	hasUI: false,
	mode: "print",
	ui: { theme, setStatus() {}, notify() {}, setWorkingMessage() {}, confirm: async () => false },
	sessionManager: { getBranch: () => entries, getSessionId: () => "sess-1" },
	isIdle: () => true,
	model: undefined,
	modelRegistry: {},
};
const pi: any = {
	on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
	registerTool: (t: any) => tools.set(t.name, t),
	registerCommand: (name: string, c: any) => commands.set(name, c),
	registerMessageRenderer() {},
	appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
	sendMessage: (m: any, o: any) => sent.push({ content: String(m.content), trigger: !!o?.triggerTurn }),
	sendUserMessage() {},
};
const emit = async (name: string, event: any = {}) => {
	let out: any;
	for (const h of handlers.get(name) ?? []) out = (await h({ type: name, ...event }, ctx)) ?? out;
	return out;
};
const call = async (name: string, params: any) => {
	const r = await tools.get(name).execute("id", params, undefined, undefined, ctx);
	return r.content.map((c: any) => c.text).join("\n") as string;
};
const bash = async (command: string) => {
	try {
		return await call("bash", { command });
	} catch (e) {
		return `ERR ${(e as Error).message}`;
	}
};

leanAgent(pi);

test("대화 단계: 쓰기 도구와 원장 직접 수정을 막는다", async () => {
	await emit("session_start", { reason: "startup" });
	user("로그인 5번 이상 실패하면 회원 계정 잠가줘.");
	await emit("turn_start");
	const w = await emit("tool_call", { toolName: "write", toolCallId: "1", input: { path: "auth/lock.js", content: "x" } });
	assert.equal(w.block, true);
	assert.match(w.reason, /Lean 증명이 먼저/);
	const l = await emit("tool_call", { toolName: "edit", toolCallId: "2", input: { path: ".lean-agent/ledger/events.jsonl" } });
	assert.match(l.reason, /직접 고칠 수 없습니다/);
	assert.equal(await emit("tool_call", { toolName: "read", toolCallId: "3", input: { path: "auth/lock.js" } }), undefined);
});

test("대화 단계: bash는 읽을 수 있지만 작업 폴더에 쓸 수 없다", { skip: !sandboxAvailable() }, async () => {
	assert.match(await bash("cat auth/lock.js"), /module\.exports/);
	await bash("echo hacked > auth/lock.js; touch auth/new.js");
	assert.equal(readFileSync(join(root, "auth", "lock.js"), "utf8"), "module.exports = {};\n");
	assert.equal(existsSync(join(root, "auth", "new.js")), false);
});

test("컨텍스트: 원장 스냅숏이 앞에 오고, 정리되지 않은 메시지를 알린다", async () => {
	const out = await emit("context", { messages: entries.filter((e) => e.type === "message").map((e) => structuredClone(e.message)) });
	assert.ok(out.messages[0].content[0].text.startsWith(SNAPSHOT_HEADER));
	assert.match(out.messages[0].content[0].text, /정리하지 않은 사용자 메시지: m1/);
	assert.match(out.messages[1].content[0].text, /^\[m1\] 로그인/);
});

test("정리하지 않고 끝내면 다시 시킨다", async () => {
	await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [] }] });
	assert.equal(sent.length, 1);
	assert.equal(sent[0].trigger, true);
	assert.match(sent[0].content, /m1.*정리되지 않았습니다/);
});

test("요구를 말한 것만으로는 개발을 시작하지 않고, 증명이 끝난 다음 응답부터 쓰기가 열린다", async () => {
	const add = await call("ledger", {
		ops: [
			{ op: "extend_vocab", fields: [{ name: "locked", type: "Nat → Bool" }] },
			{ op: "add", kind: "requirement", text: "5번 이상 실패하면 잠근다", source: { message: "m1", quote: "5번 이상 실패하면" }, lean: "∀ n, 5 ≤ n → s.locked n = true" },
			{ op: "prove", kind: "consistency", witness: "{ locked := fun n => decide (5 ≤ n) }" },
		],
	});
	assert.match(add, /반영됨: R1/);
	const fake = await call("start_build", { message: "m1", quote: "개발해줘" });
	assert.match(fake, /거부됨/); // 사용자가 개발을 요청한 적이 없다

	user("좋아, 개발해줘.");
	await emit("input", { text: "좋아, 개발해줘.", source: "interactive" });
	await emit("turn_start");
	assert.match(await call("start_build", { message: "m2", quote: "개발해줘" }), /단계: Lean 구현/);
	await emit("turn_start");
	assert.equal((await emit("tool_call", { toolName: "write", toolCallId: "4", input: { path: "auth/lock.js" } })).block, true);

	const impl = await call("ledger", { ops: [{ op: "implement", fields: [{ name: "locked", value: "fun n => decide (5 ≤ n)" }] }] });
	assert.match(impl, /다음 응답부터 쓰기 도구가 열립니다/);
	// 증명이 통과한 그 응답 안에서는 아직 막혀 있다
	assert.equal((await emit("tool_call", { toolName: "write", toolCallId: "5", input: { path: "auth/lock.js" } })).block, true);
	await emit("turn_start");
	assert.equal(await emit("tool_call", { toolName: "write", toolCallId: "6", input: { path: "auth/lock.js" } }), undefined);
	// 개발 단계에서도 원장 원본은 못 고치고, 비교 코드는 쓸 수 있다
	assert.equal((await emit("tool_call", { toolName: "write", toolCallId: "7", input: { path: ".lean-agent/ledger/events.jsonl" } })).block, true);
	assert.equal(await emit("tool_call", { toolName: "write", toolCallId: "8", input: { path: ".lean-agent/ledger/bindings/locked.sh" } }), undefined);
	// 폴더 밖 수정과 삭제는 승인이 필요하다 (여기서는 물어볼 화면이 없어 거부된다)
	assert.equal((await emit("tool_call", { toolName: "write", toolCallId: "9", input: { path: "/tmp/outside.txt" } })).block, true);
	assert.equal((await emit("tool_call", { toolName: "bash", toolCallId: "10", input: { command: "rm -rf auth" } })).block, true);
});

test("개발 단계: bash로 작업 폴더에 쓸 수 있지만 원장과 폴더 밖, 네트워크는 막힌다", { skip: !sandboxAvailable() }, async () => {
	await bash("echo 'module.exports = { locked: (n) => n > 5 };' > auth/lock.js");
	assert.match(readFileSync(join(root, "auth", "lock.js"), "utf8"), /n > 5/);
	const before = readFileSync(join(root, ".lean-agent", "ledger", "events.jsonl"), "utf8");
	await bash("echo x >> .lean-agent/ledger/events.jsonl; echo y > ~/lean-agent-escape-test.txt");
	assert.equal(readFileSync(join(root, ".lean-agent", "ledger", "events.jsonl"), "utf8"), before);
	assert.equal(existsSync(join(process.env.HOME!, "lean-agent-escape-test.txt")), false);
	assert.match(await bash("curl -s -m 5 https://example.com || echo NETFAIL"), /NETFAIL/);
	assert.match(await bash("echo hi"), /hi/);
});

test("개발을 마치면 비교하고, 실제 코드의 오류를 잡아 다시 시킨다", { skip: !sandboxAvailable() }, async () => {
	mkdirSync(join(root, ".lean-agent", "ledger", "bindings"), { recursive: true });
	writeFileSync(join(root, ".lean-agent", "ledger", "bindings", "locked.js"), `const { locked } = require("../../../auth/lock.js");\nfor (const l of require("fs").readFileSync(0, "utf8").split("\\n").filter(Boolean)) console.log(locked(Number(l)));\n`);
	assert.match(await call("ledger", { ops: [{ op: "bind", field: "locked", call: "impl.locked {n}", params: [{ name: "n", type: "nat", boundaries: [5], max: 1000 }], command: "node .lean-agent/ledger/bindings/locked.js" }] }), /반영됨/);
	sent.length = 0;
	await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [] }] });
	assert.equal(sent.length, 1);
	assert.equal(sent[0].trigger, true);
	assert.match(sent[0].content, /입력 \(5\) → Lean true, 실제 false/);

	writeFileSync(join(root, "auth", "lock.js"), "module.exports = { locked: (n) => n >= 5 };\n");
	sent.length = 0;
	await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [] }] });
	assert.match(sent[0].content, /개발을 마쳤습니다/);
	assert.match(sent[0].content, /개 입력에서 Lean 구현과 일치/);
	assert.equal(sent[0].trigger, false);
	// 보고가 끝나면 다시 대화 단계다
	await emit("turn_start");
	assert.equal((await emit("tool_call", { toolName: "write", toolCallId: "11", input: { path: "auth/lock.js" } })).block, true);
});

test("사용자가 멈추면 자동으로 이어 가지 않는다", async () => {
	user("음 잠깐");
	sent.length = 0;
	await emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted", content: [] }] });
	assert.equal(sent.length, 0);
});

test("trimContext: 최근 주고받음만 원문으로 남기고 지난 도구 호출은 뺀다", () => {
	const msgs: any[] = [];
	const labels = new Map<number, string>();
	for (let i = 1; i <= 6; i++) {
		msgs.push({ role: "user", content: `질문 ${i}`, timestamp: i });
		labels.set(i, `m${i}`);
		msgs.push({ role: "assistant", content: [{ type: "toolCall", id: `t${i}`, name: "read", arguments: {} }], timestamp: i });
		msgs.push({ role: "toolResult", toolCallId: `t${i}`, content: [{ type: "text", text: "파일 내용" }], timestamp: i });
		msgs.push({ role: "assistant", content: [{ type: "text", text: `답 ${i}` }], timestamp: i });
	}
	const cur = msgs.slice(0, -1); // 6번째 턴은 아직 진행 중
	const out = trimContext(cur, { snapshot: "SNAP", labels, unsettled: new Set(), recent: 3 });
	const text = (m: any) => (typeof m.content === "string" ? m.content : m.content.map((c: any) => c.text ?? c.type).join(""));
	assert.deepEqual(out.map((m) => `${m.role}:${text(m)}`).slice(1), [
		"user:[m3] 질문 3", "assistant:답 3", "user:[m4] 질문 4", "assistant:답 4", "user:[m5] 질문 5", "assistant:답 5",
		"user:[m6] 질문 6", "assistant:toolCall", "toolResult:파일 내용",
	]);
	// 정리되지 않은 메시지는 오래돼도 빼지 않는다
	const keep = trimContext(cur, { snapshot: "SNAP", labels, unsettled: new Set(["m2"]), recent: 3 });
	assert.equal(text(keep[1]), "[m2] 질문 2");
});

test("명령 분류", () => {
	for (const c of ["rm -rf build", "git reset --hard", "git push origin main", "find . -name '*.o' -delete", "cd x && rm a"]) assert.equal(destructive(c), true, c);
	for (const c of ["npm test", "git status", "cargo build", "grep -r rm ."]) assert.equal(destructive(c), false, c);
	for (const c of ["ls -la", "git diff HEAD~1", "cat a | grep b", "cd src && rg foo"]) assert.equal(readOnlyCommand(c), true, c);
	for (const c of ["echo x > a", "npm install", "git commit -m x", "sed -i s/a/b/ f", "python script.py"]) assert.equal(readOnlyCommand(c), false, c);
});

test("명령과 렌더러가 오류 없이 동작한다", async () => {
	sent.length = 0;
	await commands.get("ledger").handler("", ctx);
	assert.match(sent[0].content, /# Lean Agent 원장/);
	assert.match(sent[0].content, /def R1 \(s : System\) : Prop :=/);
	await commands.get("why").handler("R1", ctx);
	assert.match(sent[1].content, /출처: 사용자 메시지 m1 "5번 이상 실패하면"/);
	assert.match(sent[1].content, /근거: Lean 구현에서 증명됨/);
	await commands.get("lean").handler("R1", ctx);
	assert.match(sent[2].content, /theorem impl_R1 : R1 impl/);
	await commands.get("build").handler("", ctx);
	assert.match(sent[3].content, /\/build로 개발을 요청/);

	const ledger = tools.get("ledger");
	const args = { ops: [{ op: "add", kind: "requirement", text: "x" }, { op: "prove", kind: "impl", item: "R1" }] };
	assert.match(ledger.renderCall(args, theme).render(200).join("\n"), /add requirement "x" · prove impl R1/);
	const details = { phase: "lean", result: { ok: false, errors: ["증명 실패"], added: [], notes: [], logs: [{ title: "구현 증명 실패: R3", ok: false, log: Array.from({ length: 10 }, (_, i) => `error: line ${i}`) }] } };
	const folded = ledger.renderResult({ content: [], details }, { expanded: false, isPartial: false }, theme).render(200).join("\n");
	assert.match(folded, /> error: line 5/);
	assert.match(folded, /4줄 더/);
	const open = ledger.renderResult({ content: [], details }, { expanded: true, isPartial: false }, theme).render(200).join("\n");
	assert.match(open, /> error: line 9/);
});
