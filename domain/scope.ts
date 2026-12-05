/**
 * board-scope — 看板作用域分档（2026-11-21 BACKLOG「看板作用域——PM默认本项目」拍板）。
 *
 * 口径（角色单字段化 2026-11-25；复用既有机械面，勿重造）：
 * - 角色判定：registry 单字段 role 现势（resolveRole，缺省 worker）——
 *   registry 会话归属命中（sessionHomeProject）+ role=pm → PM；
 *   派遣形态在身（tabMarkerPresent=dispatchedForm）→ tab（普通 tab，红线：看板不变）；
 *   steward不再由「无行记录 + 无 enter 面包屑」推断（启发式已删）——调用方
 *   按项目归属显式传入 isStewardHome；其余 → none（不过滤，维持现状）。
 * - 取数域：PM 默认域 = 本会话血缘（行 project === 归属项目（basename 归一，见 docs/DESIGN-final 对应拍板
 *   修复）∨ 行 originSessionId === 本会话会话 id，history-lineage 同款两条血缘判据
 *   的看板取数侧投影）；steward/none = 全量；
 *   tab = 不过滤（既有 dispatch project 过滤在下游不变）。
 * - 显式开关：tab_board 参数 scope="global" 或 env PI_PPS_BOARD_SCOPE=global——PM 显式
 *   看全量（steward默认全局，豁免不泛滥口径见 docs/DESIGN-final 对应拍板）。
 * - 全局水位一行：PM 视图末行跨项目聚合计数（只计数不含他项目行明细），board-core
 *   （全局水位行已退役——2026-11-24 拍板；收窄域不再附带他项目计数行）。
 *
 * 红线：纯函数、零 LLM、零写路径；不判唤醒、不碰 watchdog；registry 格式零变更。
 */
import { sessionHomeProject, STEWARD_HOME_PROJECT } from "./convocation.ts";
import { openRegistry, registryPath } from "./registry.ts";
import { projectKey } from "./project-key.ts";
import { isTestEnv } from "../core/test-guard.ts";
import { statSync } from "node:fs";
import { relation, type Caller, type Relation, type RelationFacts, type RowTarget } from "./relation.ts";
import { productionFacts } from "./relation-facts.ts";
import { sameRepo } from "./repo-identity.ts";
import { gate } from "./gates.ts";

/**
 * guard-unify 腿 A 步骤③：看板两门切表——判定改走 relation() 唯一判据源，
 * `projectKey` 自此退出判定（保留为显示/路由 slug）。门行 = domain/gates.ts
 * `board-visible` / `wake-worthy`；关系计算由本模块的单一接线（关系接线器）
 * 供给：isSteward（PM 行绑 STEWARD_HOME 同仓）+ sameRepo（嵌套归一，枢纽根⇄
 * code/⇄worktree）——病灶表第 7 轮的「projectKey basename 当身份键」在此消灭。
 *
 * 行属性规则（plusRowRule = isPmRow）保持挂载 isPmRoleRow（sessionId 主键，
 * identity-key-unify 单）：管家人人可见是行的属性，不揉进关系判定的 ||。
 * 无 sessionId 行不得判 PM（isPmRoleRow label 回落支随行 sessionId 齐备后
 * 不可达；考古视图如需 label 回落留在考古模块，不进关系层）。
 */

/** 关系接线器（guard-unify 单）：caller + facts 一次性构造，看板两门共用。 */
export interface RelationWiring {
	caller: Caller;
	facts: RelationFacts;
	/** steward 家项目（env 缝测试注入；缺省常量）。 */
	stewardHome?: string;
	/** 行身份回填（slug 撞名回归修复单，2026-12-05）：sessionId → registry 行真
	 *  project 路径。注入 = 行 project 以 registry 真路径为准（basename slug 撞
	 *  调用者仓目录名的巧合不再决定归属）；缺省 = 回落 normalizeRowProject。 */
	registryProjectBySession?: (sessionId: string) => string | undefined;
}

/** 生产接线器工厂：注入 registry 会话回填（sessionId → 行真 project），行归属由
 *  registry 真路径决定，slug 撞目录名不再误锚。registryPath 可注入（测试隔离）。
 *  失明（无 path/env/读失败）= undefined 回落 normalizeRowProject，不猜。 */
