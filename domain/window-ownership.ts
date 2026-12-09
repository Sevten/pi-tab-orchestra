/**
 * window-ownership — 窗口↔会话归属模型（单一真源；identity-key-closure 单，
 * 2026-12-08：sessionId 是身份唯一主键，label/tab 字符串全部从属显示属性）。
 *
 * 拍板沿革（2026-11-24 归属判定重构单两条）：
 * ① 「实际打开的窗口与看板机械地必须一致——开一个工人/指定 PM 必定增行，关闭必定减行」；
 * ② 「不打历史补丁，彻底重构，结构最清晰」。
 * identity-key-closure 单（2026-12-05 拍板贯彻补完）：判定键全面 sessionId 化——
 * 窗口映射按 sessionId 建（registry 行 sessionId ⨝ 行物理窗键），判活按 sessionId，
 * T 号按 sessionId 取。双 label 同一 session 只产一行、判一次。
 *
 * 本模块 = 唯一的「tmux 实窗集 + registry 行集 → 归属模型」装配器（纯函数）+
 * 判定/取数出口。tmux list-windows 只取活窗 id 集——绝不解析窗名。
 *
 * 红线：纯函数、零 LLM、零 IO（tmux/registry/快照由调用方读好注入）；
 * registry 状态目录格式零变更（老 tab 进程在跑）。
 */
import type { WindowInfo } from "../core/tab-env.ts";
import { sessionIdFromSessionFile } from "./snapshot.ts";
import {
	ownershipVerdict,
	type FreshContext,
	type OwnershipVerdict,
	type WindowIdBySessionId,
} from "./reconcile-core.ts";

/** registry 行的归属模型所需最小投影（TabRecord 兼容）。 */
export interface OwnershipRegistryRow {
	label: string;
	windowId: string;
	/** 行会话 id（判定键）；老行缺 = sessionFile uuid 段派生，两者皆缺 = 不进映射。 */
	sessionId?: string;
	sessionFile?: string;
	/** T 序号（tab-id 单 2026-11-30）：行尚无号（惰性待发）→ 缺省。 */
	tabId?: string;
}

/** 行的判定键 sessionId（sessionId 显式优先，sessionFile 派生兜底；皆缺 = undefined）。 */
export function rowSessionIdOf(row: { sessionId?: string; sessionFile?: string }): string | undefined {
	const sid = typeof row.sessionId === "string" ? row.sessionId.trim() : "";
	if (sid) return sid;
	if (typeof row.sessionFile === "string" && row.sessionFile) {
		const derived = sessionIdFromSessionFile(row.sessionFile);
		if (derived) return derived;
	}
	return undefined;
}

/**
 * 归属模型：一次装配，处处取数。
 * - windowIdBySessionId / aliveWindowIds / fresh：存活判定三件套（ownershipVerdict
 *   入参，与 reconcile GC / watchdog / 渲染归属标注同函数同口径，不漂移）；
 * - selfWindow：本会话窗（TMUX_PANE 自证）。本会话窗可能无 registry 行（origin），
 *   但它属于本会话归属窗集合；序号列经 ownershipSelfWindowIndex 呈现。
 */
export interface WindowOwnershipModel {
	/** tmux 是否可用；false → 保守（不做归属判定，映射为空）。 */
	available: boolean;
	/** sessionId → tmux windowId：存活判定三件套之一（不含本会话窗）。 */
	windowIdBySessionId: WindowIdBySessionId;
	/** sessionId → T 序号（tab-id 单 2026-11-30）：序号列取数源；行无号如实缺（渲染显「—」）。 */
	tabIdBySessionId: Map<string, string>;
	aliveWindowIds: Set<string>;
	fresh?: FreshContext;
	selfWindow?: { windowId: string; index: number };
}

/** 快照新鲜会话集（第二判定路径的「会话近期有活动」半边）。 */
export interface OwnershipModelInput {
	/** tmux list-windows 全量（含 dead；本模块过滤）。 */
	windows: WindowInfo[];
	/** registry 行集（取 sessionId/windowId/tabId；label 仅展示别名不进判定）。 */
	registryRows: OwnershipRegistryRow[];
	/** 本进程 TMUX_PANE（undefined = 非 tmux）。 */
	selfPane?: string;
	/** 快照新鲜 sessionId 集（调用方扫快照注入）。 */
	freshSessions?: Set<string>;
}

