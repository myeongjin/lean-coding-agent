// pi 확장. pi에 의존하는 코드는 이 폴더에만 둔다.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { createBashTool, createBashToolDefinition, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { formatApply, formatLogs, PHASE_NAME, quoteLog, report, snapshot, statusLine, why } from "../engine/context.ts";
import { type ApplyResult, Engine, type Mode, type Phase } from "../engine/engine.ts";
import { fingerprint } from "../engine/workspace.ts";
import { implSource, itemSource, vocabSource } from "../lean/render.ts";
import { allProved, isProved, needsUser, openQuestions, proposed, targets, unsettled } from "../ledger/ledger.ts";
import type { Env, Op } from "../ledger/types.ts";
import { sandboxAvailable, scratchDir, wrapShell } from "../sandbox.ts";
import { destructive, inside, looksBlocked, policyFor, protectedPath, readOnlyCommand, Runs, runSandboxed } from "./guardrails.ts";
import { LEDGER_DESCRIPTION, systemRules } from "./prompt.ts";
import { type Msg, trimContext } from "./trim.ts";

type SessionState = { building: boolean; nudges: number; retries: number };
type UserMsg = { label: string; text: string; timestamp: number };

const STATE_ENTRY = "lean-agent-state";
const MSG = "lean-agent"; // 모델에도 보내는 알림과 보고
const VIEW = "lean-agent-view"; // 화면에만 보이는 것
const MAX_NUDGES = 3;
const MAX_RETRIES = 3;
const RECENT = Number(process.env.LEAN_AGENT_RECENT ?? 3);

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
	return "";
}

