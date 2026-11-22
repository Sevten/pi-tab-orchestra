/**
 * board-scope — 看板作用域分档（2026-11-21 BACKLOG「看板作用域——PM 席默认本项目」拍板）。
 *
 * 口径（复用既有机械面，勿重造）：
 * - 席位判定：callerSeat（domain/convocation.ts）同款——registry 会话归属命中
 *   （sessionHomeProject）+ resolveSeat（显式 > 钉座；启发式不参与裁决，不虚判 PM）
 *   → PM 席；派遣形态在身（tabMarkerPresent=dispatchedForm，身份单账本迁移后仍
 *   保留布尔入参）→ tab（普通 tab，红线：看板不变）；
 *   无席记录 + 无 enter 面包屑 → steward 席（isStewardLens 现口径，board/steward-card.ts）；
 *   其余 → none（不过滤，维持现状）。
 * - 取数域：PM 默认域 = 本席血缘（行 project === 席项目（basename 归一，@103 回归
 *   修复）∨ 行 originSessionId === 本席会话 id，history-lineage 同款两条血缘判据
 *   的看板取数侧投影）；steward/none = 全量；
 *   tab = 不过滤（既有 dispatch project 过滤在下游不变）。
 * - 显式开关：tab_board 参数 scope="global" 或 env PI_PPS_BOARD_SCOPE=global——PM 显式
 *   看全量（steward 席默认全局，豁免不泛滥口径同 @80 单）。
 * - 全局水位一行：PM 视图末行跨项目聚合计数（只计数不含他项目行明细），board-core
 *   globalCountsLine 提供；本仓持有一行提示（域被收窄时）随尾行注入。
 *
 * 红线：纯函数、零 LLM、零写路径；不判唤醒、不碰 watchdog；registry 格式零变更。
 */
import { sessionHomeProject } from "./convocation.ts";
import { resolveSeat } from "./ownership.ts";

const strip = (p: string): string => p.replace(/[\\/]+$/, "") || "/";

/** 项目键归一：绝对路径与 basename 视为同一键（@103 回归修复，2026-11-22）。
 *  病灶：看板行的 project 是 basename（快照/事件侧写入口径），席项目是绝对路径
 *  （registry home）——精确等价比较恒 false，PM 域收窄把本席派出行全滤掉（活窗 0）。
 *  键 = 末段 basename；两侧同键即同项目。 */
const projectKey = (p: string): string => strip(p).split(/[\\/]/).pop() ?? strip(p);

/** 显式全局开关 env 键（tab_board 参数 scope="global" 之外的逃生口）。 */
export const BOARD_SCOPE_ENV_VAR = "PI_PPS_BOARD_SCOPE";

/** registry 行的只读投影（席位判定所需子集；TabRecord 兼容）。 */
export interface ScopeRegistryRow {
	windowId: string;
	label: string;
	project: string;
	/** 本窗会话 id（attached/auto-adopted 记录有；sessionHomeProject 归属匹配用）。 */
	sessionId?: string;
	originSessionId?: string;
	seat?: "pm" | "worker";
	seatExplicit?: "pm" | "worker";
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
	/** enter 面包屑回溯（resolveStewardRef 结果；null = 无指针 = 大管家镜头判据）。 */
	stewardRef: unknown;
	registryRows: ScopeRegistryRow[];
	callerSessionId?: string;
	cwd?: string;
}

/**
 * 看板作用域分档（纯函数）。判定顺序与 callerSeat 同构：
 * ⓪ registry 本席记录显席/钉座 pm → PM 席（优先于派遣标记：PM 席经 tab_spawn
 *    seat:"pm" 供给时 env 标记在身是合法形态——标记只证「曾被派遣」，不证
 *    「现为工人」；2026-11-22 实证：PM 席标记未清致推送卡恒全量）；
 * ① 派遣标记在身（且非 PM 席）→ worker（普通 tab，红线不动）；
 * ② registry 会话归属命中 + 显席/钉座 worker → worker（罕见：无标记的显式
 *    工人席，也不过滤）；命中但席位来源不可靠 → none（启发式来源不裁决，
 *    保守不过滤，不虚判 PM 域）；
 * ③ 无席记录 + 无 enter 指针 → steward 席（全局）；
 * ④ 其余 → none（不过滤，维持现状）。
 */
