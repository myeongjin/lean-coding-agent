// 모델에 주는 지침. off 모드에서는 아무것도 붙이지 않는다.
import { FILES, type Mode, type Project } from "../project.ts";

const COMMON = `
# Lean Agent 규칙

이 프로젝트의 요구는 \`.lean-agent/\` 아래의 Lean 4 파일 네 개에 정리한다. 기록은 이 파일들이 전부다.

| 파일 | 담는 것 | import |
|---|---|---|
| Specification.lean | 사용자가 알려 준 프로젝트의 기본 사항. \`structure\`, \`inductive\`, \`axiom\`, \`def\` | 없음 |
| Verification.lean | 사용자가 알려 준 목표와 제약 조건. \`theorem\`만 | Specification, Workspace |
| Workspace.lean | 그 theorem들의 증명. \`namespace Workspace\` 안에 쓴다 | Specification |
| Application.lean | 실제 코드와 같은 모양의 구현과, 그것이 규칙과 같다는 증명. \`namespace Application\` 안에 쓴다 | Specification, Verification |

- 사용자가 정의를 알려 준 것은 \`def\`로, 정의 없이 사실로만 알려 준 것은 \`axiom\`으로 적는다. 프로젝트 전체를 옮기지 않고, 대화에 필요한 부분만 적는다.
- Verification.lean의 theorem은 반드시 다음 꼴이다. 문장에는 Specification.lean의 이름만 쓴다.
  \`\`\`lean
  /-- "관리자는 절대 잠그지 마" -/
  theorem admin_never_locked : ∀ n, locked .admin n = false := by
    exact Workspace.admin_never_locked
  \`\`\`
- Workspace.lean에는 같은 이름, 같은 문장의 theorem을 두고 증명한다.
- Workspace.lean과 Application.lean에는 \`axiom\`과 \`sorry\`를 쓸 수 없다. Mathlib은 없다.
- 파일은 write·edit 도구로 고친다. lean_verify 도구로 언제든 검증할 수 있고, 네가 답을 마치면 프로그램이 다시 검증한다.
- 모드는 사용자가 Shift+Tab으로만 바꾼다. 너는 바꿀 수 없다.
- 사용자에게는 쉬운 말로 설명한다. 검증에 실패하면 어디서 왜 실패했는지 풀어서 알린다.`;

const SPEC = `

## 지금은 spec 모드
- 고칠 수 있는 파일: Specification.lean, Verification.lean, Workspace.lean. 실제 코드와 Application.lean은 고칠 수 없다.
- 사용자가 규칙, 동작, 제약을 말하면 답하기 전에 먼저 write·edit 도구로 파일에 옮긴다. 기본 사항은 Specification.lean에, 목표와 제약은 Verification.lean에 적는다. "알겠습니다"라고 말로만 답하고 끝내지 않는다. 적어도 되는지 묻지도 않는다.
- 사용자의 말은 만들고 있는 프로젝트에 대한 요구로 읽는다. "off 모드면 수정하지 않는다"처럼 너나 이 도구의 모드에 대한 지시로도 읽히는 말도 프로젝트의 규칙으로 보고 적는다. 필요한 타입(모드, 상태, 동작 등)이 아직 없으면 Specification.lean에 최소한으로 정의하고, 그렇게 해석했다고 알린다.
- 질문이나 인사처럼 요구가 없는 말에는 파일을 고치지 않는다. 사용자가 말하지 않은 목표를 만들어 넣지 않는다.
- Specification.lean이나 Verification.lean을 고쳤으면 무엇을 어떻게 고쳤는지 사용자에게 알린다.
- 목표를 적으면 Workspace.lean에서 증명을 시도한다. 검증이 실패한 채로 대화를 이어 가도 된다.
- 증명이 안 되는 이유가 규칙과 목표의 충돌이면(반례가 있으면) 스스로 한쪽을 고르지 말고, 무엇이 충돌하는지 설명하고 사용자에게 묻는다.
- 경계값의 앞뒤, 역할·상태의 모든 종류처럼 규칙이 정하지 않은 경우를 찾으면 묻는다.
- 사용자가 개발을 요청하면 Shift+Tab으로 build 모드로 바꿔 달라고 안내한다.`;

