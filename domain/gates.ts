/**
 * gates — 治理门控声明式表（guard-unify 腿 A，2026-12-05）。
 *
 * **这张表就是规格**（设计正本 docs/DESIGN-GUARD-UNIFY.md §3.3）：每道门头注
 * 引用行名，不复述逻辑；ARCHITECTURE「护栏」节 = 此表。每道门的 allow 列表是
 * 该门的合法差异（读域可与动手面不同），不是谓词泄漏——差异必须显式写在表里。
 *
 * fields:
 *   name        gate name (referenced by consumers/tests/docs).
 *   tools       tools/entry points the gate intercepts.
 *   target      target shape: row = registry row; path = path; any.
 *   plusRowRule 行属性规则显式挂载点（与调用者无关的行资格）——禁止揉进
 *               关系判定的 ||（RC2 拉锯的结构性终结）。
 *   when        关系之外的角色前提（表里唯一允许的附加条件）。
 *   deny        拒绝文案来源（三段式文案不改，只换来源）。
 *
 * 红线：纯声明 + 纯函数；零 LLM、零写路径；registry 格式零变更；
 * 定位「教学性反馈，非安全边界」不变。
 */
import { type Caller, RELATIONS, relation, type Relation, type RelationFacts, type RowTarget, type Target } from "./relation.ts";

export const IS_PM_ROW_KEY = "isPmRow";

/**
 * board-visible 的行属性规则：管家人人可见 = 行的属性（非调用者关系）。
 * 挂载 isPmRoleRow（sessionId 主键判据，identity-key-unify 单）——scope.ts
 * 既有实现直接复用，判定函数由消费点注入（本表只声明规则存在）。
 */
/** 门行形状。 */
export interface Gate {
	name: string;
	tools: readonly string[];
	target: "row" | "path" | "text" | "any";
	allow: readonly Relation[];
	/** 行属性规则挂载键（board-visible：isPmRow）；undefined = 无行规则。 */
	plusRowRule?: string;
	when?: (caller: Caller) => boolean;
	/** 拒绝文案键（三段式文案正本体在各门原函数，此处只挂键名/描述）。 */
	deny?: string;
}

/** 行属性规则挂载键：board-visible 声明用（isPmRoleRow 挂载在消费点注入）。 */
export type PlusRowRuleKey = typeof IS_PM_ROW_KEY;

/**
 * Six gates declared - **all six query this table** (guard-unify leg A:
 * board-visible / wake-worthy / hands-on; leg B: spawn-target / spawn-role /
 * history-read; guard leg C: bash-text deleted, file-write added).
 * 各门消费点（头注引用行名，不复述逻辑）：
 *   board-visible / wake-worthy  domain/scope.ts（filterBoardRowsByScope / filterWakeRowsByScope）
 *   spawn-target                 domain/convocation.ts isForeignProject / convocationToolError
 *                                （M2 tab_spawn/route/go；tools/spawn.ts
 *                                convocationSpawnError）、tools/route.ts
 *                                (guard leg C: read is no longer gated here -
 *                                read warns instead; edit/write moved to file-write)
 *   hands-on                     domain/convocation-action.ts checkHandsOnTarget
 *   spawn-role                   domain/role.ts callerIsProjectPm
 *   history-read                 domain/history-lineage.ts checkHistoryLineage
 *
 * 消费点的两条声明式约定（差异写在表里/表注，不写进谓词）：
 *   ① M2 (spawn-target) and spawn-role query the relation with isSteward:false -
 *      STEWARD_SCOPE 对这三门不生效：steward 豁免 11-20 已收窄为仅 read 配额
 *      （steward-read-quota.ts，不经本表）、steward 无 spawn/派遣豁免（现状特征化；
 *      设计正本 §7 不扩 steward 权）。allow 列 STEWARD_SCOPE 仅为表的完备表态。
 *   ② judgment domain (declarative-guard leg A single rule supersedes the
 *      2026-11-30 narrowing): either side undeclared -> UNDECLARED pass
 *      (/tmp, $HOME, outside roots, undeclared hubs); blocking happens only
 *      between two DIFFERENT declared hubs.
 */
