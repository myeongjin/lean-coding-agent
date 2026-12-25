// 가짜 pi 위에서 확장을 돌려 모드 전환, 수정 범위, 샌드박스, 검증 반복을 확인한다. 모델은 부르지 않는다.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import leanAgent from "../src/extension/index.ts";
import { destructive, readOnlyCommand } from "../src/extension/guardrails.ts";
import { Project } from "../src/project.ts";
import { sandboxAvailable } from "../src/sandbox.ts";
import { APPLICATION, COMPARE, compareScript, put, SPEC, SPEC_ALL, tempRoot, VERIFICATION, WORKSPACE } from "./fixtures.ts";

const root = tempRoot();
process.chdir(root);
delete process.env.LEAN_AGENT_MODE;
mkdirSync(join(root, "auth"));
writeFileSync(join(root, "auth", "lock.js"), "module.exports = {};\n");
const project = new Project(root);

type Handler = (event: any, ctx: any) => any;
const handlers = new Map<string, Handler[]>();
const tools = new Map<string, any>();
const sent: { content: string; trigger: boolean }[] = [];
const notes: string[] = [];
let status = "";
let editorFactory: any;

const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t };
const ctx: any = {
	cwd: root,
	hasUI: true,
	ui: {
		theme,
		setStatus: (_k: string, t: string) => (status = t),
		notify: (t: string) => notes.push(t),
		setWorkingMessage() {},
		confirm: async () => false,
		setEditorComponent: (f: any) => (editorFactory = f),
	},
};
const pi: any = {
	on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
	registerTool: (t: any) => tools.set(t.name, t),
	registerCommand() {},
	registerMessageRenderer() {},
	sendMessage: (m: any, o: any) => sent.push({ content: String(m.content), trigger: !!o?.triggerTurn }),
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
const write = (path: string) => emit("tool_call", { toolName: "write", input: { path } });
const lean = (f: string) => `.lean-agent/${f}.lean`;
const prompt = async () => (await emit("before_agent_start", { systemPrompt: "BASE" }))?.systemPrompt as string | undefined;
const end = () => emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });

leanAgent(pi);
let editor: any;
const shiftTab = () => editor.handleInput("\x1b[Z");

test("Manual 모드로 시작하고, Lean 관련 처리를 하지 않는다", async () => {
	await emit("session_start");
	assert.match(status, /^\[Manual\]/);
	assert.equal(existsSync(project.dir), false);
	assert.equal(await prompt(), undefined);
	assert.equal(await write("auth/lock.js"), undefined);
	assert.match(await call("lean_verify", {}), /Manual 모드에서는 검증하지 않습니다/);
	await end();
	assert.equal(sent.length, 0);
});

test("Shift+Tab으로 Manual → Plan → Code → Manual 순으로 바뀐다", async () => {
	const kb: any = { matches: () => false, getKeys: () => [] };
	editor = editorFactory({ requestRender() {}, terminal: { rows: 24, columns: 80 } }, { borderColor: (t: string) => t, selectList: {} }, kb);
	shiftTab();
	assert.match(status, /^\[Plan\]/);
	assert.ok(existsSync(join(project.dir, "lakefile.toml")), "Plan에 들어오면 Lake 프로젝트를 만든다");
	shiftTab();
	assert.match(status, /^\[Code\]/);
	shiftTab();
	assert.match(status, /^\[Manual\]/);
	shiftTab();
	assert.match(notes.at(-1)!, /^Plan 모드/);
});

test("Plan: Specification·Verification·Workspace만 고칠 수 있다", async () => {
	assert.match((await prompt())!, /지금은 Plan 모드[\s\S]*\.lean-agent\/Specification\.lean/);
	for (const f of ["Specification", "Verification", "Workspace"]) assert.equal(await write(lean(f)), undefined, f);
	assert.match((await write(lean("Application"))).reason, /Plan 모드에서는 Application.lean을 고칠 수 없습니다/);
	assert.match((await write("auth/lock.js")).reason, /실제 코드를 고치지 않습니다/);
	assert.match((await write(".lean-agent/lakefile.toml")).reason, /정해진 Lean 파일만/);
});

test("Plan: bash도 같은 범위에만 쓸 수 있다", { skip: !sandboxAvailable() }, async () => {
	await bash("echo hacked > auth/lock.js");
	assert.equal(readFileSync(join(root, "auth", "lock.js"), "utf8"), "module.exports = {};\n");
	await bash("echo '-- x' >> .lean-agent/Application.lean");
	assert.doesNotMatch(project.read("Application"), /-- x/);
	await bash("echo '-- x' >> .lean-agent/Workspace.lean");
	assert.match(project.read("Workspace"), /-- x/);
});