/** 归属模型装配（唯一装配器）：本会话窗 = selfPane 所在窗；映射只含 registry 行 + 本会话窗序号。 */
export function buildOwnershipModel(input: OwnershipModelInput): WindowOwnershipModel {
	const wins = input.windows.filter((w) => !w.dead);
	const selfWin = input.selfPane ? wins.find((w) => w.paneId === input.selfPane) : undefined;
	const windowIdBySessionId = new Map<string, string>();
	const tabIdBySessionId = new Map<string, string>();
	for (const t of input.registryRows) {
		const sid = rowSessionIdOf(t);
		if (!sid || !t.windowId) continue;
		// 同 sessionId 双行（双 label 病灶）：先到先得——同会话只会有一扇窗（单写者
		// 不变量），第二行是陈旧登记，不覆盖现势映射。
		if (!windowIdBySessionId.has(sid)) windowIdBySessionId.set(sid, t.windowId);
		if (typeof t.tabId === "string" && /^T\d+$/.test(t.tabId) && !tabIdBySessionId.has(sid)) {
			tabIdBySessionId.set(sid, t.tabId);
		}
	}
	return {
		available: true,
		windowIdBySessionId,
		tabIdBySessionId,
		aliveWindowIds: new Set(wins.map((w) => w.windowId)),
		fresh: { freshSessions: input.freshSessions ?? new Set() },
		...(selfWin ? { selfWindow: { windowId: selfWin.windowId, index: selfWin.index } } : {}),
	};
}

/** tmux 不可用时的保守模型（映射为空；消费方按 available=false 保守跳过判定）。 */
export function emptyOwnershipModel(): WindowOwnershipModel {
	return { available: false, windowIdBySessionId: new Map(), tabIdBySessionId: new Map(), aliveWindowIds: new Set() };
}

/** Liveness (model exit): delegates to ownershipVerdict (U1: the pid primitive); one function everywhere. */
export function verdictOf(m: WindowOwnershipModel, sessionId: string | undefined): OwnershipVerdict {
	return ownershipVerdict(sessionId, m.windowIdBySessionId, m.aliveWindowIds, m.fresh);
}

/** Row alive (model exit): the four-step check passed. */
export function isSessionAliveIn(m: WindowOwnershipModel, sessionId: string | undefined): boolean {
	return verdictOf(m, sessionId) === "alive";
}

/**
 * 本会话归属窗集合（核对口径，拍板① + 2026-11-26 取数面归一单④）：本会话窗 +
 * registry 行持有的存活窗；**本会话窗有 registry 行时只计一次**（单行化后本会话行
 * 即 registry 行，双计是旧失平误报的根因）。
 * 他项目窗、用户自开的无主窗**不进**本会话核对——机械一致只在「本会话可归属」域内判定。
 * 输入 = 归属模型 + 活窗区行的判定键 sessionId 集（行集过滤由调用方完成）。
 * 本会话窗自证在场（不需要行）；registry 窗须窗口存活（消亡窗由 GC 减行，核对如实失平）。
 */
export function selfOwnedWindowCount(m: WindowOwnershipModel, sessionIds: readonly (string | undefined)[]): number {
	if (!m.available) return 0;
	let n = 0;
	// registry 行窗：行 sessionId 的窗在册且窗口存活（按行数计，不是按窗数）。
	for (const sid of sessionIds) {
		if (!sid) continue;
		const wid = m.windowIdBySessionId.get(sid);
		if (wid && m.aliveWindowIds.has(wid) && wid !== m.selfWindow?.windowId) n++;
	}
	// 本会话窗自证：存活即计（无论有无行）；有 registry 行时上面已跳过同窗行，不双计
	if (m.selfWindow && m.aliveWindowIds.has(m.selfWindow.windowId)) n++;
	return n;
}