export function makeRelationWiring(caller: Caller, facts: RelationFacts, injectedRegistryPath?: string, env: Record<string, string | undefined> = process.env): RelationWiring {
	return {
		caller,
		facts,
		registryProjectBySession: (sessionId: string): string | undefined => {
			const effPath = injectedRegistryPath ?? (env["PI_TAB_ORCHESTRA_REGISTRY"] || (isTestEnv() ? undefined : registryPath()));
			if (!effPath) return undefined;
			const sid = sessionId.trim();
			if (!sid) return undefined;
			try {
				const hit = openRegistry(effPath).load().find((t) => !t.releasedAt && typeof t.sessionId === "string" && t.sessionId.trim() === sid);
				return hit && typeof hit.project === "string" && hit.project ? hit.project : undefined;
			} catch {
				return undefined; // registry 失明：不猜，回落 slug 归一
			}
		},
	};
}

/** 行型目标的统一关系入口（看板行 + wake 行共用；projectKey 退出判定）。 */
export function rowRelation(w: RelationWiring, target0: RowTarget, env: Record<string, string | undefined> = process.env): Relation {
	const caller: Caller = w.caller.isSteward === undefined && w.caller.role === "pm" && w.caller.project
		? { ...w.caller, isSteward: callerIsSteward(w, env) }
		: w.caller;
	// 行 project 归一（接线层）：① registry 会话回填（sessionId 主键 → 行真路径，
	// slug 撞名回归修复单：归属由 registry 真路径决定，不由 basename slug 推断）；
	// ② 无回填时 slug 归一（@103 口径的接替形态：basename 是显示 slug，归一发生
	// 在接线层，判定层只见绝对路径——projectKey 不再参与判定）。
		// emitEvent 层 projectSlug 归一（basename 末段）——code/ 子目录 spawn 事件 slug 是
		// 「code」而非项目 slug；接线归一按「projects 域内 slug」形态归一（仓段撞名
		// 推断已删：他项目 code/ 子目录工人 slug 与本仓目录撞名曾被误锚为本域）。
		const backfill = target0.sessionId ? w.registryProjectBySession?.(target0.sessionId) : undefined;
		const resolved = typeof backfill === "string" && backfill ? backfill : undefined;
		const target: RowTarget = {
			kind: "row",
			...(target0.sessionId ? { sessionId: target0.sessionId } : {}),
			...(target0.project ? { project: resolved ?? normalizeRowProject(target0.project, caller.project) } : {}),
		};
	return relation(caller, target, w.facts, env);
}

/** 行 project 归一（接线层）：① 已是路径形态原样；② projects 域内 slug → 域内
 *  绝对路径（@103 口径：快照/事件侧行 project 是项目 slug；目录不存在时跳过
 *  git 判仓——slug 撞名回归修复单：不存在的 domainForm 不喂 git，fatal 源头
 *  在此消）。仓尾段撞名推断已删（结构性修复）：slug 恰与调用者仓内某目录同名
 *  不构成归属证据（他项目 code/ 子目录工人的 basename 同为 "code"，曾被误锚
 *  进调用者域）；非 projects 域首段 slug 原样返回 domainForm，交判定层
 *  fail-closed 判 FOREIGN。 */
function normalizeRowProject(p: string, callerProject?: string): string {
	const t = p.replace(/[\\/]+$/, "");
	if (t.includes("/")) return p; // 已是路径形态
	// projects 域内项目 slug（域内路径真实存在才喂 git 判仓；不存在 = 不是域内
	// 项目 slug，跳过 git 直接返回——判定层目录签名兜底判 FOREIGN，零 exec）。
	const domainForm = `/opt/workspace/projects/${t}`;
	if (callerProject && pathSegmentExists(domainForm) && sameRepoSafe(domainForm, callerProject)) return domainForm;
	return domainForm;
}

