/**
 * board-scope — 看板作用域分档（2026-11-21 BACKLOG「看板作用域——PM 席默认本项目」拍板）。
 *
 * 口径（席位模型坍缩·阶段一 2026-11-25；复用既有机械面，勿重造）：
 * - 席位判定：registry 单字段 seat 现势（resolveSeat，缺省 worker）——
 *   registry 会话归属命中（sessionHomeProject）+ seat=pm → PM 席；
 *   派遣形态在身（tabMarkerPresent=dispatchedForm）→ tab（普通 tab，红线：看板不变）；
 *   steward 席不再由「无席记录 + 无 enter 面包屑」推断（启发式已删）——调用方
 *   按项目归属显式传入 isStewardHome；其余 → none（不过滤，维持现状）。
 * - 取数域：PM 默认域 = 本席血缘（行 project === 席项目（basename 归一，@103 回归
 *   修复）∨ 行 originSessionId === 本席会话 id，history-lineage 同款两条血缘判据
 *   的看板取数侧投影）；steward/none = 全量；
 *   tab = 不过滤（既有 dispatch project 过滤在下游不变）。
 * - 显式开关：tab_board 参数 scope="global" 或 env PI_PPS_BOARD_SCOPE=global——PM 显式
 *   看全量（steward 席默认全局，豁免不泛滥口径同 @80 单）。
 * - 全局水位一行：PM 视图末行跨项目聚合计数（只计数不含他项目行明细），board-core
 *   （全局水位行已退役——2026-11-24 拍板；收窄域不再附带他项目计数行）。
 *
 * 红线：纯函数、零 LLM、零写路径；不判唤醒、不碰 watchdog；registry 格式零变更。
 */
import { sessionHomeProject } from "./convocation.ts";
import { openRegistry, registryPath } from "./registry.ts";
import { projectKey } from "./project-key.ts";
import { isTestEnv } from "../core/test-guard.ts";

const strip = (p: string): string => p.replace(/[\\/]+$/, "") || "/";

/** 项目键归一：绝对路径与 basename 视为同一键（@103 回归修复，2026-11-22）。
 *  病灶：看板行的 project 是 basename（快照/事件侧写入口径），席项目是绝对路径
 *  （registry home）——精确等价比较恒 false，PM 域收窄把本席派出行全滤掉（活窗 0）。
 *  键 = 末段 basename；两侧同键即同项目。 */
// projectKey 迁至 domain/project-key.ts（假唤醒修复单 C：projection.ts fold 侧
// 复用同一归一判据识别本席 origin，禁止第二处 basename 拼装漂移）。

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
	/** 大管家显式化（阶段一④）：调用方按项目归属判定的本席是否 steward 项目 PM 席。 */
	isStewardHome?: boolean;
	registryRows: ScopeRegistryRow[];
	callerSessionId?: string;
	cwd?: string;
}

/**
 * 看板作用域分档（纯函数）。判定顺序与 callerSeat 同构（席位模型坍缩·阶段一）：
 * ⓪ registry 本席记录 seat=pm → PM 席（优先于派遣标记：PM 席供给标记在身是
 *    合法形态——标记只证「曾被派遣」，不证「现为工人」）；
 * ① 派遣标记在身（且非 PM 席）→ worker（普通 tab，红线不动）；
 * ② registry 会话归属命中（seat 缺省 worker）→ worker（不过滤）；
 * ③ 大管家显式化：isStewardHome（项目归属机械推出，steward 项目 PM 席）→
 *    steward 席（全局）；无席记录 + 无 enter 指针的旧推断已删除；
 * ④ 其余 → none（不过滤，维持现状）。
 */
