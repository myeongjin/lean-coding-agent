// README 3장의 세션을 실제 Lean으로 재현한다.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import type { Exec } from "../src/diff/compare.ts";
import { Engine } from "../src/engine/engine.ts";
import { isProved, requirementStatus } from "../src/ledger/ledger.ts";
import { envOf, MESSAGES, tempRoot } from "./helpers.ts";

const env = envOf(MESSAGES);
const root = tempRoot();
const engine = new Engine(root);
const VOCAB = {
	op: "extend_vocab" as const,
	types: "inductive Role | member | admin\n  deriving DecidableEq, Repr",
	fields: [{ name: "locked", type: "Role → Nat → Bool", doc: "역할과 연속 실패 횟수를 받아 계정이 잠기는지" }],
};

test("3.1 요구를 적는다", async () => {
	const r = await engine.apply(
		[VOCAB, { op: "add", kind: "requirement", text: "5번 이상 실패하면 잠근다", source: { message: "m1", quote: "로그인 5번 이상 실패하면 계정 잠가줘" }, lean: "∀ r n, 5 ≤ n → s.locked r n = true" }],
		env,
	);
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(engine.state.items.R1.status, "active");
	// 자동으로는 증인을 만들 수 없으므로 unknown이다
	assert.equal(engine.state.consistency.status, "unknown");
	const w = await engine.apply([{ op: "prove", kind: "consistency", witness: "{ locked := fun _ n => decide (5 ≤ n) }" }], env);
	assert.equal(w.ok, true, JSON.stringify(w));
	assert.equal(engine.state.consistency.status, "consistent");
});

test("컴파일되지 않는 명제, 공허한 명제, 금지 구문은 거부한다", async () => {
	const bad = await engine.apply([{ op: "add", kind: "requirement", text: "x", source: { message: "m2", quote: "관리자" }, lean: "∀ n, s.nope n = false" }], env);
	assert.equal(bad.ok, false);
	assert.match(bad.logs[0].title, /컴파일 실패/);
	const vac = await engine.apply([{ op: "add", kind: "requirement", text: "x", source: { message: "m2", quote: "관리자" }, lean: "∀ n : Nat, n = n" }], env);
	assert.match(vac.errors.join(), /어떤 시스템에서도 참/);
	const evil = await engine.apply([{ op: "add", kind: "requirement", text: "x", source: { message: "m2", quote: "관리자" }, lean: "by sorry" }], env);
	assert.match(evil.errors.join(), /sorry/);
	assert.equal(engine.state.items.R2, undefined);
});

test("3.2 모순을 발견하고, 대체한 뒤 양립을 확인한다", async () => {
	const r = await engine.apply([{ op: "add", kind: "requirement", text: "관리자는 잠그지 않는다", source: { message: "m2", quote: "관리자는 절대 잠그지 마" }, lean: "∀ n, s.locked .admin n = false" }], env);
	assert.equal(r.ok, true, JSON.stringify(r));
	if (engine.state.consistency.status !== "conflict") {
		// 자동 전술이 못 찾으면 모델이 증명을 낸다 (README의 증명)
		const p = await engine.apply([{ op: "prove", kind: "conflict", items: ["R1", "R2"], proof: "have a := hR1 .admin 5 (by decide)\nhave b := hR2 5\nsimp_all" }], env);
		assert.equal(p.ok, true, JSON.stringify(p));
	}
	const c = engine.state.consistency;
	assert.equal(c.status, "conflict");
	assert.deepEqual(c.status === "conflict" && c.items, ["R1", "R2"]);
	assert.equal(engine.phase(true), "talk"); // 충돌이 있으면 개발을 시작하지 못한다

	const r3 = await engine.apply(
		[
			{ op: "add", kind: "requirement", text: "일반 회원만 5번 이상 실패하면 잠근다", source: { message: "m3", quote: "응" }, context: ["m2"], lean: "∀ n, 5 ≤ n → s.locked .member n = true", supersedes: ["R1"] },
			{ op: "prove", kind: "consistency", witness: "{ locked := fun r n => decide (r = .member) && decide (5 ≤ n) }" },
		],
		env,
	);
	assert.equal(r3.ok, true, JSON.stringify(r3));
	assert.equal(engine.state.items.R1.status, "superseded");
	assert.equal(engine.state.consistency.status, "consistent");
});

