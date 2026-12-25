import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanliness, emptyState, plan, reduce, unsettled } from "../src/ledger/ledger.ts";
import { Store } from "../src/ledger/store.ts";
import type { Op, State } from "../src/ledger/types.ts";
import { envOf, MESSAGES, tempRoot } from "./helpers.ts";

const env = envOf(MESSAGES, ["r1"]);
const apply = (s: State, ops: Op[]) => {
	const p = plan(s, ops, env);
	return { state: p.events.reduce(reduce, s), ...p };
};

test("요구의 출처는 사용자 메시지뿐이다", () => {
	const r = apply(emptyState(), [{ op: "add", kind: "requirement", text: "잠근다", reason: "파일에 그렇게 적혀 있음", lean: "True" }]);
	assert.match(r.errors.join("\n"), /사용자 메시지/);
	const r2 = apply(emptyState(), [{ op: "add", kind: "requirement", text: "잠근다", source: { message: "m9", quote: "잠가" } }]);
	assert.match(r2.errors.join("\n"), /m9은 사용자 메시지가 아닙니다/);
});

test("인용문은 원본 메시지에 그대로 있어야 한다", () => {
	const bad = apply(emptyState(), [{ op: "add", kind: "requirement", text: "x", source: { message: "m1", quote: "10번 이상 실패하면" } }]);
	assert.match(bad.errors.join("\n"), /원문에 없습니다/);
	const ok = apply(emptyState(), [{ op: "add", kind: "requirement", text: "x", source: { message: "m1", quote: "5번 이상  실패하면" } }]);
	assert.deepEqual(ok.errors, []);
	assert.equal(ok.state.items.R1.status, "proposed");
});

test("관찰은 실제 실행 기록을 가리켜야 한다", () => {
	assert.match(apply(emptyState(), [{ op: "add", kind: "observation", text: "통과", run: "r9" }]).errors.join(), /실행 기록/);
	assert.deepEqual(apply(emptyState(), [{ op: "add", kind: "observation", text: "통과", run: "r1" }]).errors, []);
});

test("요구는 사용자의 말 없이 바꿀 수 없다", () => {
	const s = apply(emptyState(), [{ op: "add", kind: "requirement", text: "모두 잠근다", source: { message: "m1", quote: "잠가줘" }, lean: "True" }]).state;
	const byAgent = apply(s, [{ op: "add", kind: "decision", text: "회원만", reason: "증명이 쉬워서", lean: "True", supersedes: ["R1"] }]);
	assert.match(byAgent.errors.join("\n"), /사용자의 말/);
	assert.match(apply(s, [{ op: "retract", id: "R1", reason: "필요 없음" }]).errors.join("\n"), /사용자의 말/);
	const byUser = apply(s, [{ op: "add", kind: "requirement", text: "회원만", source: { message: "m3", quote: "응" }, context: ["m2"], lean: "True", supersedes: ["R1"] }]);
	assert.deepEqual(byUser.errors, []);
	assert.equal(byUser.state.items.R1.status, "superseded");
	assert.equal(byUser.state.items.R1.supersededBy, "R2");
});

test("요구를 그대로 반복한 가정은 거부한다", () => {
	const s = apply(emptyState(), [{ op: "add", kind: "requirement", text: "x", source: { message: "m1", quote: "잠가줘" }, lean: "∀ n, s.f n = true" }]).state;
	const r = apply(s, [{ op: "add", kind: "assumption", text: "x", reason: "편해서", lean: "∀ n,  s.f n = true" }]);
	assert.match(r.errors.join("\n"), /반복한 가정/);
});

test("구현 증명의 전제로는 가정만 쓸 수 있다", () => {
	let s = apply(emptyState(), [
		{ op: "extend_vocab", fields: [{ name: "f", type: "Nat → Bool" }] },
		{ op: "add", kind: "requirement", text: "a", source: { message: "m1", quote: "잠가줘" }, lean: "s.f 5 = true" },
		{ op: "add", kind: "requirement", text: "b", source: { message: "m2", quote: "관리자" }, lean: "s.f 0 = false" },
		{ op: "implement", fields: [{ name: "f", value: "fun n => decide (5 ≤ n)" }] },
	]).state;
	const r = apply(s, [{ op: "prove", kind: "impl", item: "R1", uses: ["R2"], proof: "simp_all" }]);
	assert.match(r.errors.join("\n"), /가정만/);
});

test("한 호출은 전부 반영되거나 전부 거부된다", () => {
	const r = apply(emptyState(), [
		{ op: "add", kind: "requirement", text: "ok", source: { message: "m1", quote: "잠가줘" } },
		{ op: "add", kind: "requirement", text: "bad", source: { message: "m1", quote: "없는 말" } },
	]);
	assert.equal(r.events.length, 0);
});

test("메시지 정리 여부와 cleanliness", () => {
	const s = apply(emptyState(), [
		{ op: "add", kind: "requirement", text: "x", source: { message: "m1", quote: "잠가줘" } },
		{ op: "no_change", message: "m4" },
	]).state;
	assert.deepEqual(unsettled(s, "s1", ["m1", "m2", "m4"]), ["m2"]);
	assert.equal(cleanliness(s).clean, false); // proposed 요구가 있다
});

test("저장한 원장은 새로 읽어도 그대로다", async () => {
	const store = new Store(tempRoot());
	const p = plan(emptyState(), [{ op: "add", kind: "requirement", text: "x", source: { message: "m1", quote: "잠가줘" }, lean: "True" }], env);
	await store.transact(async () => ({ events: p.events, result: null }));
	const again = new Store(store.dir.replace(/\/\.lean-agent\/ledger$/, "")).load();
	assert.equal(again.items.R1.text, "x");
	assert.deepEqual(again.items.R1.source, { by: "user", session: "s1", message: "m1", quote: "잠가줘" });
	assert.equal(again.settled["s1:m1"], true);
});