export function resolveBoardScope(input: ResolveBoardScopeInput): BoardScope {
	const home = sessionHomeProject(input.registryRows as never, input.callerSessionId);
	const rec = home
		? input.registryRows.find((r) => !r.releasedAt && projectKey(r.project) === projectKey(home))
		: undefined;
	if (rec?.seat === "pm") return { kind: "pm", project: home! };
	if (input.tabMarkerPresent) {
		return { kind: "worker", ...(input.cwd ? { project: strip(input.cwd) } : {}) };
	}
	if (home) return { kind: "worker", project: home };
	if (input.isStewardHome) return { kind: "steward" };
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
 * 跨项目管家行可见（席位模型坍缩·阶段一⑤，2026-11-25；board-ledger-unify 单二
 * 2026-11-29 重写；foreign-pm-row-identity 单 2026-11-29 行身份对账重写）：
 * 域收窄（PM 默认域）时，他项目**管家席**行放行单行；工人行一律滤除。
 * 判据 = **行身份对账**（foreign-pm-row-identity 单）：先在同 project 的
 * registry 现势记录里找 seat=pm 那条（单一 project 键，projectKey 归一比较），
 * 再断言**本行就是该记录**——行 label 与 registry 记录 label 逐字符等值
 * （显示面 displayLabelFix 已把行 label 翻译为 registry 现势名，同源成立；
 * identity 列 @N 不参与）。任一环节对不上：行 project/label 缺失、registry
 * 失明、无 PM 记录、label 不等 → fail-closed 不放行，无任何兜底链（用户已否）。
 * 旧口径「项目有 PM 席即整项目放行」丢行身份，致同项目工人行（@13/@77）泄漏
 * 上看板——本判据修复。纯函数（path 可注入测试）。
 */
export function isPmSeatRow(
	r: { project?: string; label?: string; registryLabel?: string },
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
		const pmRec = sameProject.find((t) => t.seat === "pm");
		if (!pmRec) return false; // 该项目无 PM 席记录：fail-closed
		// 行身份对账：本行必须就是那条 PM 席记录（label 等值，@N 不参与）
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
	/** 大管家显式化（阶段一④）：本席是否 steward 项目 PM 席（项目归属机械推出）。 */
	isStewardHome?: boolean;
	registryRows: ScopeRegistryRow[];
	callerSessionId?: string;
	cwd?: string;
	/** 显式全局开关（tab_board 参数 scope="global" / env / --scope-global 归一后传入）。 */
	globalRequested?: boolean;
	/** registry 路径（测试注入；isPmSeatRow 按 windowId 查现势用）。 */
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
		seat?: "pm" | "worker";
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
 * 跨项目管家行瘦身判据（pm-row-minimal 单，2026-11-29）：本域管家席行（@0 自席）
 * 之外、经 filterBoardRowsByScope 放行的他席管家席行，渲染为极简单行——只保留
 * 「活着没有」（身份/标签/席标/状态），工作列（任务/待处置/最后回复/轮数/时长/
 * ctx/⚑/未读）全去：他席的待处置/最后回复/对话轮数是他席工作现场信息，对本席
 * 只有噪音价值；跨项目协作走 route/回执邮件，不走看板行。
 * 判据直接复用 isPmSeatRow（foreign-pm-row-identity 单：行身份对账——同 project
 * 的 registry PM 记录 + 行 label 等值，board-ledger-unify 单二同源），不重复实现；本域行（projectKey === 席项目）恒 false（全列照旧）。
 */
export function isForeignPmSeatRow(
	r: { project?: string; label?: string },
	opts: { homeProject?: string; registryPath?: string },
): boolean {
	if (!r.project) return false;
	if (opts.homeProject && projectKey(r.project) === projectKey(opts.homeProject)) return false;
	return isPmSeatRow(r, opts.registryPath);
}

/**
 * 他席管家席 label→project 映射（wake-gate-source-unify 单⑤，2026-11-29）：
 * **一次** registry load 产出的引用形态——renderBoard / boardChangeKey 每次渲染
 * 只读一次 registry，行级判定消费本映射（isPmSeatRow 的 per-row openRegistry().load()
 * 病灶物理消灭：N 行渲染 = N 次全量读盘）。映射语义与 isPmSeatRow 行身份对账
 * 逐字同源：key = PM 记录 label，value = 该记录 project——isForeignPmSeatRowByLabels
 * 据此复算完全相同的判定（label 等值 + 同项目 projectKey 对账 + 本域排除）。
 * registry 不可读/测试无注入 → undefined = 不瘦身（保守渲染全列，fail-closed 同向）。
 * 纯函数（path 可注入测试）。
 */
export function foreignPmSeatLabelMap(opts: {
	homeProject?: string;
	registryPath?: string;
}): Map<string, string> | undefined {
	if (opts.homeProject === undefined) return undefined; // 非 PM 域：不瘦身
	const effPath = opts.registryPath ?? (process.env["PI_TAB_ORCHESTRA_REGISTRY"] || (isTestEnv() ? undefined : registryPath()));
	if (!effPath) return undefined;
	try {
		const rows = openRegistry(effPath).load().filter((t) => !t.releasedAt);
		const out = new Map<string, string>();
		for (const t of rows) {
			if (t.seat !== "pm" || !t.label || !t.project) continue;
			if (opts.homeProject && projectKey(t.project) === projectKey(opts.homeProject)) continue; // 本域 PM 记录不瘦身
			out.set(t.label, t.project);
		}
		return out;
	} catch {
		return undefined; // registry 失明：fail-closed 不瘦身
	}
}

/**
 * 行级瘦身判定（引用形态）：消费 foreignPmSeatLabelMap 的产物，判定与
 * isForeignPmSeatRow 逐字同源（label 等值 + 同项目对账 + 本域排除）；
 * 映射缺省（非 PM 域/registry 失明）= false 不瘦身。
 */
export function isForeignPmSeatRowByLabels(
	r: { project?: string; label?: string; registryLabel?: string },
	labelMap: Map<string, string> | undefined,
	homeProject?: string,
): boolean {
	if (!labelMap || !r.project || !r.label) return false;
	// 对账键同 isPmSeatRow：registryLabel 优先（标签同源化漂移修复），缺省行 label。
	const recProject = labelMap.get(r.registryLabel ?? r.label);
	if (!recProject) return false; // 无同 label 的他席 PM 记录：fail-closed
	if (homeProject !== undefined && projectKey(r.project) === projectKey(homeProject)) return false;
	return projectKey(r.project) === projectKey(recProject);
}

/**
 * 唤醒指纹行集作用域过滤（2026-11-23 三修⑤，「可见 ≠ 可打扰」纯函数）：
 * 判变注入只响应本席血缘变化——PM 默认域 = 本席派出行（originSessionId ===
 * 本席会话 id）∨ 行项目 === 席项目（projectByLabel 反查，basename 归一）；
 * 本席自身行剔除（既有口径）；他项目工人/管家行不进指纹（看板可见但不唤醒）。
 * scope 缺省或非 pm 域 = 全量（steward/global 维持旧口径）。行 project 缺失且
 * 反查不到 = 不判血缘（保守不唤醒）。
 */
export function filterWakeRowsByScope<
	T extends { tab: string; sessionId?: string; originSessionId?: string },
>(
	rows: T[],
	opts: {
		scope?: BoardScope;
		ownSessionId?: string;
		/** label → 项目路径（registry 反查由调用方注入，纯函数不读盘）。 */
		projectByLabel?: Map<string, string>;
	},
): T[] {
	// 本席行剔除是全城口径（P0 通用防线：自产 deliver 不算「有事发生」，不随域变）。
	const base = opts.ownSessionId ? rows.filter((t) => t.sessionId !== opts.ownSessionId) : rows;
	const scope = opts.scope;
	if (!scope || scope.kind !== "pm") return base;
	const home = projectKey(scope.project);
	return base.filter((t) => {
		if (opts.ownSessionId && t.originSessionId === opts.ownSessionId) return true; // 本席派出
		const p = opts.projectByLabel?.get(t.tab);
		return p ? projectKey(p) === home : false;
	});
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
	// 行项目匹配（@103 回归修复）：basename 归一后比较——行 project 是 basename
	//（快照/事件侧口径），席项目是绝对路径，精确等价恒 false 曾致活窗 0。
	// 跨项目管家行可见（2026-11-22）：他项目管家席行放行单行（工人行仍滤除）。
	const filtered = rows.filter(
		(r) =>
			(r.project ? projectKey(r.project) === projectKey(home) : false) ||
			(opts.callerSessionId ? r.originSessionId === opts.callerSessionId : false) ||
			isPmSeatRow(r, opts.registryPath),
	);
	return { rows: filtered, scope, narrowed: true };
}

/**
 * 唤醒域严格化（2026-11-23 拍板重申，纯函数）：
 * a) PM 域异常信号集按域过滤——他项目来源的异常信号（anom:tabLabel）不得进指纹；
 *    判据同 filterWakeRowsByScope：信号 tab 项目 ∈ 本域血缘，registry 失明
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
		/** ⑤ 血缘判据（可选注入）：行项目（basename 归一比较）与行席位。 */
		project?: string;
		seat?: "pm" | "worker";
		/** ⑤ 血缘判据（可选注入）：行契约 origin（本席派出即本域）。 */
		originSessionId?: string;
	},
	scope?: BoardScope,
	opts?: { homeProject?: string; callerSessionId?: string },
): string {
	if (scope?.kind === "pm") {
		// ⑤ 他项目管家行不唤醒（2026-11-26 唤醒触发面收紧单）：跨项目管家行可见
		//（2026-11-22 拍板）但可见≠可打扰——他项目 PM 席行的相位/欠账变化不进指纹。
		// 判据复用血缘口径（filterBoardRowsByScope 同款 projectKey 归一）：行 project
		// ∈ 本域 ∨ 行 originSessionId = 本席会话 id（本席 seat:"pm" 建席的产出）。
		// 行照渲染（渲染面不动），只剔指纹贡献；血缘信息缺失（无 project 无 origin）
		// 保守不剔除（不因治理面失明漏真变化）。
		const home = opts?.homeProject;
		const bloodKnown = (t.project && home) || (t.originSessionId && opts?.callerSessionId);
		const inHomeBlood =
			(home && t.project && projectKey(t.project) === projectKey(home)) ||
			(opts?.callerSessionId && t.originSessionId === opts.callerSessionId);
		if (t.seat === "pm" && bloodKnown && !inHomeBlood) return "";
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