export default function leanAgent(pi: ExtensionAPI) {
	const modeEnv = (process.env.LEAN_AGENT_MODE ?? "lean").toLowerCase();
	if (modeEnv === "off") return; // 평가의 조건 1: 원장 없음
	const mode: Mode = modeEnv === "natural" ? "natural" : "lean";

	const root = process.cwd();
	let engine: Engine | undefined;
	let runs: Runs | undefined;
	let session: SessionState = { building: false, nudges: 0, retries: 0 };
	/** 응답이 시작될 때의 단계. 게이트는 이것으로 판단한다 */
	let frozen: Phase = "talk";
	let restoreTaken = false;

	const eng = () => (engine ??= new Engine(root, { mode }));
	const runLog = () => (runs ??= new Runs(root));
	const phaseNow = () => eng().phase(session.building);
	const persist = () => pi.appendEntry<SessionState>(STATE_ENTRY, { ...session });

	function userMessages(ctx: ExtensionContext): UserMsg[] {
		const out: UserMsg[] = [];
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type !== "message") continue;
			const m = e.message as Msg;
			if (m.role !== "user") continue;
			out.push({ label: `m${out.length + 1}`, text: textOf(m.content), timestamp: Number(m.timestamp) });
		}
		return out;
	}

	function envFor(ctx: ExtensionContext): Env {
		const msgs = userMessages(ctx);
		return {
			session: ctx.sessionManager.getSessionId(),
			userMessage: (label) => msgs.find((m) => m.label === label)?.text,
			runExists: (id) => runLog().exists(id),
		};
	}

	function pending(ctx: ExtensionContext): string[] {
		return unsettled(eng().state, ctx.sessionManager.getSessionId(), userMessages(ctx).map((m) => m.label));
	}

	function refreshStatus(ctx: ExtensionContext) {
		try {
			const line = statusLine(eng(), phaseNow(), fingerprint(root));
			ctx.ui.setStatus("lean-agent", ctx.ui.theme.fg(eng().state.consistency.status === "conflict" ? "error" : "accent", line));
		} catch {}
	}

	const say = (content: string, trigger: boolean) =>
		pi.sendMessage({ customType: MSG, content, display: true }, trigger ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: false });
	const show = (content: string) => pi.sendMessage({ customType: VIEW, content, display: true }, { triggerTurn: false });

	// ---------- 세션 ----------

	pi.on("session_start", async (_event, ctx) => {
		session = { building: false, nudges: 0, retries: 0 };
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type === "custom" && e.customType === STATE_ENTRY && e.data) session = { ...session, ...(e.data as SessionState) };
		}
		try {
			eng().lean.version();
		} catch (e) {
			if (mode === "lean") ctx.ui.notify(String((e as Error).message), "error");
		}
		eng().reload();
		await eng().markStale(fingerprint(root)); // 그사이 파일이 바뀌었으면 이전 관찰은 낡은 것이다
		frozen = phaseNow();
		if (!sandboxAvailable()) ctx.ui.notify("이 운영체제에서는 샌드박스를 쓸 수 없습니다. 개발 단계 밖에서는 읽기 전용 명령만 허용합니다.", "warning");
		refreshStatus(ctx);
	});

	pi.on("input", async (event) => {
		if (event.source !== "extension") {
			session.nudges = 0;
			session.retries = 0;
		}
		return { action: "continue" as const };
	});

	pi.on("before_agent_start", async (event) => {
		return { systemPrompt: `${event.systemPrompt}\n${systemRules(mode)}` };
	});

	pi.on("turn_start", async (_event, ctx) => {
		eng().reload();
		frozen = phaseNow();
		if (frozen === "develop" && !restoreTaken) {
			restoreTaken = true;
			try {
				// 복구 지점: 작업 폴더를 건드리지 않고 현재 상태를 커밋 객체로 남긴다
				const ref = execFileSync("git", ["stash", "create", "lean-agent restore point"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
				if (ref) {
					execFileSync("git", ["update-ref", `refs/lean-agent/restore/${Date.now()}`, ref], { cwd: root, stdio: "ignore" });
					await eng().record([{ type: "restore_point", ref }]);
				}
			} catch {}
		}
		if (frozen !== "develop") restoreTaken = false;
		refreshStatus(ctx);
	});

	// ---------- 컨텍스트: 대화보다 원장을 본다 ----------

	pi.on("context", async (event, ctx) => {
		const msgs = userMessages(ctx);
		const pend = pending(ctx);
		const snap = snapshot(eng(), { phase: frozen, building: session.building, workspace: fingerprint(root), pending: pend });
		const messages = trimContext(event.messages as unknown as Msg[], {
			snapshot: snap,
			labels: new Map(msgs.map((m) => [m.timestamp, m.label])),
			unsettled: new Set(pend),
			recent: RECENT,
		});
		return { messages: messages as any };
	});

	// ---------- 게이트와 승인 ----------

	pi.on("tool_call", async (event, ctx) => {
		const name = event.toolName;
		if (name === "write" || name === "edit") {
			const path = resolve(root, String((event.input as any).path ?? ""));
			if (protectedPath(root, path)) return { block: true, reason: "원장과 실행 기록은 직접 고칠 수 없습니다. ledger 도구를 쓰세요. (비교 코드는 .lean-agent/ledger/bindings/ 아래에 쓸 수 있습니다)" };
			if (frozen !== "develop") {
				const why =
					mode === "natural"
						? "사용자가 개발을 요청하면 start_build를 먼저 부르세요."
						: frozen === "lean"
							? "모든 요구가 Lean 구현에서 증명돼야 실제 코드를 고칠 수 있습니다. 증명이 통과한 응답의 다음 응답부터 열립니다."
							: "지금은 대화 단계입니다. 사용자가 개발을 요청하면 start_build를 부르고, Lean 구현과 증명을 먼저 마치세요.";
				return { block: true, reason: `Lean 증명이 먼저 필요합니다. ${why}` };
			}
			if (!inside(root, path)) {
				if (!ctx.hasUI) return { block: true, reason: "작업 폴더 밖의 파일은 사용자 승인이 필요한데, 지금은 물어볼 화면이 없습니다." };
				const ok = await ctx.ui.confirm("작업 폴더 밖 수정", `${path}\n\n이 파일을 고쳐도 될까요?`);
				if (!ok) return { block: true, reason: "사용자가 작업 폴더 밖 수정을 거부했습니다." };
			}
		}
		if (name === "bash") {
			const command = String((event.input as any).command ?? "");
			if (frozen === "develop" && destructive(command)) {
				if (!ctx.hasUI) return { block: true, reason: "파일 삭제나 git 기록 변경은 사용자 승인이 필요한데, 지금은 물어볼 화면이 없습니다." };
				const ok = await ctx.ui.confirm("삭제 또는 git 기록 변경", `${command}\n\n이 명령을 실행해도 될까요?`);
				if (!ok) return { block: true, reason: "사용자가 이 명령을 거부했습니다." };
			}
			if (!sandboxAvailable() && frozen !== "develop" && !readOnlyCommand(command))
				return { block: true, reason: "개발 단계 전에는 읽기 전용 명령만 실행할 수 있습니다." };
		}
		return undefined;
	});

	// bash: 샌드박스 안에서 실행한다. 단계에 따라 쓰기 범위가 달라진다
	const baseBash = createBashToolDefinition(root);
	pi.registerTool({
		...baseBash,
		description: `${baseBash.description}\n\n명령은 샌드박스에서 실행된다: 네트워크가 막혀 있고, 개발 단계에서만 작업 폴더에 쓸 수 있다. 막힌 동작이 꼭 필요하면 escalate: true로 다시 부른다(사용자 승인 필요).`,
		parameters: Type.Object({
			command: Type.String({ description: "실행할 bash 명령" }),
			timeout: Type.Optional(Type.Number({ description: "제한 시간(초)" })),
			escalate: Type.Optional(Type.Boolean({ description: "샌드박스가 막은 동작(네트워크, 폴더 밖 쓰기)이 필요할 때. 사용자 승인을 받는다" })),
		}) as any,
		async execute(id: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionContext) {
			let policy = policyFor(root, frozen);
			let sandboxed = sandboxAvailable();
			if (params.escalate) {
				if (!ctx.hasUI) throw new Error("샌드박스 밖 실행은 사용자 승인이 필요한데, 지금은 물어볼 화면이 없습니다.");
				const ok = await ctx.ui.confirm(frozen === "develop" ? "샌드박스 밖에서 실행" : "네트워크 사용", `${params.command}\n\n이 명령에만 권한을 엽니다. 실행할까요?`);
				if (!ok) throw new Error("사용자가 이 명령의 승인을 거부했습니다.");
				if (frozen === "develop") sandboxed = false;
				else policy = policyFor(root, frozen, { network: true }); // 개발 단계 전에는 네트워크만 연다
			}
			const tool = createBashTool(root, {
				spawnHook: ({ command, cwd, env }) => ({ command: sandboxed ? wrapShell(policy, command) : command, cwd, env: { ...env, TMPDIR: scratchDir() } }),
			});
			return tool.execute(id, { command: params.command, timeout: params.timeout }, signal, onUpdate);
		},
	} as any);

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "bash") return undefined;
		const output = textOf(event.content);
		const id = runLog().record({ command: String((event.input as any).command ?? ""), exitCode: event.isError ? 1 : 0, output, workspace: fingerprint(root) });
		const extra = [`[run ${id}]`];
		if (event.isError && !(event.input as any).escalate && looksBlocked(output))
			extra.push("샌드박스가 이 동작을 막았을 수 있습니다. 꼭 필요하면 escalate: true로 다시 요청하세요(사용자 승인 필요).");
		refreshStatus(ctx);
		return { content: [...event.content, { type: "text" as const, text: extra.join("\n") }] };
	});

	// ---------- ledger 도구 ----------

	const SourceT = Type.Object({ message: Type.String({ description: "사용자 메시지 번호. 예: m3" }), quote: Type.String({ description: "그 메시지에서 글자 그대로 인용한 부분" }) });
	const S = (description: string) => Type.Optional(Type.String({ description }));
	const OpT = Type.Object({
		op: StringEnum(["extend_vocab", "add", "formalize", "retract", "resolve", "implement", "prove", "bind", "no_change"] as const),
		kind: S("add: requirement|decision|assumption|observation|question. prove: consistency|conflict|gap|impl"),
		text: S("사람이 읽는 문장"),
		lean: S("s : System에 대한 Prop 본문"),
		source: Type.Optional(SourceT),
		context: Type.Optional(Type.Array(Type.String())),
		reason: S("에이전트가 만든 항목의 근거"),
		run: S("관찰의 실행 번호. 예: r3"),
		supersedes: Type.Optional(Type.Array(Type.String())),
		resolves: Type.Optional(Type.Array(Type.String())),
		id: S("대상 항목 ID"),
		types: S("extend_vocab: Lean 타입 선언"),
		fields: Type.Optional(Type.Array(Type.Object({ name: Type.String(), type: S("extend_vocab: Lean 타입"), doc: S("설명"), value: S("implement: Lean 식") }))),
		helpers: S("implement: 보조 정의"),
		witness: S("prove: System 값"),
		items: Type.Optional(Type.Array(Type.String())),
		claim: S("prove gap: s에 대한 Prop"),
		item: S("prove impl: 대상 항목 ID"),
		uses: Type.Optional(Type.Array(Type.String())),
		proof: S("by 뒤에 올 전술"),
		field: S("bind: System 필드"),
		call: S("bind: Lean 식 템플릿"),
		params: Type.Optional(
			Type.Array(
				Type.Object({
					name: Type.String(),
					type: StringEnum(["nat", "int", "bool", "enum", "string"] as const),
					values: Type.Optional(Type.Array(Type.Object({ lean: Type.String(), real: Type.String() }))),
					min: Type.Optional(Type.Number()),
					max: Type.Optional(Type.Number()),
					boundaries: Type.Optional(Type.Array(Type.Number())),
				}),
			),
		),
		command: S("bind: 비교 명령"),
		compare: S("bind: eq|le|ge"),
		message: S("no_change: 사용자 메시지 번호"),
	});

	type LedgerDetails = { result: ApplyResult; phase: Phase; readback?: string };

	async function readback(ctx: ExtensionContext, added: string[], signal?: AbortSignal): Promise<string | undefined> {
		// 되읽기: 원문을 보지 않은 모델 호출에 명제만 주고 자연어로 풀게 한다 (README 6.2절)
		if (mode !== "lean" || process.env.LEAN_AGENT_READBACK === "0" || !ctx.model) return undefined;
		const items = added.map((id) => eng().state.items[id]).filter((i) => i?.kind === "requirement" && i.lean);
		const complete = (ctx.modelRegistry as any).complete;
		if (!items.length || typeof complete !== "function") return undefined;
		try {
			const prompt = `다음은 어떤 시스템의 모형과 그에 대한 Lean 4 명제다. 각 명제가 뜻하는 바를 한국어 한 문장씩으로 풀어라. 추측을 더하지 말고 명제가 말하는 것만 적어라. 한 줄에 하나씩 "R1: 문장"처럼 항목 번호를 앞에 붙여 답하라.\n\n\`\`\`lean\n${vocabSource(eng().state)}\n\n${items.map((i) => `def ${i.id} (s : System) : Prop :=\n  ${i.lean}`).join("\n\n")}\n\`\`\``;
			const res = await complete.call(ctx.modelRegistry, ctx.model, { systemPrompt: "너는 Lean 4 명제를 쉬운 말로 푸는 검토자다.", messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] }, { signal, cacheRetention: "none" });
			const text = textOf(res?.content).trim();
			return text || undefined;
		} catch {
			return undefined;
		}
	}

	pi.registerTool({
		name: "ledger",
		label: "ledger",
		description: mode === "natural" ? "원장을 바꾼다. op: add(kind, text, source{message, quote} | reason), retract(id, source), resolve(id, source), no_change(message)" : LEDGER_DESCRIPTION,
		promptSnippet: "요구·결정·가정·관찰·질문을 원장에 정리하고 Lean으로 검사한다",
		parameters: Type.Object({ ops: Type.Array(OpT) }),
		executionMode: "sequential",
		async execute(_id, params, signal, onUpdate, ctx) {
			const progress = (msg: string) => onUpdate?.({ content: [{ type: "text", text: msg }], details: undefined as any });
			const result = await eng().apply(params.ops as unknown as Op[], envFor(ctx), progress);
			const phase = phaseNow();
			let text = formatApply(eng(), result, phase, session.building);
			let rb: string | undefined;
			if (result.ok && result.added.length) {
				progress("되읽는 중");
				rb = await readback(ctx, result.added, signal);
				if (rb) text += `\n\n되읽기 (원문을 보지 않은 모델이 명제만 보고 푼 뜻):\n${rb}\n원문과 뜻이 다르면 다시 옮기거나 사용자에게 묻는다.`;
			}
			if (phase === "develop" && frozen !== "develop") text += "\n\n모든 증명이 통과했습니다. 다음 응답부터 쓰기 도구가 열립니다.";
			refreshStatus(ctx);
			return { content: [{ type: "text", text }], details: { result, phase, readback: rb } as LedgerDetails };
		},
		renderCall(args, theme) {
			const ops = ((args as any).ops ?? []) as any[];
			const parts = ops.map((o) => {
				if (o.op === "add") return `add ${o.kind ?? ""} "${String(o.text ?? "").slice(0, 60)}"`;
				if (o.op === "prove") return `prove ${o.kind ?? ""}${o.item ? ` ${o.item}` : ""}${o.items ? ` ${o.items.join(",")}` : ""}`;
				if (o.op === "implement") return `implement ${(o.fields ?? []).map((f: any) => f.name).join(",")}`;
				if (o.op === "extend_vocab") return `extend_vocab ${(o.fields ?? []).map((f: any) => f.name).join(",")}`;
				return `${o.op}${o.id ? ` ${o.id}` : ""}${o.field ? ` ${o.field}` : ""}${o.message ? ` ${o.message}` : ""}`;
			});
			return new Text(theme.fg("toolTitle", theme.bold("lean ")) + theme.fg("muted", parts.join(" · ")), 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", textOf(result.content) || "Lean 검사 중"), 0, 0);
			const d = result.details as LedgerDetails | undefined;
			if (!d?.result) return new Text(textOf(result.content), 0, 0);
			const r = d.result;
			const lines: string[] = [];
			if (!r.ok) {
				lines.push(theme.fg("error", "거부됨"));
				for (const e of r.errors) lines.push(theme.fg("error", `  ${e}`));
			} else {
				const st = eng().state;
				for (const id of r.added) lines.push(theme.fg("success", `+ ${id} `) + (st.items[id]?.text ?? ""));
			}
			for (const l of r.logs) {
				lines.push(l.ok ? theme.fg("success", `✓ ${l.title}`) : theme.fg("error", `✗ ${l.title}`));
				if (l.ok || !l.log.length) continue;
				const max = expanded ? 200 : 6;
				for (const row of quoteLog(l.log, max).split("\n")) lines.push(theme.fg("toolOutput", row));
			}
			if (expanded && d.readback) lines.push(theme.fg("dim", `되읽기: ${d.readback}`));
			if (!lines.length) lines.push(theme.fg("success", "✓ 반영됨"));
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	// ---------- start_build ----------

	function startBuild(): { ok: boolean; text: string } {
		eng().reload();
		const c = eng().clean();
		if (!c.clean) {
			const logs = eng().failures.length ? `\n\n${formatLogs(eng().failures)}` : "";
			return { ok: false, text: `아직 개발을 시작할 수 없습니다.\n${c.reasons.map((r) => `- ${r}`).join("\n")}${logs}` };
		}
		session.building = true;
		session.retries = 0;
		persist();
		const phase = phaseNow();
		const next =
			phase === "develop"
				? "관련된 요구가 모두 증명돼 있습니다. 다음 응답부터 실제 코드를 고칠 수 있습니다."
				: "Lean 구현 단계입니다. implement로 Lean 구현을 내고 요구마다 증명하세요. 모두 통과하면 쓰기 도구가 열립니다.";
		return { ok: true, text: `개발을 시작합니다. 단계: ${PHASE_NAME[phase]}\n${next}` };
	}

	pi.registerTool({
		name: "start_build",
		label: "start_build",
		description: "사용자가 개발을 요청했을 때 부른다. 요구가 모두 정리되고 양립해야 시작된다. 근거가 된 사용자 메시지를 인용해야 한다.",
		promptSnippet: "사용자의 개발 요청을 받아 Lean 구현 단계로 들어간다",
		parameters: Type.Object({ message: Type.String({ description: "개발을 요청한 사용자 메시지 번호. 예: m5" }), quote: Type.String({ description: "그 메시지의 원문 인용" }) }),
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const text = envFor(ctx).userMessage(params.message);
			const norm = (s: string) => s.replace(/\s+/g, " ").trim();
			if (text === undefined || !norm(params.quote) || !norm(text).includes(norm(params.quote)))
				return { content: [{ type: "text", text: `거부됨: "${params.quote}"이 사용자 메시지 ${params.message}의 원문에 없습니다. 개발은 사용자가 요청했을 때만 시작합니다.` }], details: { ok: false } };
			// 개발 요청 자체는 원장에 정리할 내용이 없는 메시지다
			await eng().apply([{ op: "no_change", message: params.message }], envFor(ctx));
			const r = startBuild();
			refreshStatus(ctx);
			return { content: [{ type: "text", text: r.text }], details: { ok: r.ok } };
		},
	});

	// ---------- recall ----------

	pi.registerTool({
		name: "recall",
		label: "recall",
		description: "지난 대화의 원문을 다시 본다. message에 메시지 번호(m3)를 주거나 query에 검색어를 준다.",
		promptSnippet: "컨텍스트에서 빠진 지난 대화의 원문을 찾는다",
		parameters: Type.Object({ message: Type.Optional(Type.String()), query: Type.Optional(Type.String()) }),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const rows: string[] = [];
			let n = 0;
			for (const e of ctx.sessionManager.getBranch()) {
				if (e.type !== "message") continue;
				const m = e.message as Msg;
				if (m.role !== "user" && m.role !== "assistant") continue;
				const label = m.role === "user" ? `m${++n}` : `m${n} 뒤의 답`;
				const text = textOf(m.content).trim();
				if (!text) continue;
				if (params.message && !(m.role === "user" && label === params.message) && !(m.role === "assistant" && label.startsWith(`${params.message} `))) continue;
				if (params.query && !text.toLowerCase().includes(params.query.toLowerCase())) continue;
				rows.push(`[${label}] ${text.slice(0, 3000)}`);
			}
			const text = rows.length ? rows.slice(-12).join("\n\n") : "찾지 못했습니다.";
			return { content: [{ type: "text", text }], details: undefined };
		},
	});

	// ---------- 턴이 끝날 때 ----------

	const exec = async (command: string, stdin: string) => {
		const out = await runSandboxed(root, policyFor(root, "develop"), command, stdin);
		const run = runLog().record({ command, exitCode: out.code, output: out.stdout + out.stderr, workspace: fingerprint(root) });
		return { ...out, run };
	};

	pi.on("agent_end", async (event, ctx) => {
		const last = [...(event.messages as unknown as Msg[])].reverse().find((m) => m.role === "assistant");
		if (last && (last.stopReason === "aborted" || last.stopReason === "error")) return; // 사용자가 멈췄으면 이어 가지 않는다
		eng().reload();
		const done = () => {
			persist();
			refreshStatus(ctx);
		};

		// 1. 정리되지 않은 사용자 메시지
		const pend = pending(ctx);
		if (pend.length && session.nudges < MAX_NUDGES) {
			session.nudges++;
			say(`사용자 메시지 ${pend.join(", ")}가 아직 원장에 정리되지 않았습니다. 요구·결정·철회가 있으면 ledger로 반영하고, 없으면 no_change로 표시하세요.`, true);
			return done();
		}
		if (!session.building || needsUser(eng().state)) return done();

		// 2. 개발 중: 단계에 따라 이어 간다
		const phase = phaseNow();
		const s = eng().state;
		if (phase !== "develop") {
			if (session.nudges < MAX_NUDGES) {
				session.nudges++;
				const todo =
					phase === "talk"
						? [...proposed(s).map((p) => `${p.id}를 Lean 명제로 옮긴다`), ...(s.consistency.status === "unknown" ? ["요구들이 양립하는지 보인다"] : [])]
						: targets(s).filter((t) => !isProved(s, t.id)).map((t) => `${t.id}를 Lean 구현에서 증명한다`);
				say(`개발이 아직 끝나지 않았습니다. 남은 일:\n${todo.map((t) => `- ${t}`).join("\n") || "- Lean 구현을 낸다 (implement)"}\n막혔다면 무엇이 막혔는지 사용자에게 설명하고 물으세요.`, true);
				return done();
			}
			const rep = report(eng(), fingerprint(root));
			session.building = false;
			say(`증명을 끝내지 못해 개발을 멈춥니다.\n\n${rep.text}`, false);
			return done();
		}

		// 3. 개발 단계: Lean 구현과 실제 코드를 비교한다
		if (mode === "natural") {
			session.building = false;
			say(report(eng(), fingerprint(root)).text, false);
			return done();
		}
		ctx.ui.setWorkingMessage("Lean 구현과 실제 코드를 비교하는 중");
		let cmp;
		try {
			cmp = await eng().compare(exec, fingerprint(root));
		} finally {
			ctx.ui.setWorkingMessage();
		}
		const ws = fingerprint(root);
		const rep = report(eng(), ws, cmp);
		if (!rep.done && allProved(eng().state) && session.retries < MAX_RETRIES) {
			session.retries++;
			const hints: string[] = [];
			if (cmp.unbound.length) hints.push(`필드 ${cmp.unbound.join(", ")}가 실제 코드와 연결되지 않았습니다. bind로 연결하세요.`);
			if (cmp.comparisons.some((c) => !c.ok && !c.error)) hints.push("실제 코드의 결과가 Lean 구현과 다릅니다. Lean 구현이 기준이니 실제 코드를 고치세요.");
			if (cmp.comparisons.some((c) => c.error)) hints.push("비교 명령을 실행하지 못했습니다. 비교 코드나 bind를 고치세요.");
			say(`비교 결과 (${session.retries}/${MAX_RETRIES}):\n\n${rep.text}\n\n${hints.join("\n")}`, true);
			return done();
		}
		session.building = false;
		session.retries = 0;
		say(rep.text, false);
		return done();
	});

	// ---------- 화면 ----------

	const renderer = (label: string) => (message: any, _opts: any, theme: any) =>
		new Text(theme.fg("customMessageLabel", theme.bold(`${label} `)) + "\n" + textOf(message.content), 1, 0, (t: string) => theme.bg("customMessageBg", t));
	pi.registerMessageRenderer(MSG, renderer("lean-agent"));
	pi.registerMessageRenderer(VIEW, renderer("lean-agent"));

	// ---------- 명령 ----------

	pi.registerCommand("build", {
		description: "개발 시작: Lean 구현과 증명부터 진행",
		handler: async (_args, ctx) => {
			const r = startBuild();
			refreshStatus(ctx);
			if (!r.ok) return show(r.text);
			say(`사용자가 /build로 개발을 요청했습니다.\n${r.text}`, true);
		},
	});

	pi.registerCommand("ledger", {
		description: "유효한 항목과 상태",
		handler: async (_args, ctx) => {
			eng().reload();
			show(snapshot(eng(), { phase: phaseNow(), building: session.building, workspace: fingerprint(root), budget: 1e9, pending: pending(ctx) }));
		},
	});

	pi.registerCommand("why", {
		description: "항목의 출처, 대체 이력, 근거, 쓴 가정 (예: /why R3)",
		handler: async (args) => {
			eng().reload();
			show(why(eng(), args.trim(), fingerprint(root)));
		},
	});

	pi.registerCommand("lean", {
		description: "항목의 Lean 명제, 구현, 증명 (예: /lean R3)",
		handler: async (args) => {
			const s = eng().reload();
			const it = s.items[args.trim()];
			if (!it) return show(args.trim() ? `${args.trim()}: 그런 항목이 없습니다.` : `\`\`\`lean\n${vocabSource(s)}\n\n${implSource(s)}\n\`\`\``);
			const p = s.implProofs[it.id];
			const proof = p && isProved(s, it.id) ? `theorem impl_${it.id} : ${it.id} impl := by\n  ${p.proof || "-- 자동 전술로 증명됨"}` : "-- Lean 구현에서 아직 증명되지 않음";
			show(`\`\`\`lean\n${vocabSource(s)}\n\n${it.lean ? itemSource(it) : `-- ${it.id}: Lean 명제 없음`}\n\n${implSource(s)}\n\n${proof}\n\`\`\``);
		},
	});

	pi.registerCommand("fix", {
		description: "잘못 옮긴 항목을 자연어로 바로잡기 (예: /fix R3 회원만이 아니라 손님도 포함)",
		handler: async (args, ctx) => {
			const [id, ...rest] = args.trim().split(/\s+/);
			const it = eng().reload().items[id ?? ""];
			if (!it || !rest.length) return show("사용법: /fix R3 <바로잡을 내용>");
			if (!ctx.isIdle()) await ctx.waitForIdle();
			pi.sendUserMessage(`${id}("${it.text}")이 내 뜻과 다르게 옮겨졌어. ${rest.join(" ")}`);
		},
	});

	void openQuestions;
}
