// 실제 Lean과 Lake를 띄워 README 3장의 세션을 확인한다.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compareOne, generateCases, loadBindings } from "../src/compare.ts";
import { parseGoals, Project } from "../src/project.ts";
import { run } from "../src/sandbox.ts";
import { APPLICATION, COMPARE, compareScript, put, SPEC, SPEC_ALL, tempRoot, VERIFICATION, WORKSPACE } from "./fixtures.ts";

const root = tempRoot();
const project = new Project(root);
const failed = (r: { checks: { title: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.title);

test("init은 Lake 프로젝트와 네 파일을 만들고, 빈 상태로 검증을 통과한다", async () => {
	project.init();
	for (const f of ["lakefile.toml", "Specification.lean", "Workspace.lean", "Verification.lean", "Application.lean", ".gitignore"]) assert.ok(existsSync(join(project.dir, f)), f);
	const r = await project.verify("build");
	assert.deepEqual(failed(r), []);
	assert.equal(r.goals.length, 0);
});

test("규칙과 제약이 충돌하면 Workspace에서 증명이 실패한다", async () => {
	put(project, { Specification: SPEC_ALL, Workspace: WORKSPACE, Verification: VERIFICATION });
	const r = await project.verify("spec");
	assert.equal(r.ok, false);
	assert.deepEqual(failed(r), ["Workspace.lean", "Verification.lean"]);
	assert.match(r.checks.find((c) => c.title === "Workspace.lean")!.log.join("\n"), /unsolved goals/);
});

test("규칙을 고치면 목표가 모두 증명되고, Application까지 통과한다", async () => {
	put(project, { Specification: SPEC, Application: APPLICATION });
	const r = await project.verify("build");
	assert.deepEqual(failed(r), []);
	assert.deepEqual(r.goals, ["admin_never_locked", "member_locked_from_5", "member_free_below_5"]);
});

test("build 모드에서 잠긴 파일이 바뀌면 실패한다", async () => {
	const lock = project.fingerprint(["Specification", "Verification"]);
	assert.equal((await project.verify("build", lock)).ok, true);
	put(project, { Verification: VERIFICATION.slice(0, VERIFICATION.indexOf('/-- "5번 미만')) });
	assert.ok(failed(await project.verify("build", lock)).includes("잠긴 파일"));
	put(project, { Verification: VERIFICATION });
});

test("Verification은 Workspace에 맡긴 theorem만 담을 수 있다", () => {
	assert.equal(parseGoals(VERIFICATION).errors.length, 0);
	const own = parseGoals("import Specification\ntheorem a : ∀ n, locked .admin n = false := by\n  simp [locked]\n");
	assert.match(own.errors[0], /꼴이어야/);
	assert.match(parseGoals("theorem a : True := by exact Workspace.b\n").errors[0], /같은 이름/);
	assert.match(parseGoals("theorem a : Workspace.p := by exact Workspace.a\n").errors[0], /Specification.lean의 이름만/);
	assert.match(parseGoals("def x := 1\ntheorem a : True := by exact Workspace.a\n").errors[0], /theorem이 아닌/);
});

test("Workspace와 Application에는 sorry와 axiom을 쓸 수 없다", async () => {
	put(project, { Workspace: WORKSPACE.replace("simp [locked]", "sorry") });
	let r = await project.verify("spec");
	assert.match(r.checks.find((c) => c.title === "파일 규칙")!.log.join("\n"), /Workspace.lean: `sorry`/);
	put(project, { Workspace: WORKSPACE.replace("namespace Workspace\n", "namespace Workspace\naxiom cheat : False\n") });
	r = await project.verify("spec");
	assert.match(r.checks.find((c) => c.title === "파일 규칙")!.log.join("\n"), /`axiom`/);
	put(project, { Workspace: WORKSPACE.replace("import Specification", "import Specification\nimport Application") });
	r = await project.verify("spec");
	assert.match(r.checks.find((c) => c.title === "파일 규칙")!.log.join("\n"), /Application을 import할 수 없습니다/);
	put(project, { Workspace: WORKSPACE });
});

test("Specification의 axiom은 증명에 쓸 수 있다", async () => {
	const p = new Project(tempRoot());
	p.init();
	put(p, {
		Specification: "axiom threshold : Nat\naxiom threshold_pos : 0 < threshold\n",
		Workspace: "import Specification\nnamespace Workspace\ntheorem pos : 1 ≤ threshold := threshold_pos\nend Workspace\n",
		Verification: "import Specification\nimport Workspace\ntheorem pos : 1 ≤ threshold := by\n  exact Workspace.pos\n",
	});
	assert.deepEqual(failed(await p.verify("spec")), []);
});

test("실제 코드를 Application.lean과 비교한다", async () => {
	const before = await project.verify("build");
	assert.deepEqual(before.checks.filter((c) => !c.ok), []);
	mkdirSync(join(project.dir, "compare"), { recursive: true });
	writeFileSync(join(project.dir, "compare.json"), COMPARE);
	const { bindings, error } = loadBindings(project);
	assert.equal(error, undefined);
	const exec = (command: string, stdin: string) => run(["/bin/bash", "-c", command], { cwd: root, stdin });
	assert.ok(generateCases(bindings[0]).length >= 14);

	writeFileSync(join(project.dir, "compare", "locked.js"), compareScript(">="));
	const same = await compareOne(project, bindings[0], exec);
	assert.equal(same.error, undefined);
	assert.equal(same.ok, true);

	writeFileSync(join(project.dir, "compare", "locked.js"), compareScript(">"));
	const diff = await compareOne(project, bindings[0], exec);
	assert.equal(diff.ok, false);
	assert.deepEqual(diff.mismatches.map((m) => m.input), ["member, 5"]);
});