test("Plan: 검증에 실패하면 알리기만 하고 이어 가지 않는다", async () => {
	put(project, { Specification: SPEC_ALL, Workspace: WORKSPACE, Verification: VERIFICATION });
	await end();
	assert.equal(sent.length, 1);
	assert.equal(sent[0].trigger, false);
	assert.match(sent[0].content, /검증 실패[\s\S]*Workspace\.lean[\s\S]*unsolved goals/);
	assert.match(status, /목표 3 · 검증 실패/);
	await end();
	assert.equal(sent.length, 1, "바뀐 것이 없으면 다시 알리지 않는다");
	put(project, { Specification: SPEC });
	await end();
	assert.equal(sent.length, 1);
	assert.match(status, /목표 3 · 검증 통과/);
});

test("Code: Specification과 Verification은 잠기고, 목표가 증명돼야 실제 코드를 고칠 수 있다", async () => {
	put(project, { Workspace: WORKSPACE.replace("simp [locked]", "simp") });
	shiftTab();
	assert.match(status, /^\[Code\]/);
	assert.match((await prompt())!, /지금은 Code 모드/);
	assert.match((await write(lean("Specification"))).reason, /잠겨 있습니다/);
	assert.match((await write(lean("Verification"))).reason, /잠겨 있습니다/);
	assert.equal(await write(lean("Workspace")), undefined);
	assert.equal(await write(lean("Application")), undefined);
	assert.match((await write("auth/lock.js")).reason, /목표가 모두 증명된 뒤에만/);
	if (sandboxAvailable()) {
		await bash("echo hacked > auth/lock.js");
		assert.equal(readFileSync(join(root, "auth", "lock.js"), "utf8"), "module.exports = {};\n");
	}
});

test("Code: 검증에 실패하면 최대 5번 다시 시도하게 한다", async () => {
	sent.length = 0;
	for (let i = 1; i <= 5; i++) {
		await write(lean("Workspace"));
		await end();
		assert.equal(sent.at(-1)!.trigger, true);
		assert.match(sent.at(-1)!.content, new RegExp(`검증 결과 \\(${i}/5\\)`));
	}
	await write(lean("Workspace"));
	await end();
	assert.equal(sent.length, 6);
	assert.equal(sent.at(-1)!.trigger, false);
	assert.match(sent.at(-1)!.content, /5번 다시 시도했지만/);
});

test("Code: 증명이 끝나면 실제 코드를 고칠 수 있고, Application.lean과 비교한다", async () => {
	sent.length = 0;
	await emit("input", { source: "user" });
	put(project, { Workspace: WORKSPACE, Application: APPLICATION });
	assert.equal(await write("auth/lock.js"), undefined);
	assert.equal(await write(".lean-agent/compare.json"), undefined);
	if (sandboxAvailable()) {
		await bash("echo '// ok' >> auth/lock.js");
		assert.match(readFileSync(join(root, "auth", "lock.js"), "utf8"), /\/\/ ok/);
		await bash("echo '-- x' >> .lean-agent/Specification.lean");
		assert.equal(project.read("Specification"), SPEC);
	}

	await end();
	assert.equal(sent.at(-1)!.trigger, true);
	assert.match(sent.at(-1)!.content, /비교할 연결이 없습니다/);

	mkdirSync(join(project.dir, "compare"), { recursive: true });
	writeFileSync(join(project.dir, "compare.json"), COMPARE);
	writeFileSync(join(project.dir, "compare", "locked.js"), compareScript(">"));
	await write(".lean-agent/compare.json");
	await end();
	assert.equal(sent.at(-1)!.trigger, true);
	assert.match(sent.at(-1)!.content, /불일치 `locked`[\s\S]*입력 \(member, 5\) → Lean true, 실제 false/);

	writeFileSync(join(project.dir, "compare", "locked.js"), compareScript(">="));
	await write(".lean-agent/compare/locked.js");
	await end();
	assert.equal(sent.at(-1)!.trigger, false);
	assert.match(sent.at(-1)!.content, /검증 통과: 목표 3개[\s\S]*개 입력에서 Application.lean과 일치/);
	const n = sent.length;
	await end();
	assert.equal(sent.length, n, "바뀐 것이 없으면 같은 보고를 되풀이하지 않는다");
});

test("Code: 잠긴 파일이 바뀌면 검증에 실패한다", async () => {
	put(project, { Verification: VERIFICATION.slice(0, VERIFICATION.indexOf('/-- "5번 미만')) });
	assert.match(await call("lean_verify", {}), /잠긴 파일/);
	put(project, { Verification: VERIFICATION });
	assert.match(await call("lean_verify", {}), /검증 통과/);
});

test("명령 분류", () => {
	assert.equal(destructive("rm -rf build"), true);
	assert.equal(destructive("git reset --hard"), true);
	assert.equal(destructive("npm test"), false);
	assert.equal(readOnlyCommand("git status && ls src"), true);
	assert.equal(readOnlyCommand("echo x > a.txt"), false);
});
