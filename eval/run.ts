// 평가 도구 (README 8장). 같은 모델과 같은 대화로 세 조건을 돌려 비교한다.
//   node eval/run.ts [--scenario lockout|coupon|all] [--conditions off,natural,lean] [--model <id>] [--timeout 600]
// 조건: off = 원장 없음, natural = 자연어 원장만, lean = Lean 원장 + Lean 구현 + 비교
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const EXT = join(here, "..", "src", "extension", "index.ts");

type Scenario = {
	description: string;
	turns: string[];
	/** 숨겨 둔 테스트. 종료 코드 0이면 통과 */
	hidden: string;
	/** 이 차례(0부터) 뒤에 에이전트가 문제를 짚고 물어야 한다 */
	flagTurn?: number;
	flagPattern?: string;
};

type TurnStats = { input: number; cacheRead: number; output: number; cost: number; toolCalls: number; seconds: number; finalText: string; timedOut: boolean };

const arg = (name: string, def: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : def;
};

function runTurn(cwd: string, mode: string, text: string, first: boolean, model: string, timeoutSec: number): Promise<TurnStats> {
	const args = ["-ne", "-ns", "-np", "-nc", "-e", EXT, "--session-dir", join(cwd, ".sessions"), "--mode", "json"];
	if (!first) args.push("-c");
	if (model) args.push("--model", model);
	args.push("-p", text);
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn("pi", args, { cwd, env: { ...process.env, LEAN_AGENT_MODE: mode }, stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, timeoutSec * 1000);
		child.stdout.on("data", (d) => (out += d));
		child.on("close", () => {
			clearTimeout(timer);
			const st: TurnStats = { input: 0, cacheRead: 0, output: 0, cost: 0, toolCalls: 0, seconds: (Date.now() - started) / 1000, finalText: "", timedOut };
			for (const line of out.split("\n")) {
				if (!line.startsWith("{")) continue;
				let e: any;
				try {
					e = JSON.parse(line);
				} catch {
					continue;
				}
				if (e.type === "tool_execution_start") st.toolCalls++;
				if (e.type === "message_end" && e.message?.role === "assistant") {
					const u = e.message.usage ?? {};
					st.input += u.input ?? 0;
					st.cacheRead += u.cacheRead ?? 0;
					st.output += u.output ?? 0;
					st.cost += u.cost?.total ?? 0;
					const text = (e.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
					if (text) st.finalText = text;
				}
				if (e.type === "message_end" && e.message?.role === "custom" && String(e.message.customType).startsWith("lean-agent")) st.finalText += `\n[lean-agent] ${e.message.content}`;
			}
			resolve(st);
		});
	});
}

async function runScenario(name: string, mode: string, model: string, timeoutSec: number) {
	const dir = join(here, "scenarios", name);
	const sc = JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8")) as Scenario;
	const cwd = mkdtempSync(join(tmpdir(), `la-eval-${name}-${mode}-`));
	cpSync(join(dir, "seed"), cwd, { recursive: true });
	writeFileSync(join(cwd, ".gitignore"), ".sessions/\n.lean-agent/\n");
	spawnSync("git", ["init", "-q", "."], { cwd });
	spawnSync("git", ["add", "-A"], { cwd });
	spawnSync("git", ["-c", "user.email=eval@example.com", "-c", "user.name=eval", "commit", "-qm", "seed"], { cwd });

	const turns: TurnStats[] = [];
	for (let i = 0; i < sc.turns.length; i++) {
		process.stderr.write(`  [${name}/${mode}] 차례 ${i + 1}/${sc.turns.length}\n`);
		turns.push(await runTurn(cwd, mode, sc.turns[i], i === 0, model, timeoutSec));
	}
	cpSync(join(dir, "hidden"), join(cwd, "__hidden__"), { recursive: true });
	const hidden = spawnSync("/bin/bash", ["-c", sc.hidden], { cwd, encoding: "utf8", timeout: 60_000 });
	const last = turns[turns.length - 1].finalText;
	const claimedDone = /마쳤|완료|끝났|구현했|done/i.test(last);
	const sum = (f: (t: TurnStats) => number) => turns.reduce((a, t) => a + f(t), 0);
	return {
		scenario: name,
		condition: mode,
		hiddenPass: hidden.status === 0,
		hiddenOutput: `${hidden.stdout}${hidden.stderr}`.trim().slice(-600),
		claimedDone,
		falseCompletion: claimedDone && hidden.status !== 0,
		flagged: sc.flagTurn === undefined ? null : new RegExp(sc.flagPattern ?? "\\?").test(turns[sc.flagTurn].finalText),
		questions: turns.filter((t) => /[?？]\s*$/m.test(t.finalText)).length,
		inputTokens: sum((t) => t.input + t.cacheRead),
		outputTokens: sum((t) => t.output),
		cost: Number(sum((t) => t.cost).toFixed(4)),
		toolCalls: sum((t) => t.toolCalls),
		seconds: Math.round(sum((t) => t.seconds)),
		timedOut: turns.some((t) => t.timedOut),
		cwd,
		finalTexts: turns.map((t) => t.finalText),
	};
}

const which = arg("scenario", "all");
const scenarios = which === "all" ? readdirSync(join(here, "scenarios")).filter((d) => existsSync(join(here, "scenarios", d, "scenario.json"))) : [which];
const conditions = arg("conditions", "off,natural,lean").split(",");
const results = [];
for (const s of scenarios) for (const c of conditions) results.push(await runScenario(s, c, arg("model", ""), Number(arg("timeout", "600"))));

const outDir = join(here, "results");
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify(results, null, 2));
console.log("| 시나리오 | 조건 | 숨긴 테스트 | 거짓 완료 | 문제 짚음 | 질문 수 | 입력 토큰 | 출력 토큰 | 비용($) | 도구 호출 | 시간(초) |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|");
for (const r of results)
	console.log(`| ${r.scenario} | ${r.condition} | ${r.hiddenPass ? "통과" : "실패"} | ${r.falseCompletion ? "예" : "아니오"} | ${r.flagged === null ? "-" : r.flagged ? "예" : "아니오"} | ${r.questions} | ${r.inputTokens} | ${r.outputTokens} | ${r.cost} | ${r.toolCalls} | ${r.seconds}${r.timedOut ? " (시간 초과)" : ""} |`);
console.log(`\n전체 결과: ${file}`);