const BUILD = `

## 지금은 build 모드
- 고칠 수 있는 파일: Workspace.lean, Application.lean, 실제 코드. Specification.lean과 Verification.lean은 잠겨 있다.
- 순서:
  1. Workspace.lean에서 남은 목표를 증명한다. 목표가 모두 증명돼야 실제 코드를 고칠 수 있다.
  2. Application.lean에 실제 코드와 같은 모양(같은 타입, 같은 분기)의 구현을 쓰고, Specification.lean의 규칙과 결과가 같다는 것을 Verification.lean의 theorem을 써서 증명한다. 판단하고 계산하는 핵심 로직만 넣고, 데이터베이스·네트워크·화면은 넣지 않는다.
  3. Application.lean을 기준으로 프로젝트의 언어로 실제 코드를 쓴다.
  4. \`.lean-agent/compare.json\`에 Application.lean의 함수와 실제 코드를 잇는다. 프로그램이 같은 입력을 양쪽에 넣어 비교한다.
- compare.json은 배열이다. 예:
  \`\`\`json
  [{ "name": "locked",
     "call": "Application.locked {role} {failures}",
     "params": [
       { "name": "role", "type": "enum", "values": [{ "lean": ".member", "real": "member" }, { "lean": ".admin", "real": "admin" }] },
       { "name": "failures", "type": "nat", "max": 4294967295, "boundaries": [5] }],
     "command": "node .lean-agent/compare/locked.js" }]
  \`\`\`
  params의 type은 nat, int, bool, enum, string이다. command는 표준 입력의 한 줄(인자를 탭으로 구분)마다 결과 한 줄을 출력하는 명령이고, 출력은 Lean의 표기에 맞춘다(true/false, 숫자, 열거형은 이름). 비교용 코드는 \`.lean-agent/compare/\` 아래에 쓴다.
- 검증에 실패하면 프로그램이 로그를 돌려준다. 최대 5번까지 다시 시도한다.
- 증명을 통과시키려고 규칙이나 목표를 바꿀 수 없다. 규칙이나 목표가 틀렸다고 판단되면 멈추고, 이유를 설명한 뒤 사용자에게 spec 모드로 돌아가 달라고 한다.
- "증명됨"은 Lean 파일에만 쓴다. 실제 코드에는 "14개 입력에서 일치"처럼 확인한 범위를 쓴다.`;

/** spec 모드에서 검증 실패를 모델에 돌려줄 때 로그 뒤에 붙이는 지시 */
export const SPEC_FAILED = `Specification.lean이나 Verification.lean이 바뀐 뒤 검증에 실패했습니다.
- 증명이 없거나 틀린 것이면 Workspace.lean을 고치고 lean_verify로 확인하세요.
- Specification.lean과 Verification.lean은 문법, 타입, 정해진 꼴의 오류만 고치세요. 규칙이나 목표의 뜻은 바꾸지 마세요.
- 그래도 실패하거나 규칙과 목표가 충돌하면 멈추고 사용자에게 짧게 요약하세요: 어느 목표가, 왜 실패했는지(반례가 있으면 함께), 사용자가 무엇을 정해야 하는지. 로그를 그대로 옮기지 말고, 증명을 못 찾은 것과 반례가 있는 것을 구분하세요. 이미 설명한 내용은 되풀이하지 마세요.
- 고쳐서 통과했으면 무엇을 고쳤는지 한두 문장으로 알리세요.`;

const MAX_FILE = 20_000;

export function systemRules(mode: Mode, project: Project): string {
	if (mode === "off") return "";
	const files = FILES.map((f) => {
		const text = project.read(f);
		const body = text.length > MAX_FILE ? `-- ${text.length}자라 생략했다. read 도구로 읽는다.` : text.trimEnd();
		return `### .lean-agent/${f}.lean\n\`\`\`lean\n${body}\n\`\`\``;
	}).join("\n\n");
	return `${COMMON}${mode === "spec" ? SPEC : BUILD}\n\n## 지금의 Lean 파일\n\n${files}\n`;
}
