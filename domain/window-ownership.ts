/**
 * window-ownership — 窗口↔行归属模型（单一真源，2026-11-24 归属判定重构单）。
 *
 * 用户拍板（两条）：
 * ① 「实际打开的窗口与看板机械地必须一致——开一个工人/指定 PM 必定增行，关闭必定减行」；
 * ② 「不打历史补丁，彻底重构，结构最清晰」。
 *
 * 重构前的病灶（死因存档）：
 * - 归属判定散落四处、四遍装配同一套（label→windowId / 存活 windowId / legacy）：
 *   board.ts refreshOwnershipContext、reconcile.ts reconcileLedgers、
 *   gc-snapshots.ts planSnapshotGc 接线、watchdog.ts fetchAlive——键与判定各自手拼，
 *   序号列还经历过 windowId→label 反查补丁（键不一致：渲染按 label 取数，
 *   装配曾按 windowId 建 Map，序号列恒「—」）。
 * - 核对口径污染：OwnershipSummary.window 数的是「窗口持有的行数」，而
 *   `活窗区 ≠ tmux 全服务器窗数` 的旧对比把无归属关系的外部窗（他项目、用户自开）
 *   拉进本会话核对，0≠6 式假失平。
 *
 * 本模块 = 唯一的「tmux 实窗集 + registry 行集 → 归属模型」装配器（纯函数）+
 * 判定/取数出口。消费方（渲染行区、序号列、存活核对、watchdog、GC、reconcile）
 * 一律经模型取数，不再各自手拼映射；外部窗不进模型映射，不进本会话核对。
 *
 * 红线：纯函数、零 LLM、零 IO（tmux/registry/快照由调用方读好注入）、
 * registry 状态目录格式零变更（老 tab 进程在跑）。
 */
import type { WindowInfo } from "../core/tab-env.ts";
import {
	ownershipVerdict,
	type LegacyAliveContext,
	type OwnershipVerdict,
	type WindowIdByLabel,
} from "./reconcile-core.ts";

/** registry 行的归属模型所需最小投影（TabRecord 兼容）。 */
export interface OwnershipRegistryRow {
	label: string;
	windowId: string;
	/** T 序号（tab-id 单 2026-11-30）：行尚无号（惰性待发）→ 缺省。 */
	tabId?: string;
}

/**
 * 归属模型：一次装配，处处取数。
 * - windowIdByLabel / aliveWindowIds / legacy：存活判定三件套（ownershipVerdict 入参，
 *   与 reconcile GC / watchdog / 渲染归属标注同函数同口径，不漂移）；
 * - windowIdByLabel：label → tmux windowId（存活判定三件套之一；tmux 协议层实现
 *   细节，不外露）；
 * - selfWindow：本会话窗（TMUX_PANE 自证）。本会话窗可能无 registry 行（origin），
 *   但它属于本会话归属窗集合；序号列经 ownershipSelfWindowIndex 呈现。
 */
export interface WindowOwnershipModel {
	/** tmux 是否可用；false → 保守（不做归属判定，映射为空）。 */
	available: boolean;
	/** label → tmux windowId：存活判定三件套之一（不含本会话窗——本会话窗无 registry 行
	 *  时序号列如实留缺）。 */
	windowIdByLabel: WindowIdByLabel;
	/** label → T 序号（tab-id 单 2026-11-30）：序号列取数源；行无号如实缺（渲染显「—」）。 */
	tabIdByLabel: Map<string, string>;
	aliveWindowIds: Set<string>;
	legacy?: LegacyAliveContext;
	selfWindow?: { windowId: string; index: number };
}

/** 快照新鲜 label 集（legacy 第二判定路径的「会话近期有活动」半边）。 */
export interface OwnershipModelInput {
	/** tmux list-windows 全量（含 dead；本模块过滤）。 */
	windows: WindowInfo[];
	/** registry 行集（只取 label/windowId）。 */
	registryRows: OwnershipRegistryRow[];
	/** 本进程 TMUX_PANE（undefined = 非 tmux）。 */
	selfPane?: string;
	/** legacy 新鲜 label 集（调用方扫快照注入）。 */
	freshLabels?: Set<string>;
}

/** 归属模型装配（唯一装配器）：本会话窗 = selfPane 所在窗；映射只含 registry 行 + 本会话窗序号。 */
export function buildOwnershipModel(input: OwnershipModelInput): WindowOwnershipModel {
	const wins = input.windows.filter((w) => !w.dead);
	const selfWin = input.selfPane ? wins.find((w) => w.paneId === input.selfPane) : undefined;
	return {
		available: true,
		windowIdByLabel: new Map(input.registryRows.map((t) => [t.label, t.windowId])),
		tabIdByLabel: new Map(
			input.registryRows.flatMap((t) => (typeof t.tabId === "string" ? [[t.label, t.tabId] as const] : [])),
		),
		aliveWindowIds: new Set(wins.map((w) => w.windowId)),
		legacy: { windowNames: new Set(wins.map((w) => w.name)), freshLabels: input.freshLabels ?? new Set() },
		...(selfWin ? { selfWindow: { windowId: selfWin.windowId, index: selfWin.index } } : {}),
	};
}

/** tmux 不可用时的保守模型（映射为空；消费方按 available=false 保守跳过判定）。 */
export function emptyOwnershipModel(): WindowOwnershipModel {
	return { available: false, windowIdByLabel: new Map(), tabIdByLabel: new Map(), aliveWindowIds: new Set() };
}

/** 存活判定（模型出口）：委托 ownershipVerdict，全城同函数。 */
export function verdictOf(m: WindowOwnershipModel, label: string): OwnershipVerdict {
	return ownershipVerdict(label, m.windowIdByLabel, m.aliveWindowIds, m.legacy);
}

/** 行存活（模型出口）：verdict !== "none"。 */
export function isLabelAlive(m: WindowOwnershipModel, label: string): boolean {
	return verdictOf(m, label) !== "none";
}

/**
 * 本会话归属窗集合（核对口径，拍板① + 2026-11-26 取数面归一单④）：本会话窗 +
 * registry 行持有的存活窗；**本会话窗有 registry 行时只计一次**（单行化后本会话行
 * 即 registry 行，双计是旧失平误报的根因——活窗区 1 ≠ 本会话归属窗 2）。
 * 他项目窗、用户自开的无主窗**不进**本会话核对——机械一致只在「本会话可归属」域内判定。
 * 输入 = 归属模型 + **本会话血缘的活窗区行 label**（行集过滤由调用方完成——
 * PM 域收窄后他项目窗不在 live 区，模型侧只看「行的 label 是否有存活窗在册」）。
 * 本会话窗自证在场（不需要行）；registry 窗须窗口存活（消亡窗由 GC 减行，核对如实失平）。
 */
export function selfOwnedWindowCount(m: WindowOwnershipModel, windowLabels: readonly string[]): number {
	if (!m.available) return 0;
	let n = 0;
	// registry 行窗：行 label 在册且窗口存活（按行数，不是按窗数——同名异窗行各计一行）
	for (const label of windowLabels) {
		const wid = m.windowIdByLabel.get(label);
		if (wid && m.aliveWindowIds.has(wid) && wid !== m.selfWindow?.windowId) n++;
	}
	// 本会话窗自证：存活即计（无论有无行）；有 registry 行时上面已跳过同窗行，不双计
	if (m.selfWindow && m.aliveWindowIds.has(m.selfWindow.windowId)) n++;
	return n;
}
