import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeanFile, Project } from "../src/project.ts";

export function tempRoot(): string {
	return mkdtempSync(join(tmpdir(), "lean-agent-test-"));
}

export const put = (project: Project, files: Partial<Record<LeanFile, string>>) => {
	for (const [f, text] of Object.entries(files)) writeFileSync(project.path(f as LeanFile), text);
};

// README 3장의 세션
export const SPEC = `inductive Role | member | admin
  deriving DecidableEq

/-- 회원은 연속 5번 이상 실패하면 잠근다 -/
def locked (role : Role) (failures : Nat) : Bool :=
  role = .member && failures ≥ 5
`;

/** 충돌하는 규칙: 관리자도 잠근다 */
export const SPEC_ALL = `inductive Role | member | admin
  deriving DecidableEq

def locked (_role : Role) (failures : Nat) : Bool :=
  failures ≥ 5
`;

export const WORKSPACE = `import Specification

namespace Workspace

theorem admin_never_locked : ∀ n, locked .admin n = false := by
  simp [locked]

theorem member_locked_from_5 : ∀ n, 5 ≤ n → locked .member n = true := by
  simp [locked]

theorem member_free_below_5 : ∀ n, n < 5 → locked .member n = false := by
  simp [locked]

end Workspace
`;

export const VERIFICATION = `import Specification
import Workspace

/-- "관리자는 절대 잠그지 마" -/
theorem admin_never_locked : ∀ n, locked .admin n = false := by
  exact Workspace.admin_never_locked

/-- "로그인 5번 이상 실패하면 계정 잠가줘" -/
theorem member_locked_from_5 : ∀ n, 5 ≤ n → locked .member n = true := by
  exact Workspace.member_locked_from_5

/-- "5번 미만이면 잠그지 않는다" -/
theorem member_free_below_5 : ∀ n, n < 5 → locked .member n = false := by
  exact Workspace.member_free_below_5
`;

export const APPLICATION = `import Specification
import Verification

namespace Application

def locked (role : Role) (failures : UInt32) : Bool :=
  match role with
  | .admin => false
  | .member => failures ≥ 5

theorem locked_eq (role : Role) (failures : UInt32) :
    locked role failures = _root_.locked role failures.toNat := by
  cases role with
  | admin => simp [locked, admin_never_locked]
  | member =>
    by_cases h : failures.toNat < 5
    · have : ¬ (5 : UInt32) ≤ failures := by simpa [UInt32.le_iff_toNat_le] using h
      simp [locked, member_free_below_5 _ h, this]
    · have : (5 : UInt32) ≤ failures := by simpa [UInt32.le_iff_toNat_le] using h
      simp [locked, member_locked_from_5 failures.toNat (by omega), this]

end Application
`;

export const COMPARE = JSON.stringify([
	{
		name: "locked",
		call: "Application.locked {role} {failures}",
		params: [
			{ name: "role", type: "enum", values: [{ lean: ".member", real: "member" }, { lean: ".admin", real: "admin" }] },
			{ name: "failures", type: "nat", max: 4294967295, boundaries: [5] },
		],
		command: "node .lean-agent/compare/locked.js",
	},
]);

/** 비교 명령. op는 실제 코드의 비교 연산자 */
export const compareScript = (op: ">=" | ">") => `const lines = require("fs").readFileSync(0, "utf8").trim().split("\\n");
for (const l of lines) { const [role, n] = l.split("\\t"); console.log(role === "member" && Number(n) ${op} 5); }
`;
