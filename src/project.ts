// .lean-agent/ 아래의 Lake 프로젝트: 네 파일 만들기, 규칙 검사, 빌드, 실행. pi에 의존하지 않는다.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type SandboxPolicy, scratchDir } from "./sandbox.ts";

export const FILES = ["Specification", "Workspace", "Verification", "Application"] as const;
export type LeanFile = (typeof FILES)[number];
export type Mode = "off" | "spec" | "build";

/** 모드마다 고칠 수 있는 Lean 파일 */
export const EDITABLE: Record<Mode, LeanFile[]> = {
	off: [],
	spec: ["Specification", "Verification", "Workspace"],
	build: ["Workspace", "Application"],
};

/** 파일마다 import할 수 있는 파일 */
const IMPORTS: Record<LeanFile, LeanFile[]> = {
	Specification: [],
	Workspace: ["Specification"],
	Verification: ["Specification", "Workspace"],
	Application: ["Specification", "Verification"],
};

/** 모드마다 빌드하는 파일. spec에서는 Application을 보지 않는다 */
const TARGETS: Record<"spec" | "build", LeanFile[]> = {
	spec: ["Specification", "Workspace", "Verification"],
	build: ["Specification", "Workspace", "Verification", "Application"],
};

const STANDARD_AXIOMS = ["propext", "Quot.sound", "Classical.choice"];

const INITIAL: Record<LeanFile, string> = {
	Specification: "-- 사용자가 알려 준 프로젝트의 기본 사항: structure, axiom, def\n",
	Workspace: "import Specification\n\nnamespace Workspace\n\nend Workspace\n",
	Verification: "import Specification\nimport Workspace\n\n-- 사용자가 알려 준 목표와 제약 조건: theorem 이름 : 문장 := by exact Workspace.이름\n",
	Application: "import Specification\nimport Verification\n\nnamespace Application\n\nend Application\n",
};

const LAKEFILE = `name = "lean-agent"
defaultTargets = [${FILES.map((f) => `"${f}"`).join(", ")}]
${FILES.map((f) => `\n[[lean_lib]]\nname = "${f}"\n`).join("")}`;

export type Check = { title: string; ok: boolean; log: string[] };
export type VerifyResult = { ok: boolean; checks: Check[]; goals: string[] };
export type EvalResult = { ok: boolean; out: string; error?: string };

