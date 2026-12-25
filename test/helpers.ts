import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../src/ledger/types.ts";

export function tempRoot(): string {
	return mkdtempSync(join(tmpdir(), "lean-agent-test-"));
}

export function envOf(messages: Record<string, string>, runs: string[] = []): Env {
	return {
		session: "s1",
		userMessage: (label) => messages[label],
		runExists: (run) => runs.includes(run),
	};
}

export const MESSAGES = {
	m1: "로그인 5번 이상 실패하면 계정 잠가줘.",
	m2: "아, 관리자는 절대 잠그지 마.",
	m3: "응.",
	m4: "당연하지.",
	m5: "좋아, 개발해줘.",
};
