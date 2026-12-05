/**
 * gates — 治理门控声明式表（guard-unify 腿 A，2026-12-05）。
 *
 * **这张表就是规格**（设计正本 docs/DESIGN-GUARD-UNIFY.md §3.3）：每道门头注
 * 引用行名，不复述逻辑；ARCHITECTURE「护栏」节 = 此表。每道门的 allow 列表是
 * 该门的合法差异（读域可与动手面不同），不是谓词泄漏——差异必须显式写在表里。
 *
 * 字段：
 *   name        门名（消费点/测试/文档统一引用）。
 *   tools       门拦截面上的工具/入口名。
 *   target      目标形态：row = registry 行；path = 路径；text = bash 文本；any。
 *   allow       放行的关系列表（表闭合测试遍历 Relation × GATES 断言）。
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
 * 七道门声明（现状判据 → 目标 allow 逐门对照见设计正本 §3.3 表）。
 * 腿 A 落地顺序：board-visible / wake-worthy / hands-on 先切表（步骤③④）；
 * spawn-target / bash-text / spawn-role / history-read 腿 B 切表——此处先按
 * 现状判据登记（allow = 现状特征化锁定的等价集），切表即消费点改查本表。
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
		tools: ["tab_spawn", "route", "go"],
		target: "path",
		allow: ["OWN_PROJECT", "STEWARD_SCOPE"],
		deny: "convocationToolError / boundaryGuide（M1/M2 三段引导）",
	},
	{
		name: "bash-text",
		tools: ["bash"],
		target: "text",
		allow: ["OWN_PROJECT", "STEWARD_SCOPE"],
		deny: "commandTargetBlocked / boundaryGuide（M1 bash 三段引导）",
	},
	{
		name: "hands-on",
		tools: ["tab_close", "tab_role", "tab_abort", "tab_steer", "tab_message"],
		target: "row",
		allow: ["SELF", "OWN_WORKER", "OWN_PROJECT", "STEWARD_SCOPE"],
		deny: "handsOnBoundaryGuide（M5 三段引导）",
	},
	{
		name: "spawn-role",
		tools: ["tab_spawn"],
		target: "path",
		allow: ["OWN_PROJECT"],
		when: (c: Caller) => c.role === "pm",
		deny: "workerSpawnGuardError（补录五十四三态文案）",
	},
	{
		name: "history-read",
		tools: ["tab_history", "tab_ledger"],
		target: "row",
		// 现状特征化（test/guard-unify-characterization.test.ts 锁定）：SELF 行 /
		// OWN_PROJECT 行 / 事件血缘（project slug 命中）放行；他项目行、无主快照拒。
		// 事件血缘支腿 B 切表时改由 facts 判定表达，本行 allow 按现状等价集登记。
		allow: ["SELF", "OWN_PROJECT", "STEWARD_SCOPE"],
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

export function rowTarget(row: { tabId?: string; sessionId?: string; project?: string }): RowTarget {
	return { kind: "row", ...(row.tabId ? { tabId: row.tabId } : {}), ...(row.sessionId ? { sessionId: row.sessionId } : {}), ...(row.project ? { project: row.project } : {}) };
}

