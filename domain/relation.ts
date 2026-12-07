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
 *   3. OWN_WORKER — dispatch lineage, event source first: a spawn EVENT with
 *                     originSessionId === caller sessionId pointing at the
 *                     row's sessionId (spawn events are the live dispatch
 *                     lineage truth, written at dispatch before any delivery);
 *                     then the delivery ledger as SECONDARY source (kept for
 *                     consumers). registry rows carry NO origin field
 *                     (origin-retire single 2026-12-02 unchanged - the field
 *                     stays retired). No lineage -> fail-closed falls through
 *                     (OWN_PROJECT/FOREIGN);
 *   4. OWN_PROJECT  — projectOf declared identity equality (both sides
 *                     resolve to the same hub declaration domain);
 *   5. UNDECLARED   — either side undeclared (projectOf undefined): a
 *                     declaration is a lock, not an ID card - no declaration
 *                     means no relation, i.e. pass (never FOREIGN);
 *   6. FOREIGN      — both sides declared in DIFFERENT hubs (the only
 *                     blockable relation).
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

/** Six relations (enumeration order = judgment order). */
export type Relation =
	| "SELF"
	| "STEWARD_SCOPE"
	| "OWN_WORKER"
	| "OWN_PROJECT"
	| "UNDECLARED"
	| "FOREIGN";

export const RELATIONS: readonly Relation[] = [
	"SELF",
	"STEWARD_SCOPE",
	"OWN_WORKER",
	"OWN_PROJECT",
	"UNDECLARED",
	"FOREIGN",
];

/**
 * 事实缝（纯函数不读盘）：派遣记录查询。
 * 缺省实现 = 台账无记录（fail-closed：不给 OWN_WORKER，回落 OWN_PROJECT/FOREIGN）。
 * 生产接线（腿 A 步骤⑤）注入投递台账源。
 */
export interface RelationFacts {
	/** 投递台账里是否存在「callerSessionId → 目标行」的派遣记录。 */
	dispatchedBy?(callerSessionId: string, target: RowTarget): boolean;
	/**
	 * Event-source dispatch lineage (registry-project-truth steering,
	 * 2026-12-08): a spawn event with originSessionId === callerSessionId
	 * whose sessionId === the row's sessionId. PRIMARY source — spawn events
	 * are written at dispatch time, so lineage is judgeable before any
	 * delivery exists. registry rows carry no origin field (origin-retire).
	 */
	dispatchedByEvent?(callerSessionId: string, target: RowTarget): boolean;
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
 * Relation judgment (single attribution source; declarative-guard leg A
 * single rule, DESIGN-DECLARATIVE-GUARD-PULL-MODE §2.1):
 * blocked(T, C) <=> T in members(H_T) and H_T != H_C; either side undeclared
 * (projectOf undefined) -> UNDECLARED (no relation = pass, never FOREIGN).
 */
export function relation(caller: Caller, target: Target, facts: RelationFacts = {}, env: Record<string, string | undefined> = process.env): Relation {
	// ① SELF：行型且 sessionId 与调用者相同——本人行不是「别人」，先于一切。
	if (target.kind === "row" && caller.sessionId && target.sessionId && target.sessionId === caller.sessionId) {
		return "SELF";
	}
	// ② STEWARD_SCOPE：steward PM 行锚——监督面覆盖一切目标，先于 OWN_*。
	const steward = caller.isSteward ?? isStewardCaller(caller, env);
	if (steward) return "STEWARD_SCOPE";
	// ③ OWN_WORKER: dispatch lineage — spawn EVENT originSessionId === caller
	//    sessionId pointing at the row is the PRIMARY source (spawn events are
	//    written at dispatch, judgeable before any delivery); the ledger
	//    dispatchedBy stays as a SECONDARY source (kept for other consumers).
	//    Registry rows carry no origin field (origin-retire 2026-12-02). No
	//    lineage -> fail-closed fall-through.
	if (
		target.kind === "row" &&
		caller.sessionId &&
		(facts.dispatchedByEvent?.(caller.sessionId, target) === true ||
			facts.dispatchedBy?.(caller.sessionId, target) === true)
	) {
		return "OWN_WORKER";
	}
	// ④⑤⑥ declarative single rule (leg A, §2.1): both sides resolve to the same
	// hub -> OWN_PROJECT; either side undeclared -> UNDECLARED (no relation =
	// pass, never blocked; a declaration is a lock, not an ID card); both
	// declared in different hubs -> FOREIGN (the only blockable relation).
	const callerProject = caller.project ? projectOf(caller.project) : undefined;
	const targetProject = target.project ? projectOf(target.project) : undefined;
	if (callerProject === undefined || targetProject === undefined) return "UNDECLARED";
	return callerProject === targetProject ? "OWN_PROJECT" : "FOREIGN";
}