export function resolveBoardScope(input: ResolveBoardScopeInput): BoardScope {
	const home = sessionHomeProject(input.registryRows as never, input.callerSessionId);
	const rec = home
		? input.registryRows.find((r) => !r.releasedAt && projectKey(r.project) === projectKey(home))
		: undefined;
	const seat = rec ? resolveSeat(rec) : undefined;
	const reliable = Boolean(rec?.seatExplicit || rec?.seat);
	if (reliable && seat?.seat === "pm") return { kind: "pm", project: home! };
	if (input.tabMarkerPresent) {
		return { kind: "worker", ...(input.cwd ? { project: strip(input.cwd) } : {}) };
	}
	if (home) {
		if (reliable && seat?.seat === "worker") return { kind: "worker", project: home };
		return { kind: "none" }; // 启发式来源不裁决：保守不过滤（不虚判 PM 域）
	}
	if (input.stewardRef === null) return { kind: "steward" };
	return { kind: "none" };
}

/** 显式全局开关（tab_board 参数优先，env 兜底；steward 席本就全局，无需声明）。 */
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
 * 跨项目管家行可见（2026-11-22 拍板，d953bcc 条目③）：域收窄（PM 默认域）时，
 * 他项目**管家席**行放行单行（相位/欠账/活债可见，A 管家 route B 前可判 B
 * 是否空闲——「看见≠介入」，工人明细行仍滤除保持零污染）。管家席判定 = registry
 * seat 字段（显席 > 钉座）：行集两种形状都认——TabRecord 原生 seat/seatExplicit、
 * 看板行集经 annotate 步骤合并的 registrySeat{seat,source}（source=heuristic 不算
 * 管家席，不虚判）。纯函数。
 */
export function isPmSeatRow(
	r: { seat?: "pm" | "worker"; seatExplicit?: "pm" | "worker"; registrySeat?: { seat?: "pm" | "worker"; source?: string } },
): boolean {
	if ((r.seatExplicit ?? r.seat) === "pm") return true;
	return r.registrySeat?.seat === "pm" && r.registrySeat.source !== "heuristic";
}

/**
 * 取数域过滤（纯函数）：只改取数域，不动行结构与渲染列。
 * PM 默认域 = 本席血缘：行 project === 席项目（basename 归一；@103 回归修复）∨ 行
 * originSessionId === 本席会话 id（history-lineage ①②判据的取数侧投影）。
 */
export function filterBoardRowsByScope<
	R extends {
		project?: string;
		originSessionId?: string;
		seat?: "pm" | "worker";
		seatExplicit?: "pm" | "worker";
		registrySeat?: { seat?: "pm" | "worker"; source?: string };
	},
>(
	rows: R[],
	opts: {
		scope: BoardScope;
		globalRequested?: boolean;
		callerSessionId?: string;
	},
): ScopeFilterResult<R> {
	const { scope } = opts;
	if (scope.kind !== "pm" || opts.globalRequested) {
		return { rows, scope, narrowed: false };
	}
	const home = scope.project;
	// 行项目匹配（@103 回归修复）：basename 归一后比较——行 project 是 basename
	//（快照/事件侧口径），席项目是绝对路径，精确等价恒 false 曾致活窗 0。
	// 跨项目管家行可见（2026-11-22）：他项目管家席行放行单行（工人行仍滤除）。
	const filtered = rows.filter(
		(r) =>
			(r.project ? projectKey(r.project) === projectKey(home) : false) ||
			(opts.callerSessionId ? r.originSessionId === opts.callerSessionId : false) ||
			isPmSeatRow(r),
	);
	return { rows: filtered, scope, narrowed: true };
}
