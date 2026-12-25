// Lean 프로세스 실행. 블록 여러 개를 한 파일로 묶어 한 번에 검사하고, 메시지를 블록별로 나눈다.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandboxAvailable, wrap } from "../sandbox.ts";
import { ALLOWED_AXIOMS } from "./guard.ts";

export type Block = {
	key: string;
	code: string;
	/** 정리 이름. 있으면 `#print axioms`를 붙이고 공리를 검사한다 */
	theorem?: string;
};

export type BlockResult = {
	ok: boolean;
	errors: string[];
	infos: string[];
	axioms?: string[];
};

export type RunResult = { results: Map<string, BlockResult>; source: string; timedOut: boolean; cached: boolean; ms: number };

type LeanMessage = { severity: string; data: string; pos: { line: number; column: number } };

export type RunnerOptions = { workDir: string; timeoutMs?: number; memoryMb?: number; lean?: string };

export class LeanRunner {
	private opts: Required<RunnerOptions>;
	private cacheDir: string;
	private ver?: string;
	private bin?: string;
	runs = 0;

	constructor(opts: RunnerOptions) {
		this.opts = { workDir: opts.workDir, timeoutMs: opts.timeoutMs ?? 60_000, memoryMb: opts.memoryMb ?? 4096, lean: opts.lean ?? "lean" };
		this.cacheDir = join(opts.workDir, "cache");
		mkdirSync(this.cacheDir, { recursive: true });
	}

	version(): string {
		if (!this.ver) {
			try {
				this.ver = execFileSync(this.opts.lean, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
				// elan의 lean은 실행할 때마다 네트워크와 ~/.elan을 건드린다. 샌드박스 안에서는 실제 실행 파일을 직접 부른다
				const prefix = execFileSync(this.opts.lean, ["--print-prefix"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
				const direct = join(prefix, "bin", "lean");
				if (existsSync(direct)) this.bin = direct;
			} catch {
				throw new Error("lean을 실행할 수 없습니다. Lean 4를 설치하고 PATH에 넣어 주세요.");
			}
		}
		return this.ver;
	}

	static assemble(blocks: Block[]): { source: string; ranges: { key: string; from: number; to: number }[] } {
		const lines: string[] = [];
		const ranges: { key: string; from: number; to: number }[] = [];
		for (const b of blocks) {
			const from = lines.length + 1;
			lines.push(...b.code.replace(/\s+$/, "").split("\n"));
			if (b.theorem) lines.push(`#print axioms ${b.theorem}`);
			ranges.push({ key: b.key, from, to: lines.length });
			lines.push("");
		}
		return { source: lines.join("\n"), ranges };
	}

	async run(blocks: Block[]): Promise<RunResult> {
		const started = Date.now();
		const { source, ranges } = LeanRunner.assemble(blocks);
		const key = createHash("sha256").update(this.version()).update("\0").update(source).digest("hex").slice(0, 32);
		const cacheFile = join(this.cacheDir, key + ".json");
		let messages: LeanMessage[];
		let timedOut = false;
		let cached = false;
		if (existsSync(cacheFile)) {
			({ messages, timedOut } = JSON.parse(readFileSync(cacheFile, "utf8")));
			cached = true;
		} else {
			({ messages, timedOut } = await this.exec(source));
			if (!timedOut) writeFileSync(cacheFile, JSON.stringify({ messages, timedOut }));
		}

		const results = new Map<string, BlockResult>();
		for (const b of blocks) results.set(b.key, { ok: true, errors: [], infos: [] });
		for (const m of messages) {
			const r = ranges.find((x) => m.pos.line >= x.from && m.pos.line <= x.to) ?? ranges[ranges.length - 1];
			if (!r) continue;
			const res = results.get(r.key)!;
			if (m.severity === "error") {
				res.ok = false;
				res.errors.push(m.data.trimEnd());
			} else if (m.severity === "information") {
				const ax = /depends on axioms: \[(.*)\]/s.exec(m.data);
				if (ax) res.axioms = ax[1].split(",").map((s) => s.trim()).filter(Boolean);
				else if (/does not depend on any axioms/.test(m.data)) res.axioms = [];
				else res.infos.push(m.data.replace(/\n$/, ""));
			}
		}
		for (const b of blocks) {
			const res = results.get(b.key)!;
			if (b.theorem) {
				if (!res.axioms) {
					res.ok = false;
					if (!res.errors.length) res.errors.push(timedOut ? "시간 초과: 정해진 시간 안에 검사를 끝내지 못했습니다" : "정리가 만들어지지 않았습니다");
				} else {
					const bad = res.axioms.filter((a) => !ALLOWED_AXIOMS.has(a));
					if (bad.length) {
						res.ok = false;
						if (!res.errors.length) res.errors.push(`허용되지 않은 공리를 썼습니다: ${bad.join(", ")}`);
					}
				}
			} else if (timedOut && res.ok && !res.infos.length) {
				res.ok = false;
				res.errors.push("시간 초과: 정해진 시간 안에 검사를 끝내지 못했습니다");
			}
		}
		return { results, source, timedOut, cached, ms: Date.now() - started };
	}

	private exec(source: string): Promise<{ messages: LeanMessage[]; timedOut: boolean }> {
		this.runs++;
		const dir = mkdtempSync(join(this.opts.workDir, "run-"));
		const file = join(dir, "Check.lean");
		writeFileSync(file, source);
		this.version();
		const argv = [this.bin ?? this.opts.lean, "--json", `-M`, String(this.opts.memoryMb), "Check.lean"];
		const cmd = sandboxAvailable() ? wrap({ write: [dir] }, argv) : argv;
		return new Promise((resolve) => {
			const child = spawn(cmd[0], cmd.slice(1), { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			let err = "";
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill("SIGKILL");
			}, this.opts.timeoutMs);
			child.stdout.on("data", (d) => (out += d));
			child.stderr.on("data", (d) => (err += d));
			let finished = false;
			const finish = (code?: number | null) => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				rmSync(dir, { recursive: true, force: true });
				const messages: LeanMessage[] = [];
				for (const line of out.split("\n")) {
					if (!line.startsWith("{")) continue;
					try {
						messages.push(JSON.parse(line));
					} catch {}
				}
				if (!timedOut && !messages.length && code !== 0 && err.trim()) messages.push({ severity: "error", data: err.trim(), pos: { line: 1, column: 0 } });
				resolve({ messages, timedOut });
			};
			child.on("error", (e) => {
				err += String(e);
				finish(127);
			});
			child.on("close", (code) => finish(code));
		});
	}
}
