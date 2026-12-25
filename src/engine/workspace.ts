// 작업 폴더의 지문. 파일이 바뀌면 이전 관찰은 낡은 것이 된다.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const SKIP = new Set([".git", "node_modules", "target", "dist", "build", ".lean-agent", ".lake", "__pycache__", ".venv"]);

function walk(root: string, rel: string, out: string[], depth = 0) {
	if (depth > 12) return;
	let names: string[];
	try {
		names = readdirSync(join(root, rel));
	} catch {
		return;
	}
	for (const name of names) {
		if (SKIP.has(name)) continue;
		const r = rel ? `${rel}/${name}` : name;
		try {
			const st = statSync(join(root, r));
			if (st.isDirectory()) walk(root, r, out, depth + 1);
			else out.push(r);
		} catch {}
	}
}

export function trackedFiles(root: string): string[] {
	let files: string[] = [];
	try {
		const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		files = out.split("\0").filter((f) => f && !f.startsWith(".lean-agent/"));
	} catch {
		walk(root, "", files);
	}
	// 비교 코드는 .lean-agent 안에 있지만 비교 결과에 영향을 주므로 포함한다
	walk(root, ".lean-agent/ledger/bindings", files);
	return files.sort();
}

export function fingerprint(root: string): string {
	const h = createHash("sha256");
	for (const f of trackedFiles(root)) {
		try {
			const st = statSync(join(root, f));
			h.update(`${f}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`);
		} catch {
			h.update(`${f}\0gone\n`);
		}
	}
	return h.digest("hex").slice(0, 16);
}