export function stripComments(source: string): string {
	return source.replace(/\/-[\s\S]*?-\//g, "").replace(/--.*$/gm, "");
}

function importsOf(stripped: string): string[] {
	return [...stripped.matchAll(/^\s*import\s+(.+)$/gm)].flatMap((m) => m[1].trim().split(/\s+/));
}

export type Goal = { name: string; error?: string };

/** Verification.lean의 theorem들. 꼴이 맞지 않으면 error가 붙는다 */
export function parseGoals(source: string): { goals: Goal[]; errors: string[] } {
	const body = stripComments(source).replace(/^\s*import\s+.+$/gm, "");
	const start = body.search(/^theorem\s/m);
	const head = start < 0 ? body : body.slice(0, start);
	const chunks = start < 0 ? [] : body.slice(start).split(/^(?=theorem\s)/m);
	const errors: string[] = [];
	if (head.trim()) errors.push(`theorem이 아닌 내용이 있습니다: ${head.trim().split("\n")[0]}`);
	const goals: Goal[] = [];
	for (const chunk of chunks) {
		const name = /^theorem\s+([^\s:({[]+)/.exec(chunk)?.[1] ?? "?";
		const m = /^theorem\s+[^\s:({[]+([\s\S]*?):=\s*by\s+exact\s+Workspace\.(\S+)\s*$/.exec(chunk.trim());
		let error: string | undefined;
		if (!m) error = `${name}: \`theorem ${name} : 문장 := by exact Workspace.${name}\` 꼴이어야 합니다.`;
		else if (m[2] !== name) error = `${name}: 증명은 같은 이름의 Workspace.${name}이어야 합니다 (지금은 Workspace.${m[2]}).`;
		else if (/\b(Workspace|Application)\./.test(m[1])) error = `${name}: 문장에는 Specification.lean의 이름만 쓸 수 있습니다.`;
		if (error) errors.push(error);
		goals.push({ name, error });
	}
	return { goals, errors };
}

/** lake build 출력에서 파일별 오류를 모은다 */
export function parseBuild(output: string): Map<string, string[]> {
	const byFile = new Map<string, string[]>();
	let current: string[] | undefined;
	for (const line of output.split("\n")) {
		const m = /^(error|warning): (\w+)\.lean:\d+:\d+: /.exec(line);
		if (m) {
			// 경고는 sorry만 실패로 본다
			if (m[1] === "warning" && !line.includes("sorry")) {
				current = undefined;
				continue;
			}
			current = byFile.get(m[2]) ?? [];
			byFile.set(m[2], current);
			current.push(line);
		} else if (/^(trace:|info:|[✖ℹ✔⚠]|Some required targets|- |error: build failed|build completed)/.test(line)) current = undefined;
		else if (current && line.trim()) current.push(line);
	}
	return byFile;
}

export class Project {
	readonly root: string;
	readonly dir: string;

	constructor(root: string) {
		this.root = root;
		this.dir = join(root, ".lean-agent");
	}

	path(file: LeanFile): string {
		return join(this.dir, `${file}.lean`);
	}

	exists(): boolean {
		return existsSync(join(this.dir, "lakefile.toml"));
	}

	read(file: LeanFile): string {
		try {
			return readFileSync(this.path(file), "utf8");
		} catch {
			return "";
		}
	}

	/** Lake 프로젝트와 네 파일을 만든다. 이미 있는 파일은 건드리지 않는다 */
	init(): void {
		const put = (name: string, text: string) => {
			const p = join(this.dir, name);
			if (!existsSync(p)) writeFileSync(p, text);
		};
		let version: string;
		try {
			const out = execFileSync("lean", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
			version = /version (\d+\.\d+\.\d+[^\s,]*)/.exec(out)?.[1] ?? "";
			execFileSync("lake", ["--version"], { stdio: "ignore" });
		} catch {
			throw new Error("Lean 4와 Lake를 찾지 못했습니다. `lean`과 `lake`가 PATH에 있어야 합니다.");
		}
		mkdirSync(this.dir, { recursive: true });
		put("lakefile.toml", LAKEFILE);
		if (version) put("lean-toolchain", `leanprover/lean4:v${version}\n`);
		put(".gitignore", ".lake/\n");
		for (const f of FILES) put(`${f}.lean`, INITIAL[f]);
	}

	fingerprint(files: readonly LeanFile[] = FILES): string {
		const h = createHash("sha256");
		for (const f of files) h.update(`${f}\0${this.read(f)}\0`);
		return h.digest("hex").slice(0, 16);
	}

	/** Lean이 도는 동안 쓸 수 있는 곳: 빌드 산출물과 임시 폴더뿐 */
	private policy(): SandboxPolicy {
		return { write: [join(this.dir, ".lake"), join(this.dir, "lake-manifest.json"), scratchDir(), tmpdir(), "/private/tmp"] };
	}

	private lake(args: string[], timeoutMs?: number) {
		mkdirSync(join(this.dir, ".lake"), { recursive: true });
		return run(["lake", ...args], { cwd: this.dir, policy: this.policy(), timeoutMs });
	}

	/** 파일 내용만 보고 확인하는 규칙 (README 4.2절) */
	rules(): Check[] {
		const log: string[] = [];
		for (const f of FILES) {
			const text = stripComments(this.read(f));
			const bad = importsOf(text).filter((i) => (f === "Specification" ? (FILES as readonly string[]).includes(i) : !(IMPORTS[f] as string[]).includes(i)));
			if (bad.length) log.push(`${f}.lean: ${bad.join(", ")}을 import할 수 없습니다.${f === "Specification" ? "" : ` (${IMPORTS[f].join(", ")}만 가능)`}`);
			if (f === "Workspace" || f === "Application") {
				const word = /\b(axiom|sorry)\b/.exec(text)?.[1];
				if (word) log.push(`${f}.lean: \`${word}\`는 쓸 수 없습니다.`);
			}
		}
		log.push(...parseGoals(this.read("Verification")).errors.map((e) => `Verification.lean: ${e}`));
		return log.length ? [{ title: "파일 규칙", ok: false, log }] : [];
	}

	/**
	 * 규칙 검사, 빌드, 공리 검사를 한다.
	 * locked는 build 모드에 들어올 때의 Specification·Verification 지문이다.
	 */
	async verify(kind: "spec" | "build", locked?: string): Promise<VerifyResult> {
		const goals = parseGoals(this.read("Verification")).goals.map((g) => g.name);
		const checks: Check[] = this.rules();
		if (locked && this.fingerprint(["Specification", "Verification"]) !== locked)
			checks.push({ title: "잠긴 파일", ok: false, log: ["build 모드에서 Specification.lean이나 Verification.lean이 바뀌었습니다. 되돌리세요. 규칙이나 목표를 바꾸려면 사용자가 spec 모드로 돌아가야 합니다."] });

		const targets = TARGETS[kind];
		const build = await this.lake(["build", ...targets]);
		const output = build.stdout + build.stderr;
		const errors = parseBuild(output);
		// 실패한 파일과, 그 파일을 import해서 검사하지 못한 파일
		const bad = new Set<LeanFile>(targets.filter((f) => errors.has(f) || new RegExp(`^- ${f}$`, "m").test(output)));
		for (const f of targets) {
			const log = errors.get(f) ?? [];
			if (bad.has(f)) checks.push({ title: `${f}.lean`, ok: false, log: log.length ? log : ["빌드에 실패했습니다."] });
			else if (IMPORTS[f].some((i) => bad.has(i))) {
				bad.add(f);
				checks.push({ title: `${f}.lean`, ok: false, log: ["앞 파일이 실패해 검사하지 못했습니다."] });
			} else checks.push({ title: `${f}.lean`, ok: true, log: [] });
		}
		if (build.code !== 0 && !bad.size) checks.push({ title: "lake build", ok: false, log: output.trim().split("\n").slice(-30) });

		if (build.code === 0 && goals.length) {
			const allowed = new Set([...STANDARD_AXIOMS, ...[...stripComments(this.read("Specification")).matchAll(/^\s*axiom\s+(\S+)/gm)].map((m) => m[1])]);
			const res = await this.eval(goals.map((g) => `#print axioms ${g}`), ["Verification"]);
			const log: string[] = [];
			res.forEach((r, i) => {
				if (!r.ok) return log.push(`${goals[i]}: ${r.error}`);
				const used = /depends on axioms: \[(.*)\]/s.exec(r.out)?.[1].split(",").map((a) => a.trim()) ?? [];
				const bad = used.filter((a) => a && !allowed.has(a) && !allowed.has(a.split(".").pop()!));
				if (bad.length) log.push(`${goals[i]}: 허용되지 않은 공리를 씁니다 (${bad.join(", ")}).`);
			});
			if (log.length) checks.push({ title: "공리 검사", ok: false, log });
		}
		return { ok: checks.every((c) => c.ok), checks, goals };
	}

	/** 명령(#eval, #print) 한 줄씩을 실행하고 줄마다 출력을 돌려준다. 먼저 빌드돼 있어야 한다 */
	async eval(commands: string[], imports: LeanFile[]): Promise<EvalResult[]> {
		const dir = join(this.dir, ".lake", "lean-agent");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `Eval${createHash("sha256").update(commands.join("\n")).digest("hex").slice(0, 8)}.lean`);
		const head = imports.map((i) => `import ${i}`);
		writeFileSync(file, [...head, ...commands.map((c) => c.replace(/\n/g, " "))].join("\n") + "\n");
		const res = await this.lake(["env", "lean", "--json", file]);
		const out: EvalResult[] = commands.map(() => ({ ok: true, out: "" }));
		let general = "";
		for (const line of (res.stdout + res.stderr).split("\n")) {
			if (!line.trim()) continue;
			let msg: any;
			try {
				msg = JSON.parse(line);
			} catch {
				general += line + "\n";
				continue;
			}
			const idx = (msg?.pos?.line ?? 0) - 1 - head.length;
			const r = out[idx];
			if (!r) {
				if (msg?.severity === "error") general += String(msg.data) + "\n";
				continue;
			}
			if (msg.severity === "error") {
				r.ok = false;
				r.error = String(msg.data);
			} else if (msg.severity === "information") r.out += (r.out ? "\n" : "") + String(msg.data);
		}
		if (general.trim()) for (const r of out) if (r.ok && !r.out) Object.assign(r, { ok: false, error: general.trim().split("\n")[0] });
		for (const r of out) if (r.ok && !r.out) Object.assign(r, { ok: false, error: "출력이 없습니다" });
		return out;
	}
}

export function quoteLog(log: string[], max = 40): string {
	const shown = log.slice(0, max).map((l) => `> ${l}`);
	if (log.length > max) shown.push(`> ... (${log.length - max}줄 더)`);
	return shown.join("\n");
}

export function formatVerify(r: VerifyResult): string {
	const head = r.ok ? `검증 통과: 목표 ${r.goals.length}개가 모두 증명됐습니다.` : "검증 실패";
	const rows = r.checks.filter((c) => !c.ok).map((c) => `✗ ${c.title}${c.log.length ? "\n" + quoteLog(c.log) : ""}`);
	return [head, ...rows].join("\n\n");
}
