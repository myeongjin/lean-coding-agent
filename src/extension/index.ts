// pi 확장. pi에 의존하는 코드는 이 폴더에만 둔다.
import { resolve } from "node:path";
import { createBashTool, createBashToolDefinition, CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { compareOne, type Comparison, formatComparison, loadBindings } from "../compare.ts";
import { formatVerify, type Mode, Project, type VerifyResult } from "../project.ts";
import { run, sandboxAvailable, scratchDir, wrapShell } from "../sandbox.ts";
import { blockedWrite, destructive, inside, looksBlocked, policyFor, readOnlyCommand } from "./guardrails.ts";
import { SPEC_FAILED, systemRules } from "./prompt.ts";

const MSG = "lean-agent"; // 모델에도 보내는 알림과 보고
const VIEW = "lean-agent-view"; // 화면에만 보이는 것
const MAX_RETRIES = 5;
const ORDER: Mode[] = ["off", "spec", "build"];
/** 상태 줄의 모드 색. 테마를 따르고, 검증 결과에 쓰는 빨강과 겹치지 않는 색을 고른다 */
const MODE_COLOR = { off: "dim", spec: "mdLink", build: "mdHeading" } as const;
const MODE_HINT: Record<Mode, string> = {
	off: "Lean 관련 처리를 하지 않습니다",
	spec: "Specification, Verification, Workspace를 고칩니다. 실제 코드는 고치지 않습니다",
	build: "Workspace, Application, 실제 코드를 고칩니다. Specification과 Verification은 잠깁니다",
};

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
	return "";
}

/** Shift+Tab을 pi보다 먼저 받아 모드를 바꾼다. pi는 이 키를 확장의 단축키로 등록하지 못하게 막는다 */
class ModeEditor extends CustomEditor {
	onCycle?: () => void;
	handleInput(data: string): void {
		if (matchesKey(data, "shift+tab")) {
			this.onCycle?.();
			return;
		}
		super.handleInput(data);
	}
}

