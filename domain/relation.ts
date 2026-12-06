/**
 * relation — 治理护栏关系层唯一判据源（guard-unify 腿 A，2026-12-05）。
 *
 * 原则（设计正本 docs/DESIGN-GUARD-UNIFY.md §3.2）：
 * **所有身份/归属相等比较只发生在本模块**（+ repo-identity.ts 自身；由
 * test/relation-only.test.ts 机器保证）。每道门是 domain/gates.ts 表里的一行，
 * 声明自己允许哪些关系；表可被测试穷举（test/gates-closed.test.ts）。
 *
 * 关系判定顺序固定（每条顺序注释说明为何在前）：
 *   1. SELF         — 行型目标且 sessionId 与调用者相同：本人行，先于一切
 *                     （同一会话的行不是「别人」，PROJECT 等判定都不适用）；
 *   2. STEWARD_SCOPE— 调用者是 steward PM 行：监督面覆盖一切目标（先于
 *                     OWN_*，steward 对任何项目行都有监督关系）；
 *   3. OWN_WORKER   — 投递台账里有「调用者 → 目标行」的派遣记录：本会话派出的
 *                     工人（先于 OWN_PROJECT：跨项目派遣时项目等值不成立，
 *                     台账血缘是唯一判据）；
 *   4. OWN_PROJECT  — projectOf 身份相等（声明解析，枢纽根⇄code/⇄worktree 同一
 *                     枢纽声明域）：同一声明项目且两侧解析结果非 undefined；
 *                     无声明回落不在此步（fail-closed，FOREIGN）
 *   5. FOREIGN      — 其余。
 *
 * 红线：纯函数、零写路径；isSteward 绑 PM 行不绑项目（steward 项目内的
 * worker 不继承全域动手权）；registry 格式零变更。
 */
import { STEWARD_HOME_PROJECT_DEFAULT, stewardHomeProject } from "./convocation.ts";
import { projectOf } from "./project-manifest.ts";

/** 调用者身份（registry 源，identity-key-unify 后 sessionId 唯一主键）。 */
export interface Caller {
	/** 本进程会话 id（唯一身份主键）。 */
	sessionId?: string;
	/** 调用者归属项目（registry 命中行优先，回退 cwd；strip 归一）。 */
	project?: string;
	/** 单字段角色现势（缺省 worker）。 */
	role?: "pm" | "worker";
	/** steward PM 行锚（role==="pm" && isStewardHomeProject(project)）。
	 *  undefined = 调用方未推导（不猜；按非 steward 处理）。 */
	isSteward?: boolean;
}

/** 路径型目标（spawn/route/go 的 path，bash 命令里的路径 token）。 */
export interface PathTarget {
	kind: "path";
	project: string;
}

/** 行型目标（registry 行）。 */
export interface RowTarget {
	kind: "row";
	/** tabId（显示/寻址从属属性，不参与判定）。 */
	tabId?: string;
	/** 行会话 id（身份主键；无 = 考古行，按 project 判）。 */
	sessionId?: string;
	/** 行归属项目。 */
	project?: string;
}

export type Target = PathTarget | RowTarget;

/** 五种关系（判定顺序即枚举顺序）。 */
export type Relation = "SELF" | "STEWARD_SCOPE" | "OWN_WORKER" | "OWN_PROJECT" | "FOREIGN";

export const RELATIONS: readonly Relation[] = ["SELF", "STEWARD_SCOPE", "OWN_WORKER", "OWN_PROJECT", "FOREIGN"];

/**
 * 事实缝（纯函数不读盘）：派遣记录查询。
 * 缺省实现 = 台账无记录（fail-closed：不给 OWN_WORKER，回落 OWN_PROJECT/FOREIGN）。
 * 生产接线（腿 A 步骤⑤）注入投递台账源。
 */
export interface RelationFacts {
	/** 投递台账里是否存在「callerSessionId → 目标行」的派遣记录。 */
	dispatchedBy?(callerSessionId: string, target: RowTarget): boolean;
}

/**
 * steward 家项目判定（唯一出处；腿 B 收口 callerRole 的 steward 支 / M1 read 收窄豁免 / 
 * spawn.ts 与 handlers.ts 的内联 steward-home 推导——五处「路径常量当身份」的比较收此一处）。
 * 字面等价（尾斜杠归一）：不扩到 steward 家的子目录（§7 不扩 steward 权）。
 */
export function isStewardHomeProject(project: string | undefined, env: Record<string, string | undefined> = process.env): boolean {
	if (!project) return false;
	const strip = (p: string): string => p.replace(/[\\/]+$/, "") || "/";
	return strip(project) === strip(stewardHomeProject(env) || STEWARD_HOME_PROJECT_DEFAULT);
}

/**
 * steward 判定（唯一出处）：绑 PM 行不绑项目。
 * isSteward = role==="pm" && isStewardHomeProject(caller.project)。
 */
export function isStewardCaller(caller: Caller, env: Record<string, string | undefined> = process.env): boolean {
	if (caller.role !== "pm" || !caller.project) return false;
	return isStewardHomeProject(caller.project, env);
}

/**
 * 关系判定（唯一判据源）。判定顺序见文件头注释（顺序固定，不得重排）。
 * 无 sessionId 调用者（身份不可知）→ 除 steward 外一律 FOREIGN（fail-closed）。
 */
export function relation(caller: Caller, target: Target, facts: RelationFacts = {}, env: Record<string, string | undefined> = process.env): Relation {
	// ① SELF：行型且 sessionId 与调用者相同——本人行不是「别人」，先于一切。
	if (target.kind === "row" && caller.sessionId && target.sessionId && target.sessionId === caller.sessionId) {
		return "SELF";
	}
	// ② STEWARD_SCOPE：steward PM 行锚——监督面覆盖一切目标，先于 OWN_*。
	const steward = caller.isSteward ?? isStewardCaller(caller, env);
	if (steward) return "STEWARD_SCOPE";
	// ③ OWN_WORKER：投递台账派遣记录——跨项目派遣时项目等值不成立，
	//    台账血缘是唯一判据；无记录 fail-closed 回落后续判定。
	if (target.kind === "row" && caller.sessionId && facts.dispatchedBy?.(caller.sessionId, target)) {
		return "OWN_WORKER";
	}
	// ④ OWN_PROJECT：projectOf 声明解析身份相等（枢纽根⇄code/⇄worktree 同一声明域）。
	// Fail-closed: either side unresolved (no declaration, FOREIGN) -> not OWN_PROJECT.
	const callerProject = caller.project ? projectOf(caller.project) : undefined;
	const targetProject = target.project ? projectOf(target.project) : undefined;
	if (callerProject !== undefined && callerProject === targetProject) {
		return "OWN_PROJECT";
	}
	// ⑤ FOREIGN：其余（含调用者身份不可知的行型目标）。
	return "FOREIGN";
}