test("3.3 빈틈을 찾고 요구를 보충한다", async () => {
	const wrong = await engine.apply([{ op: "prove", kind: "gap", witness: "{ locked := fun _ _ => false }", claim: "s.locked .member 0 = true", text: "x" }], env);
	assert.equal(wrong.ok, false); // 증인이 요구를 만족하지 않는다
	const g = await engine.apply(
		[{ op: "prove", kind: "gap", witness: "{ locked := fun r _ => decide (r = .member) }", claim: "s.locked .member 0 = true", text: "5번 미만일 때의 동작이 정해지지 않았습니다. 잠그지 않는 것으로 할까요?" }],
		env,
	);
	assert.equal(g.ok, true, JSON.stringify(g));
	assert.equal(engine.state.items.Q1.status, "active");
	assert.equal(engine.clean().clean, false); // 질문이 열려 있다
	const r4 = await engine.apply(
		[{ op: "add", kind: "requirement", text: "5번 미만이면 회원을 잠그지 않는다", source: { message: "m4", quote: "당연하지" }, context: ["m3"], lean: "∀ n, n < 5 → s.locked .member n = false", resolves: ["Q1"] }],
		env,
	);
	assert.equal(r4.ok, true, JSON.stringify(r4));
	assert.equal(engine.state.items.Q1.status, "resolved");
	assert.equal(engine.state.consistency.status, "consistent"); // 이전 증인이 R4도 만족한다
	assert.equal(engine.clean().clean, true);
	assert.equal(engine.phase(true), "lean");
});

test("3.4 틀린 구현은 증명에 실패하고, 고치면 통과한다", async () => {
	const wrong = await engine.apply([{ op: "implement", fields: [{ name: "locked", value: "fun role failures => role = .member && failures > 5" }] }], env);
	assert.equal(wrong.ok, true, JSON.stringify(wrong));
	assert.equal(isProved(engine.state, "R2"), true);
	assert.equal(isProved(engine.state, "R3"), false);
	const fail = wrong.logs.find((l) => l.title.includes("R3"));
	assert.ok(fail && !fail.ok && fail.log.join("\n").includes("error:"), JSON.stringify(wrong.logs));
	assert.equal(engine.phase(true), "lean"); // 증명이 실패하면 개발 단계로 가지 못한다
	assert.equal(engine.failures.length > 0, true);

	const right = await engine.apply([{ op: "implement", fields: [{ name: "locked", value: "fun role failures => role = .member && failures ≥ 5" }] }], env);
	assert.equal(right.ok, true, JSON.stringify(right));
	for (const id of ["R2", "R3", "R4"]) assert.equal(isProved(engine.state, id), true, id);
	assert.equal(engine.phase(true), "develop");
	assert.equal(engine.phase(false), "talk");
});

function harness(body: string): string {
	const dir = join(root, ".lean-agent", "ledger", "bindings");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "locked.sh");
	writeFileSync(file, `#!/bin/bash\nwhile IFS=$'\\t' read -r role failures; do\n${body}\ndone\n`);
	chmodSync(file, 0o755);
	return file;
}
let runs = 0;
const exec: Exec = async (command, stdin) => {
	const r = spawnSync("/bin/bash", ["-c", command], { cwd: root, input: stdin, encoding: "utf8" });
	return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr, run: `r${++runs}` };
};

