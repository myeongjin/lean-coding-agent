// 운영체제 샌드박스. macOS는 sandbox-exec을 쓴다. 다른 OS에서는 지원하지 않는다고 알린다.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

export type SandboxPolicy = {
	/** 쓰기를 허용할 폴더 */
	write: string[];
	/** write 안에서도 쓰기를 막을 폴더 */
	denyWrite?: string[];
	/** denyWrite 안에서 다시 허용할 폴더 */
	allowWrite?: string[];
	/** 무엇보다 나중에 적용해 쓰기를 막을 파일이나 폴더 */
	finalDeny?: string[];
	network?: boolean;
};

export function sandboxAvailable(): boolean {
	return process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
}

const real = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
};
const q = (p: string) => JSON.stringify(real(p));

export function profile(policy: SandboxPolicy): string {
	const lines = ["(version 1)", "(allow default)"];
	if (!policy.network) {
		lines.push("(deny network*)");
		lines.push('(allow network* (remote unix-socket))');
		// 로컬 테스트 서버는 쓸 수 있게 localhost만 연다
		lines.push('(allow network-outbound (remote ip "localhost:*"))');
		lines.push('(allow network-bind (local ip "localhost:*"))');
		lines.push('(allow network-inbound (local ip "localhost:*"))');
	}
	lines.push("(deny file-write*)");
	lines.push('(allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))');
	for (const w of policy.write) lines.push(`(allow file-write* (subpath ${q(w)}))`);
	for (const d of policy.denyWrite ?? []) lines.push(`(deny file-write* (subpath ${q(d)}))`);
	for (const a of policy.allowWrite ?? []) lines.push(`(allow file-write* (subpath ${q(a)}))`);
	for (const d of policy.finalDeny ?? []) lines.push(`(deny file-write* (subpath ${q(d)}))`);
	return lines.join("\n") + "\n";
}

/** 정책을 파일로 쓰고, 그 정책으로 argv를 실행하는 명령을 돌려준다. */
export function wrap(policy: SandboxPolicy, argv: string[]): string[] {
	if (!sandboxAvailable()) return argv;
	const text = profile(policy);
	const dir = join(tmpdir(), "lean-agent-sandbox");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, createHash("sha256").update(text).digest("hex").slice(0, 16) + ".sb");
	if (!existsSync(file)) writeFileSync(file, text);
	return ["/usr/bin/sandbox-exec", "-f", file, ...argv];
}

export function shellQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** 셸 명령 한 줄을 샌드박스 안에서 도는 셸 명령으로 바꾼다. */
export function wrapShell(policy: SandboxPolicy, command: string): string {
	if (!sandboxAvailable()) return command;
	return wrap(policy, ["/bin/bash", "-c", command]).map(shellQuote).join(" ");
}

/** 샌드박스 안에서 쓸 임시 폴더 */
export function scratchDir(): string {
	const dir = join(tmpdir(), "lean-agent-scratch");
	mkdirSync(dir, { recursive: true });
	return dir;
}

export type RunResult = { code: number; stdout: string; stderr: string };

/** argv를 실행한다. policy가 있고 샌드박스를 쓸 수 있으면 그 안에서 돈다. */
export function run(argv: string[], opts: { cwd: string; policy?: SandboxPolicy; stdin?: string; timeoutMs?: number }): Promise<RunResult> {
	const full = opts.policy ? wrap(opts.policy, argv) : argv;
	return new Promise((res) => {
		const child = spawn(full[0], full.slice(1), { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TMPDIR: scratchDir() } });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			stderr += "\n시간 초과";
			child.kill("SIGKILL");
		}, opts.timeoutMs ?? 180_000);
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
		child.stdin.end(opts.stdin ?? "");
	});
}