export const GATES = [
	{
		name: "board-visible",
		tools: ["buildBoardText", "pushBoard", "tab_board", "steward-card"],
		target: "row",
		allow: ["SELF", "OWN_WORKER", "OWN_PROJECT", "STEWARD_SCOPE"],
		plusRowRule: IS_PM_ROW_KEY,
		deny: "（过滤即拒，无文案）",
	},
	{
		name: "wake-worthy",
		tools: ["wakeFingerprint", "idle-push"],
		target: "row",
		allow: ["OWN_WORKER", "OWN_PROJECT", "STEWARD_SCOPE"],
		deny: "（过滤即拒，无文案；可见≠可打扰，SELF 剔除为既有口径）",
	},
	{
		name: "spawn-target",
		// M2 path targets (tab_spawn/route/go) share this row. guard leg C
		// (2026-12-07): the bash-text gate is deleted whole (no warn kept) -
		// text inference is unreliable (three incidents: probe args, backtick
		// doc examples, bare relative tokens); cross-project bash writes are
		// covered by discipline. edit/write moved to the file-write row;
		// read is ungated (guard-warn event instead).
		tools: ["tab_spawn", "route", "go"],
		target: "path",
		allow: ["OWN_PROJECT", "UNDECLARED", "STEWARD_SCOPE"],
		when: (c: Caller) => c.role !== "worker",
		deny: "convocationToolError / boundaryGuide (M2 three-part guidance)",
	},
	{
		name: "file-write",
		// guard leg C (2026-12-07): structured write gate - the interception
		// surface moved from bash text to the structured edit/write target
		// path. DSM (design section 6, 2026-12-08): the `when: role !==
		// "worker"` clause is DELETED - the declared-hub guard now applies
		// to WORKERS too (declaration is a lock, not an identity card):
		// blocked iff the target resolves inside another DECLARED hub
		// (relation FOREIGN); own hub / undeclared targets pass. Judgment
		// logic unchanged (design section 6 table).
		tools: ["edit", "write"],
		target: "path",
		allow: ["OWN_PROJECT", "UNDECLARED", "STEWARD_SCOPE"],
		deny: "convocationToolError / boundaryGuide (file-write three-part guidance)",
	},
	{
		name: "hands-on",
		// declarative-guard leg A (§2.2): workers are never gated by hands-on.
		tools: ["tab_close", "tab_role", "tab_abort", "tab_steer", "tab_message"],
		target: "row",
		allow: ["SELF", "OWN_WORKER", "OWN_PROJECT", "UNDECLARED", "STEWARD_SCOPE"],
		when: (c: Caller) => c.role !== "worker",
		deny: "handsOnBoundaryGuide（M5 三段引导）",
	},
	{
		name: "spawn-role",
		tools: ["tab_spawn"],
		// callerIsProjectPm（补录五十四豁免）：调用者 registry 行 role=pm（when）∧ 目标与
		// 调用者行同仓（OWN_PROJECT）。steward PM 行无派遣豁免——查询置 isSteward:false
		//（见表注①；STEWARD_SCOPE 不在 allow：不得使 steward PM 跨项目派遣）。
		target: "path",
		allow: ["OWN_PROJECT"],
		when: (c: Caller) => c.role === "pm",
		deny: "workerSpawnGuardError（补录五十四三态文案）",
	},
	{
		name: "history-read",
		tools: ["tab_history", "tab_ledger"],
		// Read-domain allow follows the characterized status quo (design doc §7,
		// no presets): SELF rows / OWN_PROJECT rows / STEWARD_SCOPE (steward PM
		// row) allowed; released rows fall to event lineage - the event project
		// (slug) normalizes to the row project and runs the same relation
		// judgment; foreign rows and ownerless snapshots are denied.
		// Ledger-level reads (tab_ledger/tab_board/list_sessions) never pass
		// through this gate and stay allowed.
		// registry-project-truth single (2026-12-08): OWN_WORKER joins the read
		// domain - rows dispatched by this session (registry lineage,
		// originSessionId === caller) pass deep reads with no ledger record
		// (lineage rides the row; the read domain is no longer narrower than
		// the lineage face).
		target: "row",
		allow: ["SELF", "OWN_WORKER", "OWN_PROJECT", "STEWARD_SCOPE"],
		deny: "LINEAGE_GUIDE（tab_history 血缘引导）",
	},
] as const satisfies readonly Gate[];

/** 门名闭集（表闭合测试/消费点校验用）。 */
export const GATE_NAMES: readonly string[] = GATES.map((g) => g.name);

/** 按门名取行（类型安全的表查询入口；未知门名 = undefined，消费点 fail-closed）。 */
export function gate(name: string): Gate | undefined {
	return GATES.find((g) => g.name === name);
}

/**
 * 表查询谓词：目标行型目标的关系 ∈ allow（或行属性规则命中）→ 放行。
 * 纯函数；relation 计算由调用方注入结果（本函数不做关系判定）。
 */
export function allows(g: Gate, rel: Relation, rowRuleHit?: boolean): boolean {
	if (rowRuleHit && g.plusRowRule) return true;
	return (g.allow as readonly Relation[]).includes(rel);
}

/** 目标形态适配：路径型/文本型目标统一投影为表可判定的 Target。 */
export function pathTarget(project: string): Target & { kind: "path" } {
	return { kind: "path", project };
}

export function rowTarget(row: { tabId?: string; sessionId?: string; project?: string; originSessionId?: string }): RowTarget {
	return { kind: "row", ...(row.tabId ? { tabId: row.tabId } : {}), ...(row.sessionId ? { sessionId: row.sessionId } : {}), ...(row.project ? { project: row.project } : {}), ...(row.originSessionId ? { originSessionId: row.originSessionId } : {}) };
}