test("3.5 실제 코드와 비교한다: 일부러 넣은 오류를 잡는다", async () => {
	const bind = await engine.apply(
		[
			{
				op: "bind",
				field: "locked",
				call: "impl.locked {role} {failures}",
				params: [
					{ name: "role", type: "enum", values: [{ lean: ".member", real: "member" }, { lean: ".admin", real: "admin" }] },
					{ name: "failures", type: "nat", boundaries: [5] },
				],
				command: "bash .lean-agent/ledger/bindings/locked.sh",
			},
		],
		env,
	);
	assert.equal(bind.ok, true, JSON.stringify(bind));

	harness('  if [ "$role" = member ] && [ "$failures" -gt 5 ]; then echo true; else echo false; fi'); // 5번 초과: 오류
	const bad = await engine.compare(exec, "w1");
	assert.equal(bad.comparisons[0].ok, false);
	assert.deepEqual(bad.comparisons[0].mismatches.map((m) => m.input), ["member, 5"]);
	assert.equal(requirementStatus(engine.state, "R3", "w1"), "mismatch");

	harness('  if [ "$role" = member ] && [ "$failures" -ge 5 ]; then echo true; else echo false; fi');
	const good = await engine.compare(exec, "w2");
	assert.equal(good.comparisons[0].ok, true, JSON.stringify(good));
	assert.ok(good.comparisons[0].total >= 14);
	for (const id of ["R2", "R3", "R4"]) assert.equal(requirementStatus(engine.state, id, "w2"), "met");
	// 파일이 바뀌면 met은 proved로 돌아간다
	assert.equal(requirementStatus(engine.state, "R3", "w3"), "proved");
	await engine.markStale("w3");
	const obs = Object.values(engine.state.items).filter((i) => i.kind === "observation");
	assert.deepEqual(obs.map((o) => o.status), ["superseded", "stale"]);
});

test("어휘가 늘면 구현과 증인을 다시 채워야 한다", async () => {
	const r = await engine.apply([{ op: "extend_vocab", fields: [{ name: "maxFailures", type: "Nat" }] }], env);
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(isProved(engine.state, "R3"), false);
	assert.equal(engine.state.consistency.status, "unknown");
	const again = await engine.apply(
		[
			{ op: "prove", kind: "consistency", witness: "{ locked := fun r n => decide (r = .member) && decide (5 ≤ n), maxFailures := 5 }" },
			{ op: "implement", fields: [{ name: "maxFailures", value: "5" }] },
		],
		env,
	);
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal(isProved(engine.state, "R3"), true);
	assert.equal(new Engine(root).state.items.R3.text, engine.state.items.R3.text); // 새 세션에서도 그대로
});

test("자연어 원장 모드는 Lean 없이 항목만 관리한다", async () => {
	const e = new Engine(tempRoot(), { mode: "natural" });
	const r = await e.apply([{ op: "add", kind: "requirement", text: "5번 이상 실패하면 잠근다", source: { message: "m1", quote: "잠가줘" } }], env);
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(e.lean.runs, 0);
	assert.equal(e.phase(true), "develop");
});

test("증인: 자동 전술이 약한 식도 통과하고, 모델이 낸 증명도 쓴다", async () => {
	const e = new Engine(tempRoot());
	const base = await e.apply(
		[
			{ op: "extend_vocab", types: "inductive Role | member | admin", fields: [{ name: "locked", type: "Role → Nat → Bool" }] },
			{ op: "add", kind: "requirement", text: "a", source: { message: "m1", quote: "잠가줘" }, lean: "∀ n, 5 ≤ n → s.locked .member n = true" },
			{ op: "add", kind: "requirement", text: "b", source: { message: "m4", quote: "당연하지" }, lean: "∀ n, n < 5 → s.locked .member n = false" },
			{ op: "add", kind: "requirement", text: "c", source: { message: "m2", quote: "관리자" }, lean: "∀ n, s.locked .admin n = false" },
		],
		env,
	);
	assert.equal(base.ok, true, JSON.stringify(base));
	const wrong = await e.apply([{ op: "prove", kind: "consistency", witness: "{ locked := fun _ n => decide (5 ≤ n) }" }], env);
	assert.equal(wrong.ok, false); // 관리자도 잠그는 증인은 R3을 어긴다
	const ble = await e.apply([{ op: "prove", kind: "consistency", witness: "{ locked := fun r n => match r with | .member => Nat.ble 5 n | .admin => false }" }], env);
	assert.equal(ble.ok, true, JSON.stringify(ble));
});
