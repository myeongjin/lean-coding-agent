// 도구 실행의 안전장치: 모드별 수정 범위, 샌드박스 정책, 위험한 명령 가려내기. pi에 의존하지 않는다.
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { EDITABLE, FILES, type LeanFile, type Mode } from "../project.ts";
import { type SandboxPolicy, scratchDir } from "../sandbox.ts";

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

/** write·edit 도구로 이 경로를 고칠 수 없으면 이유를 돌려준다. verified는 목표가 모두 증명됐는지 */
export function blockedWrite(root: string, mode: Mode, verified: boolean, path: string): string | undefined {
	if (mode === "off") return undefined;
	const la = join(root, ".lean-agent");
	if (inside(la, path)) {
		const rel = relative(canon(la), canon(path));
		const file = FILES.find((f) => rel === `${f}.lean`);
		if (file) {
			if (EDITABLE[mode].includes(file)) return undefined;
			return mode === "spec"
				? `spec 모드에서는 ${file}.lean을 고칠 수 없습니다. ${EDITABLE.spec.map((f) => `${f}.lean`).join(", ")}만 고칠 수 있습니다.`
				: `build 모드에서는 ${file}.lean이 잠겨 있습니다. 규칙이나 목표가 틀렸다면 멈추고, 사용자에게 spec 모드로 돌아가 달라고 하세요.`;
		}
		if (mode === "build" && (rel === "compare.json" || rel.startsWith(`compare${sep}`))) return undefined;
		return ".lean-agent/ 안에서는 정해진 Lean 파일만 고칠 수 있습니다 (build 모드에서는 compare.json과 compare/ 아래도 가능).";
	}
	if (mode === "spec") return "spec 모드에서는 실제 코드를 고치지 않습니다. 사용자가 Shift+Tab으로 build 모드로 바꿔야 합니다.";
	if (!verified) return "실제 코드는 Verification.lean의 목표가 모두 증명된 뒤에만 고칠 수 있습니다. Workspace.lean에서 증명을 먼저 마치세요.";
	return undefined;
}

// ---------- 샌드박스 정책 ----------

/** 빌드 산출물 폴더. 실제 코드를 못 고치는 동안에도 테스트를 돌릴 수 있게 쓰기를 허용한다 */
const BUILD_DIRS = ["target", "build", "dist", ".lake", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".gradle", "out"];
const CACHE_DIRS = [".cargo", ".npm", ".cache", ".rustup", "Library/Caches", ".gradle", ".m2", "go/pkg"];

/** bash의 쓰기 범위. blockedWrite와 같은 규칙을 폴더 단위로 건다 */
export function policyFor(root: string, mode: "spec" | "build", verified: boolean, opts: { network?: boolean } = {}): SandboxPolicy {
	const la = join(root, ".lean-agent");
	const lean = (f: LeanFile) => join(la, `${f}.lean`);
	const config = [join(la, "lakefile.toml"), join(la, "lean-toolchain")];
	const base = [scratchDir(), tmpdir(), "/private/tmp", ...CACHE_DIRS.map((d) => join(homedir(), d))];
	const locked = FILES.filter((f) => !EDITABLE[mode].includes(f)).map(lean);
	if (mode === "build" && verified) return { write: [root, ...base], finalDeny: [...locked, ...config], network: opts.network };
	// 프로젝트가 임시 폴더 아래에 있어도 소스는 못 쓰게, 작업 폴더를 막고 필요한 곳만 다시 연다
	return { write: base, denyWrite: [root], allowWrite: [...BUILD_DIRS.map((d) => join(root, d)), la], finalDeny: [...locked, ...config], network: opts.network };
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