export default function leanAgent(pi: ExtensionAPI) {
	const root = process.cwd();
	const project = new Project(root);
	// 시작은 항상 off다. 환경변수는 Shift+Tab을 누를 수 없는 비대화형 실행(시험, 평가)을 위한 것이다
	const startMode = (): Mode => (ORDER.includes(process.env.LEAN_AGENT_MODE as Mode) ? (process.env.LEAN_AGENT_MODE as Mode) : "off");
	let mode: Mode = "off";
	/** build 모드에 들어올 때의 Specification·Verification 지문 */
	let locked: string | undefined;
	/** spec 모드에서 마지막으로 검증한 Specification·Verification 지문 */
	let specSeen = "";
	/** 이번 사용자 입력에서 검증 실패를 이미 모델에 돌려줬는지. 한 번만 돌려준다 */
	let specReturned = false;
	let retries = 0;
	let compareNudged = false;
	/** 이번 응답에서 파일을 고치거나 명령을 실행했는지 */
	let touched = false;
	let reported = "";
	let status = "";
	const cache = new Map<string, VerifyResult>();

	async function verify(kind: "spec" | "build"): Promise<VerifyResult> {
		const key = `${kind}:${locked ?? ""}:${project.fingerprint()}`;
		let r = cache.get(key);
		if (!r) {
			r = await project.verify(kind, kind === "build" ? locked : undefined);
			cache.clear();
			cache.set(key, r);
		}
		status = `목표 ${r.goals.length} · ${r.ok ? "검증 통과" : `검증 실패 (${r.checks.filter((c) => !c.ok).map((c) => c.title).join(", ")})`}`;
		return r;
	}

	/** 목표가 모두 증명됐는지. 실제 코드를 고쳐도 되는 조건이다 */
	const goalsProved = async () => project.exists() && (await verify("spec")).ok;

	function refreshStatus(ctx: ExtensionContext) {
		try {
			const { theme } = ctx.ui;
			const label = theme.fg(MODE_COLOR[mode], mode === "off" ? "[off]" : theme.bold(`[${mode}]`));
			const detail = mode !== "off" && status ? ` ${theme.fg(status.includes("실패") ? "error" : "muted", status)}` : "";
			ctx.ui.setStatus("lean-agent", label + detail);
		} catch {}
	}

	function setMode(next: Mode, ctx: ExtensionContext) {
		mode = next;
		retries = 0;
		compareNudged = false;
		reported = "";
		status = "";
		locked = undefined;
		if (mode !== "off") {
			try {
				project.init();
			} catch (e) {
				ctx.ui.notify(String((e as Error).message), "error");
			}
			if (!sandboxAvailable()) ctx.ui.notify("이 운영체제에서는 샌드박스를 쓸 수 없습니다. spec 모드에서는 읽기 전용 명령만 허용합니다.", "warning");
		}
		specReturned = false;
		specSeen = project.fingerprint(["Specification", "Verification"]);
		if (mode === "build") locked = project.fingerprint(["Specification", "Verification"]);
		refreshStatus(ctx);
	}

	const say = (content: string, trigger: boolean) =>
		pi.sendMessage({ customType: MSG, content, display: true }, trigger ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: false });
	const show = (content: string) => pi.sendMessage({ customType: VIEW, content, display: true }, { triggerTurn: false });

	// ---------- 세션과 모드 ----------

	pi.on("session_start", async (_event, ctx) => {
		setMode(startMode(), ctx);
		if (!ctx.hasUI) return;
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = new ModeEditor(tui, theme, keybindings);
			editor.onCycle = () => {
				setMode(ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length], ctx);
				ctx.ui.notify(`${mode} 모드: ${MODE_HINT[mode]}`, "info");
			};
			return editor;
		});
	});

	pi.on("input", async (event) => {
		if (event.source !== "extension") {
			retries = 0;
			compareNudged = false;
			specReturned = false;
		}
		return { action: "continue" as const };
	});

	pi.on("before_agent_start", async (event) => {
		if (mode === "off") return undefined;
		return { systemPrompt: `${event.systemPrompt}\n${systemRules(mode, project)}` };
	});

	// 화면에만 보이는 메시지는 모델에 보내지 않는다
	pi.on("context", async (event) => {
		const messages = (event.messages as any[]).filter((m) => !(m.role === "custom" && m.customType === VIEW));
		return { messages: messages as any };
	});

	// ---------- 수정 범위 ----------

	pi.on("tool_call", async (event, ctx) => {
		if (mode === "off") return undefined;
		const name = event.toolName;
		if (name === "write" || name === "edit") {
			touched = true;
			const path = resolve(root, String((event.input as any).path ?? ""));
			const outside = !inside(root, path);
			const real = !inside(project.dir, path);
			const reason = blockedWrite(root, mode, mode === "build" && real ? await goalsProved() : false, path);
			if (reason) return { block: true, reason };
			if (outside) {
				if (!ctx.hasUI) return { block: true, reason: "작업 폴더 밖의 파일은 사용자 승인이 필요한데, 지금은 물어볼 화면이 없습니다." };
				const ok = await ctx.ui.confirm("작업 폴더 밖 수정", `${path}\n\n이 파일을 고쳐도 될까요?`);
				if (!ok) return { block: true, reason: "사용자가 작업 폴더 밖 수정을 거부했습니다." };
			}
		}
		if (name === "bash") {
			touched = true;
			const command = String((event.input as any).command ?? "");
			if (mode === "build" && destructive(command)) {
				if (!ctx.hasUI) return { block: true, reason: "파일 삭제나 git 기록 변경은 사용자 승인이 필요한데, 지금은 물어볼 화면이 없습니다." };
				const ok = await ctx.ui.confirm("삭제 또는 git 기록 변경", `${command}\n\n이 명령을 실행해도 될까요?`);
				if (!ok) return { block: true, reason: "사용자가 이 명령을 거부했습니다." };
			}
			if (!sandboxAvailable() && mode === "spec" && !readOnlyCommand(command)) return { block: true, reason: "spec 모드에서는 읽기 전용 명령만 실행할 수 있습니다." };
		}
		return undefined;
	});

	// bash: spec과 build 모드에서는 샌드박스 안에서 실행한다. 모드에 따라 쓰기 범위가 달라진다
	const baseBash = createBashToolDefinition(root);
	pi.registerTool({
		...baseBash,
		description: `${baseBash.description}\n\nspec·build 모드에서는 명령이 샌드박스에서 실행된다: 네트워크가 막혀 있고, 모드가 허용하는 곳에만 쓸 수 있다. 막힌 동작이 꼭 필요하면 escalate: true로 다시 부른다(사용자 승인 필요).`,
		parameters: Type.Object({
			command: Type.String({ description: "실행할 bash 명령" }),
			timeout: Type.Optional(Type.Number({ description: "제한 시간(초)" })),
			escalate: Type.Optional(Type.Boolean({ description: "샌드박스가 막은 동작(네트워크, 폴더 밖 쓰기)이 필요할 때. 사용자 승인을 받는다" })),
		}) as any,
		async execute(id: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionContext) {
			let wrapCommand = (command: string) => command;
			if (mode !== "off" && sandboxAvailable()) {
				let policy = policyFor(root, mode, mode === "build" && (await goalsProved()));
				let sandboxed = true;
				if (params.escalate) {
					if (!ctx.hasUI) throw new Error("샌드박스 밖 실행은 사용자 승인이 필요한데, 지금은 물어볼 화면이 없습니다.");
					const ok = await ctx.ui.confirm(mode === "build" ? "샌드박스 밖에서 실행" : "네트워크 사용", `${params.command}\n\n이 명령에만 권한을 엽니다. 실행할까요?`);
					if (!ok) throw new Error("사용자가 이 명령의 승인을 거부했습니다.");
					if (mode === "build") sandboxed = false;
					else policy = policyFor(root, mode, false, { network: true }); // spec 모드에서는 네트워크만 연다
				}
				if (sandboxed) wrapCommand = (command) => wrapShell(policy, command);
			}
			const tool = createBashTool(root, {
				spawnHook: ({ command, cwd, env }) => ({ command: wrapCommand(command), cwd, env: mode === "off" ? env : { ...env, TMPDIR: scratchDir() } }),
			});
			return tool.execute(id, { command: params.command, timeout: params.timeout }, signal, onUpdate);
		},
	} as any);

	pi.on("tool_result", async (event) => {
		if (mode === "off" || event.toolName !== "bash") return undefined;
		if (!event.isError || (event.input as any).escalate || !looksBlocked(textOf(event.content))) return undefined;
		return { content: [...event.content, { type: "text" as const, text: "샌드박스가 이 동작을 막았을 수 있습니다. 꼭 필요하면 escalate: true로 다시 요청하세요(사용자 승인 필요)." }] };
	});

	// ---------- 검증 ----------

	pi.registerTool({
		name: "lean_verify",
		label: "lean_verify",
		description: "Lean 파일을 검증한다: 파일 규칙, lake build, 공리 검사. spec 모드에서는 Specification·Workspace·Verification을, build 모드에서는 Application까지 본다.",
		promptSnippet: "Lean 파일을 빌드해 목표가 증명됐는지 확인한다",
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute(_id, _params, _signal, onUpdate, ctx) {
			if (mode === "off") return { content: [{ type: "text", text: "off 모드에서는 검증하지 않습니다." }], details: undefined };
			onUpdate?.({ content: [{ type: "text", text: "Lean 검증 중" }], details: undefined as any });
			const r = await verify(mode);
			refreshStatus(ctx);
			return { content: [{ type: "text", text: formatVerify(r) }], details: undefined };
		},
	});

	const exec = (command: string, stdin: string) => run(["/bin/bash", "-c", command], { cwd: root, policy: sandboxAvailable() ? policyFor(root, "build", true) : undefined, stdin, timeoutMs: 120_000 });

	pi.on("agent_end", async (event, ctx) => {
		if (mode === "off" || !project.exists()) return;
		const last = [...(event.messages as any[])].reverse().find((m) => m.role === "assistant");
		if (last && (last.stopReason === "aborted" || last.stopReason === "error")) return; // 사용자가 멈췄으면 이어 가지 않는다
		const wasTouched = touched;
		touched = false;

		if (mode === "spec") {
			// Specification이나 Verification이 바뀐 뒤 실패하면 한 번만 모델에 돌려줘 증명을 고치거나 요약하게 한다. 그 밖에는 알리기만 한다
			const specFp = project.fingerprint(["Specification", "Verification"]);
			const changed = specFp !== specSeen;
			specSeen = specFp;
			const fp = project.fingerprint();
			const r = await verify("spec");
			refreshStatus(ctx);
			if (!r.ok && changed && !specReturned) {
				specReturned = true;
				say(`${formatVerify(r)}\n\n${SPEC_FAILED}`, true);
			} else if (!r.ok && reported !== fp) say(formatVerify(r), false);
			reported = fp;
			return;
		}

		// build: 검증과 비교가 통과할 때까지 최대 5번 이어 간다
		ctx.ui.setWorkingMessage("Lean 검증 중");
		let r: VerifyResult;
		const comparisons: Comparison[] = [];
		let bindingError: string | undefined;
		let unbound = false;
		try {
			r = await verify("build");
			if (r.ok) {
				const loaded = loadBindings(project);
				bindingError = loaded.error;
				unbound = !loaded.error && loaded.bindings.length === 0;
				for (const b of loaded.bindings) {
					ctx.ui.setWorkingMessage(`${b.name}: Application.lean과 실제 코드를 비교하는 중`);
					comparisons.push(await compareOne(project, b, exec));
				}
			}
		} finally {
			ctx.ui.setWorkingMessage();
		}
		refreshStatus(ctx);
		const key = `${project.fingerprint()}:${JSON.stringify(comparisons)}:${bindingError ?? ""}`;
		if (!wasTouched && reported === key) return; // 바뀐 것이 없으면 같은 보고를 되풀이하지 않는다
		reported = key;

		const body = [formatVerify(r), ...(bindingError ? [`✗ ${bindingError}`] : []), ...comparisons.map(formatComparison)].join("\n\n");
		const failed = !r.ok || !!bindingError || comparisons.some((c) => !c.ok);
		if (failed) {
			if (retries < MAX_RETRIES) {
				retries++;
				const hint = !r.ok
					? "Workspace.lean이나 Application.lean을 고치세요. 규칙이나 목표가 틀렸다면 멈추고 사용자에게 spec 모드로 돌아가 달라고 하세요."
					: "실제 코드나 비교 코드를 고치세요. 기준은 Application.lean입니다.";
				say(`검증 결과 (${retries}/${MAX_RETRIES}):\n\n${body}\n\n${hint}`, true);
			} else say(`${MAX_RETRIES}번 다시 시도했지만 검증을 통과하지 못해 멈춥니다.\n\n${body}`, false);
			return;
		}
		if (unbound && !compareNudged) {
			compareNudged = true;
			say(`${body}\n\n실제 코드와 비교할 연결이 없습니다. 실제 코드를 썼다면 .lean-agent/compare.json에 연결을 적으세요. 비교할 실제 코드가 없다면 그 이유를 사용자에게 알리고 마치세요.`, true);
			return;
		}
		retries = 0;
		say(`${body}${unbound ? "\n\n실제 코드와는 비교하지 않았습니다." : ""}\n\nLean 파일에 넣지 않은 입출력 코드(저장소, 네트워크, 화면)는 이 검사 범위 밖입니다.`, false);
	});

	// ---------- 화면 ----------

	const renderer = (message: any, _opts: any, theme: any) =>
		new Text(theme.fg("customMessageLabel", theme.bold("lean-agent ")) + "\n" + textOf(message.content), 1, 0, (t: string) => theme.bg("customMessageBg", t));
	pi.registerMessageRenderer(MSG, renderer);
	pi.registerMessageRenderer(VIEW, renderer);

	pi.registerCommand("verify", {
		description: "Lean 파일을 검증하고 결과를 보여 준다",
		handler: async (_args, ctx) => {
			if (mode === "off") return show("off 모드에서는 검증하지 않습니다. Shift+Tab으로 spec이나 build 모드로 바꾸세요.");
			const r = await verify(mode);
			refreshStatus(ctx);
			show(formatVerify(r));
		},
	});
}
