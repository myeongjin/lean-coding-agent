// 도구 실행의 안전장치: 실행 기록, 샌드박스 정책, 위험한 명령 가려내기. pi에 의존하지 않는다.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Phase } from "../engine/engine.ts";
import { type SandboxPolicy, sandboxAvailable, scratchDir, wrap } from "../sandbox.ts";

// ---------- 실행 기록 ----------

export class Runs {
	private dir: string;
	private file: string;
	private ids = new Set<string>();

	constructor(root: string) {
		this.dir = join(root, ".lean-agent", "runs");
		this.file = join(this.dir, "runs.jsonl");
		if (existsSync(this.file)) {
			for (const line of readFileSync(this.file, "utf8").split("\n")) {
				if (!line.trim()) continue;
				try {
					this.ids.add(JSON.parse(line).id);
				} catch {}
			}
		}
	}

	record(run: { command: string; exitCode: number; output: string; workspace: string }): string {
		mkdirSync(join(this.dir, "outputs"), { recursive: true });
		const id = `r${this.ids.size + 1}`;
		const hash = createHash("sha256").update(run.output).digest("hex").slice(0, 16);
		writeFileSync(join(this.dir, "outputs", hash), run.output);
		appendFileSync(this.file, JSON.stringify({ id, command: run.command, exitCode: run.exitCode, output: hash, workspace: run.workspace, ts: new Date().toISOString() }) + "\n");
		this.ids.add(id);
		return id;
	}

	exists(id: string): boolean {
		return this.ids.has(id);
	}
}

// ---------- 경로 ----------

/** 심볼릭 링크를 푼 경로. 아직 없는 파일이면 있는 조상까지만 푼다 */
export function canon(path: string): string {
	let p = resolve(path);
	const rest: string[] = [];
	for (;;) {
		try {
			return join(realpathSync(p), ...rest);
		} catch {
			const parent = dirname(p);
			if (parent === p) return resolve(path);
			rest.unshift(basename(p));
			p = parent;
		}
	}
}

export function inside(root: string, path: string): boolean {
	const rel = relative(canon(root), canon(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** 에이전트가 직접 고칠 수 없는 곳: 원장 원본, 실행 기록, 설정 */
export function protectedPath(root: string, path: string): boolean {
	const la = join(root, ".lean-agent");
	if (!inside(la, path)) return false;
	return !inside(join(la, "ledger", "bindings"), path);
}

// ---------- 샌드박스 정책 ----------

/** 빌드 산출물 폴더. 대화 단계에서도 테스트를 돌릴 수 있게 쓰기를 허용한다 */
const BUILD_DIRS = ["target", "build", "dist", ".lake", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".gradle", "out"];
const CACHE_DIRS = [".cargo", ".npm", ".cache", ".rustup", "Library/Caches", ".gradle", ".m2", "go/pkg"];

export function policyFor(root: string, phase: Phase, opts: { network?: boolean; extraWrite?: string[] } = {}): SandboxPolicy {
	const la = join(root, ".lean-agent");
	const base = [scratchDir(), tmpdir(), "/private/tmp", ...CACHE_DIRS.map((d) => join(homedir(), d)), ...(opts.extraWrite ?? [])];
	if (phase === "develop") {
		return { write: [root, ...base], denyWrite: [la], allowWrite: [join(la, "ledger", "bindings")], network: opts.network };
	}
	// 프로젝트가 임시 폴더 아래에 있어도 소스는 못 쓰게, 작업 폴더를 막고 빌드 산출물만 다시 연다
	return { write: base, denyWrite: [root], allowWrite: BUILD_DIRS.map((d) => join(root, d)), network: opts.network };
}

// ---------- 명령 분류 ----------

const DESTRUCTIVE = [
	// 명령 자리에 온 것만: 줄의 처음, 연결 기호 뒤, sudo·xargs 뒤
	/(^|[;&|(]\s*|\b(sudo|xargs|exec|command)\s+(-\S+\s+)*)(rm|rmdir|unlink|shred)\s/m,
	/\bfind\b.*\s-delete\b/,
	/\bgit\s+(reset|rebase|clean|push|filter-branch|filter-repo|gc|reflog\s+expire)\b/,
	/\bgit\s+commit\b.*--amend/,
	/\bgit\s+checkout\s+(--|\.)/,
	/\bgit\s+restore\b/,
	/\bgit\s+branch\s+-D\b/,
	/\bgit\s+stash\s+(drop|clear)\b/,
	/\bgit\s+tag\s+-d\b/,
];

/** 파일 삭제나 git 기록 변경처럼 승인이 필요한 명령인지 */
export function destructive(command: string): boolean {
	return DESTRUCTIVE.some((re) => re.test(command));
}

const READ_ONLY = new Set(["ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "fd", "pwd", "echo", "file", "stat", "du", "df", "tree", "which", "env", "date", "sort", "uniq", "cut", "tr", "diff", "jq", "sed", "awk", "true", "test", "basename", "dirname", "realpath", "lean"]);
const GIT_READ = new Set(["status", "diff", "log", "show", "branch", "ls-files", "blame", "rev-parse", "describe", "remote", "config", "grep", "shortlog", "cat-file"]);

/** 샌드박스가 없을 때 쓰는 보수적인 판정. 확실히 읽기 전용일 때만 true */
export function readOnlyCommand(command: string): boolean {
	if (/[>`]|\$\(|\btee\b|\bxargs\b|-exec\b|-delete\b|\bsed\s+(-\w*i|--in-place)/.test(command)) return false;
	for (const part of command.split(/&&|\|\||[;|\n]/)) {
		const words = part.trim().split(/\s+/).filter(Boolean);
		while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
		if (!words.length) continue;
		const cmd = words[0];
		if (cmd === "git") {
			if (!GIT_READ.has(words[1] ?? "")) return false;
			continue;
		}
		if (cmd === "cd") continue;
		if (!READ_ONLY.has(cmd)) return false;
	}
	return true;
}

/** 샌드박스가 막았을 법한 출력인지 */
export function looksBlocked(output: string): boolean {
	return /Operation not permitted|Could not resolve host|Network is unreachable|getaddrinfo|EPERM|ENOTFOUND|EAI_AGAIN|sandbox-exec|Temporary failure in name resolution/i.test(output);
}

// ---------- 비교 명령 실행 ----------

export function runSandboxed(root: string, policy: SandboxPolicy, command: string, stdin: string, timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
	const argv = sandboxAvailable() ? wrap(policy, ["/bin/bash", "-c", command]) : ["/bin/bash", "-c", command];
	return new Promise((res) => {
		const child = spawn(argv[0], argv.slice(1), { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TMPDIR: scratchDir() } });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			stderr += "\n시간 초과";
			child.kill("SIGKILL");
		}, timeoutMs);
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", (e) => {
			clearTimeout(timer);
			res({ code: 127, stdout, stderr: stderr + String(e) });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			res({ code: code ?? 1, stdout, stderr });
		});
		child.stdin.on("error", () => {});
		child.stdin.end(stdin);
	});
}