/** 目录存在性（同步 stat；不存在 = 不是仓内段，不挂）。 */
function pathSegmentExists(dir: string): boolean {
	try {
		return statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

/** steward 判定（PM 行 + STEWARD_HOME 同仓；绑行不绑项目）。 */
function callerIsSteward(w: RelationWiring, env: Record<string, string | undefined>): boolean {
	if (w.caller.role !== "pm" || !w.caller.project) return false;
	return sameRepoSafe(w.caller.project, w.stewardHome ?? stewardHome(env));
}

function stewardHome(env: Record<string, string | undefined>): string {
	return env["PI_PPS_STEWARD_HOME"] || STEWARD_HOME_PROJECT;
}

/** 同仓判定（sameRepo 原语直引：嵌套布局归一唯一出处）。行 project 为 basename
 *  slug（快照/事件侧写入口径）时先归一到 projects 域绝对路径再判仓（@103 回归
 *  口径的接替形态：basename 是显示 slug，归一发生在接线层而非判定层）。 */
function sameRepoSafe(a: string, b: string): boolean {
	if (sameRepo(a, b)) return true;
	// basename slug 归一支：/opt/workspace/projects/<slug> 形态等价（域内单段）。
	return sameRepo(projectKey(a) === b ? joinProjectSlug(b) : a, projectKey(b) === a ? joinProjectSlug(a) : b);
}

/** projects 域 slug → 域内绝对路径（basename 行归一用；仅限 projects 域 slug 形态）。 */
function joinProjectSlug(slug: string): string {
	return `${"/opt/workspace/projects"}/${slug.replace(/[\\/]+$/, "")}`;
}

const strip = (p: string): string => p.replace(/[\\/]+$/, "") || "/";

/** 项目键归一：绝对路径与 basename 视为同一键（@103 回归修复，2026-11-22）。
 *  病灶：看板行的 project 是 basename（快照/事件侧写入口径），归属项目是绝对路径
 *  （registry home）——精确等价比较恒 false，PM 域收窄把本会话派出行全滤掉（活窗 0）。
 *  键 = 末段 basename；两侧同键即同项目。 */
// projectKey 迁至 domain/project-key.ts（假唤醒修复单 C：projection.ts fold 侧
// 复用同一归一判据识别本会话 origin，禁止第二处 basename 拼装漂移）。

/** 显式全局开关 env 键（tab_board 参数 scope="global" 之外的逃生口）。 */
export const BOARD_SCOPE_ENV_VAR = "PI_PPS_BOARD_SCOPE";

/** registry 行的只读投影（角色判定所需子集；TabRecord 兼容）。 */
export interface ScopeRegistryRow {
	windowId: string;
	label: string;
	project: string;
	/** 本窗会话 id（attached/auto-adopted 记录有；sessionHomeProject 归属匹配用）。 */
	sessionId?: string;
	role?: "pm" | "worker";
	sessionFile?: string;
	releasedAt?: string;
}

export type BoardScope =
	| { kind: "pm"; project: string }
	| { kind: "steward" }
	| { kind: "worker"; project?: string }
	| { kind: "none" };

export interface ResolveBoardScopeInput {
	/** 派遣形态在身（身份单账本：调用方经 dispatchedForm(selfTabRecordBySession) 供给）。 */
	tabMarkerPresent: boolean;
	/** enter 面包屑回溯（resolveStewardRef 结果；null = 无指针）——只作派遣兜底，
	 *  不再触发 steward 推断（阶段一④）。 */
	stewardRef: unknown;
	/** 大管家显式化（阶段一④）：调用方按项目归属判定的本会话是否 steward 项目 PM。 */
	isStewardHome?: boolean;
	registryRows: ScopeRegistryRow[];
	callerSessionId?: string;
	cwd?: string;
}

/**
 * 看板作用域分档（纯函数）。判定顺序与 callerRole 同构（角色单字段化）：
 * ⓪ registry 本会话记录 role=pm → PM（优先于派遣标记：PM供给标记在身是
 *    合法形态——标记只证「曾被派遣」，不证「现为工人」）；
 * ① 派遣标记在身（且非 PM）→ worker（普通 tab，红线不动）；
 * ② registry 会话归属命中（role 缺省 worker）→ worker（不过滤）；
 * ③ 大管家显式化：isStewardHome（项目归属机械推出，steward 项目 PM）→
 *    steward（全局）；无行记录 + 无 enter 指针的旧推断已删除；
 * ④ 其余 → none（不过滤，维持现状）。
 */
export function resolveBoardScope(input: ResolveBoardScopeInput): BoardScope {
	const home = sessionHomeProject(input.registryRows as never, input.callerSessionId);
	const rec = home
		? input.registryRows.find((r) => !r.releasedAt && projectKey(r.project) === projectKey(home))
		: undefined;
	if (rec?.role === "pm") return { kind: "pm", project: home! };
	if (input.tabMarkerPresent) {
		return { kind: "worker", ...(input.cwd ? { project: strip(input.cwd) } : {}) };
	}
	if (home) return { kind: "worker", project: home };
	if (input.isStewardHome) return { kind: "steward" };
	return { kind: "none" };
}

/** 显式全局开关（tab_board 参数优先，env 兜底；steward本就全局，无需声明）。 */
export function scopeGlobalRequested(
	env: Record<string, string | undefined> = {},
	param?: string,
): boolean {
	if (param === "global") return true;
	return (env[BOARD_SCOPE_ENV_VAR] ?? "").trim().toLowerCase() === "global";
}

export interface ScopeFilterResult<R> {
	/** 取数域过滤后的行集（steward/none/tab/global 原样返回）。 */
	rows: R[];
	/** 本会话作用域分档。 */
	scope: BoardScope;
	/** 域是否被收窄（PM 默认域生效）——收窄时渲染层加全局水位行 + 提示。 */
	narrowed: boolean;
}

/**
 * 跨项目管家行可见（角色单字段化⑤，2026-11-25；board-ledger-unify 单二
 * 2026-11-29 重写；foreign-pm-row-identity 单 2026-11-29 行身份对账重写）：
 * 域收窄（PM 默认域）时，他项目**管家**行放行单行；工人行一律滤除。
 * 判据 = **行身份对账**（foreign-pm-row-identity 单）：先在同 project 的
 * registry 现势记录里找 role=pm 那条（单一 project 键，projectKey 归一比较），
 * 再断言**本行就是该记录**——行 label 与 registry 记录 label 逐字符等值
 * （显示面 displayLabelFix 已把行 label 翻译为 registry 现势名，同源成立；
 * identity 列不参与）。任一环节对不上：行 project/label 缺失、registry
 * 失明、无 PM 记录、label 不等 → fail-closed 不放行，无任何兜底链（用户已否）。
 * 旧口径「项目有 PM即整项目放行」丢行身份，致同项目工人行（历史实证，见 docs/DESIGN-final 对应拍板）泄漏
 * 上看板——本判据修复。纯函数（path 可注入测试）。
 */
export function isPmRoleRow(
	r: {
		project?: string;
		label?: string;
		registryLabel?: string;
		/** identity-key-unify 单（2026-12-05）：行 sessionId（取数层随行携带；
		 *  快照/台账记录原生带）。在场 = 身份对账主键。 */
		sessionId?: string | null;
	},
	path?: string,
): boolean {
	const rp = r.project;
	// 行身份对账（foreign-pm-row-identity 单）：对账键优先行携带的 registryLabel
	//（board-assembly-regression 单 2026-11-30：标签同源化 aa10a44 后活窗行 label
	// 直取 tmux window_name 真值——老窗四段旧形态 vs registry 简式 label 漂移，
	// label 等值判据静默 miss；registryLabel 由取数层在 rename 翻译时随行携带），
	// 缺省回落行 label（旧口径，不改既有行为）。
	const lb = r.registryLabel ?? r.label;
	if (!rp || !lb) return false;
	// 测试环境隔离（test-guard 同口径）：不触生产 registry——测试未显式注入时
	// 读生产台账会造出环境依赖的假放行/假拒绝（本单实测：board-scope 纯注入用例
	// 撞真机在册 adaptixc2 PM 行）。测试注入 path / 设 env 才读。
	const effPath = path ?? (process.env["PI_TAB_ORCHESTRA_REGISTRY"] || (isTestEnv() ? undefined : registryPath()));
	if (!effPath) return false;
	try {
		const rows = openRegistry(effPath).load().filter((t) => !t.releasedAt);
		const sameProject = rows.filter((t) => t.project && projectKey(t.project) === projectKey(rp));
		const pmRec = sameProject.find((t) => t.role === "pm");
		if (!pmRec) return false; // 该项目无 PM记录：fail-closed
		// identity-key-unify 单（2026-12-05）：主键 = sessionId 相等——sessionId 是身份
		// 唯一主键，label 是从属属性（auto-adopted 行 label 与 registry 记录漂移时
		// label 等值判据误判）。两侧 sessionId 齐备 → 主键比对（不等即 fail-closed，
		// 绝不回落——身份冲突不猜）；任一侧缺 sessionId（考古行/裸 registry 记录）→
		// 回落 label 等值（旧口径，兼容行保留）。
		const sid = typeof r.sessionId === "string" ? r.sessionId.trim() : "";
		const pmSid = typeof pmRec.sessionId === "string" ? pmRec.sessionId.trim() : "";
		if (sid && pmSid) return pmSid === sid;
		return pmRec.label === lb;
	} catch {
		return false;
	}
}

/**
 * prepareBoard — 看板装配单一来源（2026-11-23 看板一致性三修③）：
 * resolveBoardScope → filterBoardRowsByScope 一次组装，三条并行入口
 * （board/board.ts buildBoardText / pushBoard、tools/board.ts tab_board、
 * board/steward-card.ts）统一消费，只保留展示形态差异——此前三处各自
 * resolve + 过滤，口径漂移曾致 PM 卡与 tab_board 查询结果不一致。
 * 纯函数：不读 registry/env/cwd，全部事实由调用方注入。
 */
export interface PrepareBoardInput {
	/** 派遣形态在身（dispatchedForm 口径，同 resolveBoardScope）。 */
	tabMarkerPresent: boolean;
	/** enter 面包屑回溯（resolveStewardRef 结果；null = 无指针）——派遣兜底，不判 steward。 */
	stewardRef: unknown;
	/** 大管家显式化（阶段一④）：本会话是否 steward 项目 PM（项目归属机械推出）。 */
	isStewardHome?: boolean;
	registryRows: ScopeRegistryRow[];
	callerSessionId?: string;
	cwd?: string;
	/** 显式全局开关（tab_board 参数 scope="global" / env / --scope-global 归一后传入）。 */
	globalRequested?: boolean;
	/** registry 路径（测试注入；isPmRoleRow 按 windowId 查现势用）。 */
	registryPath?: string;
}

export interface PreparedBoard<R> {
	/** 本会话作用域分档（渲染层留痕/全局水位行判据）。 */
	scope: BoardScope;
	/** 域内行集（PM 收窄后；其余域原样）。 */
	rows: R[];
	/** 全量行集（全局水位行取数：只计数不含他项目行明细）。 */
	allRows: R[];
	/** 域是否被收窄（PM 默认域生效）。 */
	narrowed: boolean;
}

export function prepareBoard<
	R extends {
		project?: string;
		originSessionId?: string;
		role?: "pm" | "worker";
		windowId?: string;
	},
>(allRows: R[], input: PrepareBoardInput): PreparedBoard<R> {
	const scope = resolveBoardScope({
		tabMarkerPresent: input.tabMarkerPresent,
		stewardRef: input.stewardRef,
		...(input.isStewardHome ? { isStewardHome: true } : {}),
		registryRows: input.registryRows,
		...(input.callerSessionId ? { callerSessionId: input.callerSessionId } : {}),
		...(input.cwd ? { cwd: input.cwd } : {}),
	});
	const res = filterBoardRowsByScope(allRows, {
		scope,
		...(input.globalRequested ? { globalRequested: true } : {}),
		...(input.callerSessionId ? { callerSessionId: input.callerSessionId } : {}),
		...(input.registryPath ? { registryPath: input.registryPath } : {}),
	});
	return { scope, rows: res.rows, allRows, narrowed: res.narrowed };
}

/**
 * 跨项目管家行瘦身判据（pm-row-minimal 单，2026-11-29）：本域管家行（@0 自会话）
 * 之外、经 filterBoardRowsByScope 放行的他会话管家行，渲染为极简单行——只保留
 * 「活着没有」（身份/标签/角色标/状态），工作列（任务/待处置/最后回复/轮数/时长/
 * ctx/⚑/未读）全去：他会话的待处置/最后回复/步数是他会话工作现场信息，对本会话
 * 只有噪音价值；跨项目协作走 route/回执邮件，不走看板行。
 * 判据直接复用 isPmRoleRow（foreign-pm-row-identity 单：行身份对账——同 project
 * 的 registry PM 记录 + 行 label 等值，board-ledger-unify 单二同源），不重复实现；本域行（projectKey === 归属项目）恒 false（全列照旧）。
 */
export function isForeignPmRoleRow(
	r: { project?: string; label?: string },
	opts: { homeProject?: string; registryPath?: string },
): boolean {
	if (!r.project) return false;
	if (opts.homeProject && projectKey(r.project) === projectKey(opts.homeProject)) return false;
	return isPmRoleRow(r, opts.registryPath);
}

/**
 * 他会话管家 label→project 映射（wake-gate-source-unify 单⑤，2026-11-29）：
 * **一次** registry load 产出的引用形态——renderBoard / boardChangeKey 每次渲染
 * 只读一次 registry，行级判定消费本映射（isPmRoleRow 的 per-row openRegistry().load()
 * 病灶物理消灭：N 行渲染 = N 次全量读盘）。映射语义与 isPmRoleRow 行身份对账
 * 逐字同源：key = PM 记录 label，value = 该记录 project——isForeignPmRoleRowByLabels
 * 据此复算完全相同的判定（label 等值 + 同项目 projectKey 对账 + 本域排除）。
 * identity-key-unify 单（2026-12-05）：另产 sessionMap（sessionId→project）——
 * 行有 sessionId 时消费 sessionMap 主键对账（label 从属）；labelMap 保留为无 sid
 * 考古行回落。registry 不可读/测试无注入 → undefined = 不瘦身（保守渲染全列，fail-closed 同向）。
 * 纯函数（path 可注入测试）。
 */
export interface ForeignPmRoleMaps {
	/** 旧引用形态：label → project（无 sessionId 行的回落对账键）。 */
	labelMap: Map<string, string>;
	/** 主键形态：sessionId → project（sessionId 是身份唯一主键）。 */
	sessionMap: Map<string, string>;
}

export function foreignPmRoleMaps(opts: {
	homeProject?: string;
	registryPath?: string;
}): ForeignPmRoleMaps | undefined {
	if (opts.homeProject === undefined) return undefined; // 非 PM 域：不瘦身
	const effPath = opts.registryPath ?? (process.env["PI_TAB_ORCHESTRA_REGISTRY"] || (isTestEnv() ? undefined : registryPath()));
	if (!effPath) return undefined;
	try {
		const rows = openRegistry(effPath).load().filter((t) => !t.releasedAt);
		const labelMap = new Map<string, string>();
		const sessionMap = new Map<string, string>();
		for (const t of rows) {
			if (t.role !== "pm" || !t.label || !t.project) continue;
			if (opts.homeProject && projectKey(t.project) === projectKey(opts.homeProject)) continue; // 本域 PM 记录不瘦身
			labelMap.set(t.label, t.project);
			const sid = typeof t.sessionId === "string" ? t.sessionId.trim() : "";
			if (sid) sessionMap.set(sid, t.project);
		}
		return { labelMap, sessionMap };
	} catch {
		return undefined; // registry 失明：fail-closed 不瘦身
	}
}

/** 兼容面：旧 label→project 单映射消费点（内部直引 foreignPmRoleMaps）。 */
export function foreignPmRoleLabelMap(opts: {
	homeProject?: string;
	registryPath?: string;
}): Map<string, string> | undefined {
	return foreignPmRoleMaps(opts)?.labelMap;
}

/**
 * 行级瘦身判定（引用形态）：消费 foreignPmRoleLabelMap 的产物，判定与
 * isForeignPmRoleRow 逐字同源（label 等值 + 同项目对账 + 本域排除）；
 * 映射缺省（非 PM 域/registry 失明）= false 不瘦身。
 */
export function isForeignPmRoleRowByLabels(
	r: { project?: string; label?: string; registryLabel?: string; sessionId?: string | null },
	labelMap: Map<string, string> | undefined,
	homeProject?: string,
	sessionMap?: Map<string, string>,
): boolean {
	if (!labelMap || !r.project || !r.label) return false;
	if (homeProject !== undefined && projectKey(r.project) === projectKey(homeProject)) return false;
	// identity-key-unify 单（2026-12-05）：主键 = sessionId → project 对账；无 sid
	// 考古行回落 label 对账（registryLabel 优先，标签同源化漂移修复）。
	const sid = typeof r.sessionId === "string" ? r.sessionId.trim() : "";
	if (sid && sessionMap && sessionMap.size > 0) {
		const recProject = sessionMap.get(sid);
		// 无同 sessionId 的他会话 PM 记录 → 回落 label 对账（PM 记录可能缺 sessionId，
		// 与 isPmRoleRow 的两侧齐备才主键比对同口径；不因主键缺席而误排除）。
		if (recProject) return projectKey(r.project) === projectKey(recProject);
	}
	const recProject = labelMap.get(r.registryLabel ?? r.label);
	if (!recProject) return false; // 无同 label 的他会话 PM 记录：fail-closed
	return projectKey(r.project) === projectKey(recProject);
}

/**
 * 唤醒指纹行集作用域过滤（2026-11-23 三修⑤，「可见 ≠ 可打扰」纯函数）：
 * 判变注入只响应本会话血缘变化——PM 默认域 = 本会话派出行（originSessionId ===
 * 本会话会话 id）∨ 行项目 === 归属项目（projectByLabel 反查，basename 归一）；
 * 本会话自身行剔除（既有口径）；他项目工人/管家行不进指纹（看板可见但不唤醒）。
 * scope 缺省或非 pm 域 = 全量（steward/global 维持旧口径）。行 project 缺失且
 * 反查不到 = 不判血缘（保守不唤醒）。
 */
export function filterWakeRowsByScope<
	T extends { tab: string; sessionId?: string; project?: string; role?: string; originSessionId?: string },
>(
	rows: T[],
	opts: {
		scope?: BoardScope;
		ownSessionId?: string;
		/** label → 项目路径（registry 反查由调用方注入，纯函数不读盘）。 */
		projectByLabel?: Map<string, string>;
		/** registry 路径（测试注入；行身份回填 slug-collision 修复单）。 */
		registryPath?: string;
	},
): T[] {
	// 本会话行剔除是全城口径（P0 通用防线：自产 deliver 不算「有事发生」，不随域变）。
	const base = opts.ownSessionId ? rows.filter((t) => t.sessionId !== opts.ownSessionId) : rows;
	const scope = opts.scope;
	if (!scope || scope.kind !== "pm") return base;
	// guard-unify 腿 A 步骤③（切表）：判定改查门表 wake-worthy——关系经 rowRelation
	//（sameRepo 嵌套归一 + isSteward PM 行锚）；projectKey/projectByLabel 反查自此退出
	// 判定，行 project 随行携带（投影行 origin-retire 后已带 project 字段）。allow 列表
	// 无 SELF（可见≠可打扰：本会话自身行不进指纹，既有口径由上方 self 剔除承担）。
	const g = gate("wake-worthy");
	if (!g) throw new Error("gate table missing wake-worthy"); // 结构闸门保证可达
	const wiring = makeRelationWiring(
		{
			...(opts.ownSessionId ? { sessionId: opts.ownSessionId } : {}),
			project: scope.project,
			role: "pm",
		},
		productionFacts(), // OWN_WORKER 以投递台账为源（fail-closed 缺省）
		opts.registryPath,
	);
	return base.filter((t) => {
		// 行 project 反查链（registry 反查缺行时投影行自带 project 兑底，board.ts 同款）。
		const p = opts.projectByLabel?.get(t.tab) ?? t.project;
		const rel = rowRelation(wiring, { kind: "row", ...(t.sessionId ? { sessionId: t.sessionId } : {}), ...(p ? { project: p } : {}) });
		return g.allow.includes(rel);
	});
}

/**
 * 取数域过滤（纯函数）：只改取数域，不动行结构与渲染列。
 * PM 默认域 = 行 project === 归属项目（basename 归一；回归修复见 docs/DESIGN-final 对应拍板）。origin-retire
 * 单（2026-12-02）：出身支退役，归属是唯一判据。
 */
export function filterBoardRowsByScope<
	R extends {
		project?: string;
		originSessionId?: string;
		role?: "pm" | "worker";
		windowId?: string;
	},
>(
	rows: R[],
	opts: {
		scope: BoardScope;
		globalRequested?: boolean;
		callerSessionId?: string;
		/** registry 路径（测试注入；跨项目管家行按 windowId 查现势）。 */
		registryPath?: string;
	},
): ScopeFilterResult<R> {
	const { scope } = opts;
	if (scope.kind !== "pm" || opts.globalRequested) {
		return { rows, scope, narrowed: false };
	}
	const home = scope.project;
	// guard-unify 腿 A 步骤③（切表）：判定改查门表 board-visible——关系经 rowRelation
	//（sameRepo 嵌套归一 + isSteward PM 行锚），projectKey 自此退出判定（保留为显示
	// slug）。plusRowRule（管家人人可见 = 行属性）挂载 isPmRoleRow（sessionId 主键）。
	// 两处已修实证的对称面：① 枢纽根 PM ↔ code/ 工人行（sameRepo 归一，原 projectKey
	// basename 误杀）；② 他项目工人行（label 撞其 PM）不再误放——无 sessionId 行不得
	// 判 PM（isPmRoleRow label 回落支对活窗行不可达，同基线锁定口径一致 fail-closed）。
	const g = gate("board-visible");
	if (!g) throw new Error("gate table missing board-visible"); // 结构闸门（gates-closed）保证可达
	const wiring = makeRelationWiring(
		{
			...(opts.callerSessionId ? { sessionId: opts.callerSessionId } : {}),
			project: home,
			role: "pm",
		},
		productionFacts(), // OWN_WORKER 以投递台账为源（fail-closed 缺省）
		opts.registryPath,
	);
	const filtered = rows.filter((r) => {
		const rowAs = r as { sessionId?: string; project?: string; role?: string; sessionId0?: string };
		const rel = rowRelation(wiring, { kind: "row", ...(rowAs.sessionId ? { sessionId: rowAs.sessionId } : {}), ...(rowAs.project ? { project: rowAs.project } : {}) });
		if (g.allow.includes(rel)) return true;
		// 行属性规则：管家人人可见（行型属性，非调用者关系）——isPmRoleRow sessionId 主键。
		// 无 sessionId 行不得判 PM（identity-key-unify / 本单步骤③：isPmRoleRow 的 label
		// 回落支对活窗看板不可达——他项目工人行 label 撞名不因回落误放，fail-closed）。
		const rr = r as { sessionId?: string | null; role?: string };
		const sid = typeof rr.sessionId === "string" ? rr.sessionId.trim() : "";
		if (!sid) return false;
		if (rr.role === "pm") return true; // 行自带 role=pm（registry 现势字段随行 + sessionId 在场）
		return isPmRoleRow(r as never, opts.registryPath);
	});
	return { rows: filtered, scope, narrowed: true };
}

/**
 * 唤醒域严格化（2026-11-23 拍板重申，纯函数）：
 * a) PM 域异常信号集按域过滤——他项目来源的异常信号（anom:tabLabel）不得进指纹；
 *    判据同 filterWakeRowsByScope：信号 tab 项目 ∈ 本域归属，registry 失明
 *    （pByLabel undefined）→ 保守保留（不因治理面失明漏真异常）。
 * b) PM 域行键剔除提问贡献——提问投递（⚑ 来自他项目 PM 的提问）不走看板唤醒，
 *    他项目 ⚑ 1↔2 摆动不得翻转指纹；steward/none/global 维持原口径不变。
 */
export function filterAnomalyLabelsByScope(
	labels: Iterable<string>,
	scope: BoardScope & { kind: "pm" },
	pByLabel: Map<string, string> | undefined,
): Set<string> {
	if (!pByLabel) return new Set(labels); // registry 失明：保守不过滤
	const home = projectKey(scope.project);
	const out = new Set<string>();
	for (const lb of labels) {
		const p = pByLabel.get(lb);
		if (p && projectKey(p) === home) out.add(lb);
	}
	return out;
}

export function wakeRowKey(
	t: {
		tab: string;
		phase: string;
		deliverCount: number;
		unacked?: Iterable<{ kind: string; manual?: boolean }> | Map<string, { kind: string; manual?: boolean }>;
		/** ⑤ 归属判据（可选注入）：行项目（basename 归一比较）与行角色。 */
		project?: string;
		role?: "pm" | "worker";
	},
	scope?: BoardScope,
	opts?: { homeProject?: string; callerSessionId?: string },
): string {
	if (scope?.kind === "pm") {
		// ⑤ 他项目管家行不唤醒（2026-11-26 唤醒触发面收紧单）：跨项目管家行可见
		//（2026-11-22 拍板）但可见≠可打扰——他项目 PM行的相位/欠账变化不进指纹。
		// 判据复用归属口径（filterBoardRowsByScope 同款 projectKey 归一）：行 project
		// ∈ 本域（origin-retire 单：出身支退役，归属唯一判据）。
		// 行照渲染（渲染面不动），只剔指纹贡献；血缘信息缺失（无 project 无 origin）
		// 保守不剔除（不因治理面失明漏真变化）。
		const home = opts?.homeProject;
		// origin-retire 单（2026-12-02）：归属唯一判据 = project 匹配（出身支退役）。
		const bloodKnown = Boolean(t.project && home);
		const inHomeBlood = Boolean(home && t.project && projectKey(t.project) === projectKey(home));
		if (t.role === "pm" && bloodKnown && !inHomeBlood) return "";
		// PM 域行键完全剥离提问维度：d{非提问未处置数}——提问投递与 ⚑ ack 摆动
		// （1↔2）都不翻转指纹（提问是 route/投递通道的事，不走看板唤醒）；
		// 本域工人结论投递/处置/相位变化照常翻转。
		// 件三（board-ledger-unify）：manual 投递不同指纹（人工对话驱动的回复
		// 不是任务交付，「人已看过自己的对话」不算世界变化）。
		const vals = t.unacked instanceof Map ? [...t.unacked.values()] : [...(t.unacked ?? [])];
		const n = vals.filter((d) => d.kind !== "提问" && !d.manual).length;return `${t.tab}|${t.phase}|d${n}`;
	}
	return `${t.tab}|${t.phase}|d${t.deliverCount}`;
}
