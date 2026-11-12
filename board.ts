/**
 * board — 工程看板扩展入口（接线；纯逻辑在 board-core.ts）。
 *
 * 三条路径共用同一看板渲染器：
 * - unified 压缩（DESIGN 压缩骨架节·拍板更新）：session_before_compact 返回
 *   自定义摘要（内置自由摘要整体跳过）——骨架四段（挂账/决定/偏好/线索，
 *   累积式继承上一张卡）由受控 LLM 调用填槽（generateSummaryWithUsage，
 *   usage 计入会话总账），tab 明细段由 board 渲染器零 LLM 供给，拼为
 *   单一 [压缩看板] 卡作为唯一压缩摘要；LLM 失败降级为纯看板卡；
 * - 压缩兑底：/compact（内置自由摘要）照常工作，成功后补 tab-board 卡片
 *   （fromExtension 时不重复注入）；
 * - 手动查看：/tab-board 即时提取（/board 为废弃别名） + 渲染；/unified 对当前会话跑一次 unified
 *   管线并展示（不写入上下文）。
 *
 * 台账持久化在 STATE_ROOT/board/<sessionId>.json（TTL 清理防堆积），跨
 * 压缩、跨重启仍可查。
 *
 * 可行性依据（pi 文档/类型）：
 * - docs/compaction.md「Custom Summarization via Extensions」：
 *   session_before_compact / session_compact 等压缩钩子是扩展公开事件；
 * - dist/core/extensions/types.d.ts：SessionCompactEvent 在压缩成功后触发，
 *   ExtensionAPI.sendMessage 支持 triggerTurn:false 的自定义消息。
 */

import { debugLog, debugLogger } from "./debug.ts";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, generateSummaryWithUsage } from "@earendil-works/pi-coding-agent";
import {
	BOARD_RECENT_ENV_VAR,
	resolveRecentWindowMs,
	BOARD_TICK_ENV_VAR,
	COMPACT_IDLE_ENV_VAR,
	resolveIdlePushMin,
	presentedAnomaly,
	allowWakeTurn,
	maintenanceDue,
	resolveCompactRetryMs,
	resolveBoardTickMs,
	resolveCompactIdleMin,
	UNIFIED_MARKER,
	buildUnifiedCard,
	extractTabRecords,
	mergeIntoLedger,
	mergeSnapshots,
	previousSkeleton,
	portfolioView,
	extractTabEvents,
	pruneLedger,
	renderBoard,
	countsRoster,
	countsStateOf,
	countsKey,
	countsOf,
	isLiveOrDebtRow,
	unionPendingDeliveries,
	splitLocatablePending,
	mechPhaseOf,
	skeletonInstructions,
	auditSkeleton,
	clampSkeleton,
	emptyLedger,
	type BoardLedger,
	type TabRecord,
	type TabStatus,
} from "./board-core.ts";
import { STATE_ROOT, STATE_ROOT_ENV_VAR, listSnapshotSessionIds, readSnapshotFile } from "./snapshot.ts";
import { MAILBOX_DIR } from "./mailbox.ts";
import { scanAnomalySignals } from "./watchdog.ts";
import { readEvents, emitEvent, projectForTab } from "./events.ts";
import { resolveThresholds } from "./watchdog-core.ts";
import { execTmux, parseListWindows, LIST_FORMAT, TAB_ENV_VAR } from "./tabs.ts";
import { parseTabMarker } from "./dispatch.ts";
import { registryPath, openRegistry } from "./ownership.ts";
import { snapshotFreshLabels } from "./reconcile.ts";
import {
	applyAutoFollowUp,
	loadMergedDeliveryLedger,
	tabDispositions,
	type DeliveryRecord,
} from "./dispositions.ts";
// BOARD-EVENTS-UNIFY P2：读侧投影（TabView/DebtView 由事件日志 fold；degraded 保守降级）
import { readProjection, unansweredQuestions, TERMINAL_PHASES, type ProjectionResult } from "./projection.ts";
import type { TabCounts } from "./board-core.ts"; // §15 门铃行带名差集（进/出计数）
import { applyEventOverlay } from "./dispositions.ts";
import { reconcileDeliveryEvents } from "./delivery-reconcile.ts"; // 单 1 必修 3

/** 终态台账相位集（事件叠加可覆盖的目标；orphan-snapshot 是渲染层视图不劫）。 */
const TERMINAL_TAB_STATUS: ReadonlySet<string> = new Set(["exited", "closed", "dead-inferred"]);
import { annotateSnapshotRunning, type OwnershipContext, type OwnershipSummary } from "./reconcile-core.ts";
import { reconcileLedgersFireAndForget, pruneLegacyLedgers, type PruneLegacyResult } from "./reconcile.ts";
import { gcOrphanSnapshots, maybeAutoGcSnapshots, type GcSnapshotsResult } from "./gc-snapshots.ts";
import { gcBlobs, type BlobGcResult } from "./gc-blobs.ts";
import { voidStaleDeliveries, type VoidStaleResult } from "./void-stale.ts";

/** 自定义消息类型（registerMessageRenderer 共用）。 */
export const MSG_BOARD = "tab-board";
/** 门铃计数行消息类型（补录八：常态注入唯一载体，贴尾追加不原地改）。 */
export const MSG_COUNTS = "tab-counts";

/** 台账目录覆盖（集成测试/场地隔离用）。 */
export const BOARD_DIR_ENV_VAR = "PI_PROJECT_SWITCHER_BOARD_DIR";
/** 台账 TTL（毫秒）：环境变量可覆盖，默认 14 天。 */
export const BOARD_TTL_ENV_VAR = "PI_PROJECT_SWITCHER_BOARD_TTL_MS";
const DEFAULT_TTL_MS = 14 * 24 * 3600 * 1000;

/* ------------------------------------------------------------ */
/* 归属判定上下文（补录十九）：缓存 + 异步刷新                        */
/* ------------------------------------------------------------ */

/**
 * 归属判定上下文缓存：tmux 调用是异步的，而 collectRecords 的主要调用方
 * （ticker 门铃计数、压缩前快照）是同步路径——取最近一次刷新的现势缓存。
 * 初始/不可用时 available=false（保守：不做归属判定，页脚标注核对不可用）。
 */
let ownershipCtxCache: OwnershipContext = { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false };
/** 归属上下文最近一次刷新时刻（单 13 TTL 刷新用；0 = 从未刷新）。 */
let ownershipCtxFetchedAt = 0;
/** 归属上下文 TTL 默认：5 分钟。长空闲窗内 origin 不再持一次性快照跑到天荒地老。 */
export const OWNERSHIP_TTL_DEFAULT_MS = 5 * 60_000;

function cachedOwnershipContext(): OwnershipContext | undefined {
	return ownershipCtxCache.available ? ownershipCtxCache : undefined;
}

/**
 * 刷新归属判定上下文（异步，fire-and-forget）：tmux list-windows -a 取存活
 * windowId 集合 + 窗口名集合；registry 供 label→windowId 映射；快照新鲜度
 * 扫描供 legacy 第二判定路径（复用 reconcile 同源函数，口径不漂移）。
 * tmux 失败 → available=false（保守，不误判无主）。
 */
export async function refreshOwnershipContext(): Promise<OwnershipContext> {
	try {
		const r = await execTmux(["list-windows", "-a", "-F", LIST_FORMAT]);
		if (r.code !== 0) {
			logGateDebug(`ownership refresh failed: tmux exit ${r.code}`);
			ownershipCtxCache = { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false };
			ownershipCtxFetchedAt = Date.now();
			return ownershipCtxCache;
		}
		const wins = parseListWindows(r.stdout).filter((w) => !w.dead);
		const reg = openRegistry(registryPath()).load();
		ownershipCtxCache = {
			windowIdByLabel: new Map(reg.map((t) => [t.label, t.windowId])),
			aliveWindowIds: new Set(wins.map((w) => w.windowId)),
			legacy: { windowNames: new Set(wins.map((w) => w.name)), freshLabels: snapshotFreshLabels() },
			available: true,
		};
		ownershipCtxFetchedAt = Date.now();
	} catch (e) {
		logGateDebug(`ownership refresh failed: ${e instanceof Error ? e.message : String(e)}`);
		ownershipCtxCache = { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false };
		ownershipCtxFetchedAt = Date.now();
	}
	return ownershipCtxCache;
}

/** 测试/诊断面：归属上下文最近一次刷新时刻（0 = 从未刷新）。 */
export function ownershipCacheFetchedAt(): number {
	return ownershipCtxFetchedAt;
}

/**
 * TTL 到期则异步刷新归属上下文（单 13，fire-and-forget）：tick 顶部每拍调用，
 * 成本只是一次时间比较——防长空闲窗内缓存陈旧导致归属判定/异常扫描持续失明
 * （session_start 一次性快照的教训：刷新失败被静默吞后永不重试）。
 */
export function maybeRefreshOwnership(maxAgeMs: number = OWNERSHIP_TTL_DEFAULT_MS): void {
	if (Date.now() - ownershipCtxFetchedAt < maxAgeMs) return;
	void refreshOwnershipContext();
}

/** 工具结果统一形状：文本 content + 必需的空 details。 */
function textResult(text: string): { content: { type: "text"; text: string }[]; details: undefined } {
	return { content: [{ type: "text", text }], details: undefined };
}

function ttlMs(): number {
	const raw = process.env[BOARD_TTL_ENV_VAR];
	if (!raw) return DEFAULT_TTL_MS;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_TTL_MS;
}

function ledgerDir(): string {
	const override = process.env[BOARD_DIR_ENV_VAR];
	return override ? override : join(STATE_ROOT, "board");
}

function ledgerPath(sessionId: string): string {
	return join(ledgerDir(), `${sessionId.replace(/[^A-Za-z0-9._-]+/g, "_")}.json`);
}

/**
 * 跨会话合并读取：当前会话台账 + 台账目录内全部其他会话的台账按 tab label
 * 合并（updatedAt 新者胜）。根因修复：台账按 sessionId 分文件，换会话/新会话
 * 或压缩清空条目后，本会话文件为空 → 历史数据"断裂"（用户实测 /board 只剩
 * 折叠行、--all 只剩一条在跑）。tab 生命周期真相是机器全局的，读取合并全局、
 * 写入仍落当前会话文件（真源结构不变）。
 */
function loadLedger(sessionId: string): BoardLedger {
	const merged = emptyLedger(new Date().toISOString());
	const readOne = (path: string, prefer: boolean): void => {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as BoardLedger;
			if (parsed?.v !== 1 || !parsed.tabs || typeof parsed.tabs !== "object") return;
			for (const [label, rec] of Object.entries(parsed.tabs)) {
				const existing = merged.tabs[label];
				if (!prefer || !existing || Date.parse(parsed.updatedAt ?? "") >= Date.parse(existing.lastAt ?? "")) {
					if (!existing || prefer) merged.tabs[label] = rec;
				}
			}
			if (Date.parse(parsed.updatedAt ?? "") > Date.parse(merged.updatedAt)) merged.updatedAt = parsed.updatedAt;
		} catch {
			/* 坏文件跳过 */
		}
	};
	// 当前会话文件优先（同 label 冲突时以它为准），其余文件补充
	readOne(ledgerPath(sessionId), true);
	const dir = ledgerDir();
	try {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const sid = name.replace(/\.json$/, "");
			if (sid === sessionId) continue;
			readOne(join(dir, name), false);
		}
	} catch {
		/* 目录不可读：只剩当前文件 */
	}
	return merged;
}

/** 台账合并读取（跨会话全局视图）；导出供 index.ts（tab_close 查相位）用。 */
export function readMergedLedger(sessionId: string): BoardLedger {
	return loadLedger(sessionId);
}

/**
 * 台账强同步（退役，P3a）：origin 收到回执/自退时不再写磁盘台账——相位权威态
 * = 事件投影叠加（collectRecords 终态叠加）；回执/自退自带 deliver/exit 事件。
 * 原 markLedgerTab 调用点改发 reconcile 事件（legacy 报文兼容）或依赖既有事件。
 */

/**
 * tab_note 写入（退役，P3a）：不再写磁盘台账；tab_note 工具直接落 note 事件，
 * 投影 fold 取最新、看板叠加消费（collectRecords note 叠加）。
 */

/** 本机全部状态快照压成看板需要的最小形状（含补录二在跑统计字段 + 补录四错误栏 + 补录十一来源判定）。 */
export function currentSnapshots(): {
	label: string; project: string; phase: string; lastEventAt?: string;
	turns?: number; startedAt?: string; ctxPercent?: number | null; lastAction?: string; model?: string;
	errStreak?: number; lastError?: { message: string; at: string }; dispatched?: boolean;
}[] {
	const out: {
		label: string; project: string; phase: string; lastEventAt?: string;
		turns?: number; startedAt?: string; ctxPercent?: number | null; lastAction?: string; model?: string;
		errStreak?: number; lastError?: { message: string; at: string }; dispatched?: boolean;
	}[] = [];
	// 现取 env（STATE_ROOT 常量模块首载冻结：测试/换根场地会读到错误目录）
	const root = process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT;
	try {
		for (const id of listSnapshotSessionIds(root)) {
			const s = readSnapshotFile(root, id);
			if (!s) continue;
			const last = s.lastTools[s.lastTools.length - 1];
			out.push({
				label: s.label,
				project: basename(s.project || "") || s.project,
				phase: s.phase,
				lastEventAt: s.lastEventAt,
				turns: s.turnCount,
				startedAt: s.startedAt,
				ctxPercent: s.usage.contextLevel,
				...(last ? { lastAction: last.tool } : {}),
				...(s.model ? { model: s.model } : {}),
				...(s.apiFailStreak > 0 ? { errStreak: s.apiFailStreak } : {}),
				...(s.lastError ? { lastError: s.lastError } : {}),
				...(s.dispatched ? { dispatched: true } : {}),
			});
		}
	} catch {
		/* 快照读不到就只靠台账 */
	}
	return out;
}

/** 命令出口：逐行 notify；ctx 在等待期间失效（stale）时静默放弃，不抛错。 */
function notifyQuiet(uiOrCtx: ExtensionContext["ui"] | ExtensionContext, text: string, level: Parameters<ExtensionContext["ui"]["notify"]> extends [string, infer L, ...rest: unknown[]] ? L : string = "info"): void {
	const ui = (uiOrCtx as { ui?: ExtensionContext["ui"] }).ui ?? (uiOrCtx as ExtensionContext["ui"]);
	try {
		// 必须整段一次 notify：pi TUI 的 showStatus 对连续 notify 是原地替换
		// 同一行（lastStatusText 复用），逐行输出最终只剩最后一行可见。
		(ui?.notify as ((text: string, level?: string) => void) | undefined)?.(text, level);
	} catch {
		// ctx stale after session replacement/reload：放弃输出
	}
}

/**
 * 取数单一来源（收敛任务 2026-11-08）：提取 + 台账合并（TTL 清理）+ 快照合并。
 * /tab-board、活看板卡、agent 工具（tab_board/portfolio）全部经此函数取数——
 * 任何视图的字段口径（含 ctx%）从这里出发，不再各自拼装。只读不落盘；
 * 落盘由 renderBoardText（渲染路径）负责。
 */
export function collectRecords(entries: unknown[], sessionId: string, ownership?: OwnershipContext): {
	ledger: BoardLedger;
	records: TabRecord[];
	ownership?: OwnershipSummary;
	projectionDegraded?: string;
	/** 单 6：不可定位（无 sessionId）的待处置投递——不计未读/不成行/不唤醒，只供清理呈现。 */
	unlocatableDeliveries?: Array<{ id: string; tab: string; kind: string }>;
} {
	const unlocatableDeliveries: Array<{ id: string; tab: string; kind: string }> = [];
	const now = new Date();
	const records: TabRecord[] = extractTabRecords(entries);
	// P3a 读路径收敛：旧台账文件只读回放（不再写入，写入点已退役）；
	// 相位/处置/note 权威态 = 事件投影叠加。
	let ledger = loadLedger(sessionId || "unknown");
	ledger = pruneLedger(ledger, ttlMs(), now.getTime());
	mergeIntoLedger(ledger, records, now.toISOString());
	// 快照新鲜度对齐近窗：dispatched 但闲置（如等拍板）的在跑 tab 不得
	// 因 30min 无事件被滤掉；超过近窗（默认 24h）仍无事件视为残留
	// 快照新鲜度两个视图一致（近窗）；--all 的"全史"指台账历史，
	// 不把全部历史快照（含冒烟残留）都渲染成"在跑"
	const snapshots = currentSnapshots();
	// 快照来源行（补录十九）：台账无记录、仅快照在场的 label——归属判定的对象
	const ledgerLabels = new Set(Object.keys(ledger.tabs));
	const snapshotOriginLabels = new Set(snapshots.map((s) => s.label).filter((l) => !ledgerLabels.has(l)));
	const merged = mergeSnapshots(Object.values(ledger.tabs), snapshots, {
		now: now.getTime(),
		freshCutoffMs: resolveRecentWindowMs(process.env),
	});
	// 归属判定（补录十九）：快照行只有有活着的持有者（tmux 窗口/会话近期活动）
	// 才算在跑；无主 → 快照(无主)（不计在跑，不删文件）；tmux 不可用 → 保守跳过。
	// 已回执/已自退/已关闭行一律不动。
	const annotated = annotateSnapshotRunning(merged, snapshotOriginLabels, ownership);
	// 来源判定（补录十一）回写台账：快照 dispatched=true 的，入盘后即使 tab
	// 已结束（无快照），看板仍能以「派遣」呈现（可催可纠的语义不随相位消失）。
	for (const r of merged) {
		if (r.dispatched && ledger.tabs[r.label]) ledger.tabs[r.label].dispatched = true;
	}
	// §6 处置台账（P3a 收敛）：合并读处置账本（兼容回放，只读）+ 事件投影叠加
	// （事件 fold 为权威态）+ 提问超 24h 自动需追问仅在内存视图生效（自动联动
	// 的持久化由 tab_ack/事件承担，不再写旧格式账本）。
	// §5 投影（BOARD-EVENTS-UNIFY）：一次读出，degraded = 事件日志不可用：
	// 跳过全部叠加，读数回退旧台账口径（保守不虚计），降级原因随视图标注。
	let projectionDegraded: string | undefined;
	let proj: Extract<ProjectionResult, { degraded: false }> | undefined;
	try {
		const p: ProjectionResult = readProjection();
		if (p.degraded) {
			projectionDegraded = p.reason;
		} else {
			proj = p;
		}
	} catch (e) {
		projectionDegraded = e instanceof Error ? e.message : String(e);
	}
	// E2 未查看异常数（2026-11-11 未读层）：firing 信号且已注入（presentedAnomaly）
	// 晚于 tab 级最近查看 → 计 1/信号（origin 真正拉取后经 lastReadAt 销）。
	let anomalyUnread = new Map<string, number>();
	try {
		const own = cachedOwnershipContext();
		const sigs = scanAnomalySignals(
			{
				stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT,
				mailboxDir: MAILBOX_DIR,
				...(own ? { windowIdByLabel: own.windowIdByLabel, aliveWindowIds: own.aliveWindowIds } : {}),
			},
			resolveThresholds(process.env),
			Date.now(),
		);
		for (const s of sigs) {
			// 信号面 = 纯异常五信号（债务类已退役，无需再筛）
			const fp = `anom:${s.kind}:${s.tabLabel}`;
			const presented = presentedAnomaly.get(fp);
			if (!presented) continue;
			const lr = proj?.tabs.get(s.tabLabel)?.lastReadAt;
			if (lr && lr >= presented) continue;
			anomalyUnread.set(s.tabLabel, (anomalyUnread.get(s.tabLabel) ?? 0) + 1);
		}
	} catch {
		/* 异常未读不可得：不计（保守不虚报） */
	}
	try {
		const dl = loadMergedDeliveryLedger(sessionId || "unknown");
		if (proj) applyEventOverlay(dl, proj);
		applyAutoFollowUp(dl, now.getTime());
		const byTab = new Map<string, DeliveryRecord[]>();
		for (const rec of Object.values(dl.deliveries)) {
			const list = byTab.get(rec.tab) ?? [];
			list.push(rec);
			byTab.set(rec.tab, list);
			// 机械摘要（2026-11-11 未读层）：emit 时生成，投影回填到处置台账记录
			//（portfolio / board --detail 逐条呈现；零 LLM）
			const u = proj?.tabs.get(rec.tab)?.unacked.get(rec.id);
			if (u?.summary && !rec.summary) rec.summary = u.summary;
		}
		// 单 5：跨行全局去重——同一 deliveryId 可能同时出现在投影与台账（甚至被两侧
		// 记在不同 label 下，如死账号改名/台账补记）；以投影为准，台账侧只在未被
		// 任何行认领时补一笔，避免并集把一笔账算成两笔。
		const projClaimedIds = new Set<string>();
		if (proj) for (const pt of proj.tabs.values()) for (const id of pt.unacked.keys()) projClaimedIds.add(id);
		const ledgerClaimedIds = new Set<string>();
		for (const r of merged) {
			const list = byTab.get(r.label);
			if (list) r.deliveries = tabDispositions(list, now.getTime());
			const pt = proj?.tabs.get(r.label);
			if (pt) {
				// 机械摘要（v2 · S3）：最新一笔投递的首行摘要进看板行（正文不推送）
				if (pt.unacked.size > 0) {
					const latest = [...pt.unacked.values()].sort((a, b) => (a.settledAt < b.settledAt ? -1 : 1)).pop();
					if (latest?.summary) r.summary = latest.summary;
				}
				// 未答提问叠加（待答五态取数）
				const uq = unansweredQuestions(pt);
				if (uq > (r.pendingQuestions ?? 0)) r.pendingQuestions = uq;
				// 终态叠加（P3a）：事件 fold 的 exit/close/reconcile 终态优先于旧台账
				// 相位（无人回收的 running 是历史事故面；orphan-snapshot 渲染层视图不动）
				if (TERMINAL_PHASES.has(pt.phase) && !TERMINAL_TAB_STATUS.has(r.status)) {
					r.status = pt.phase;
				}
				// note（tab_note）：事件 fold 取最新覆盖
				if (pt.note !== undefined && pt.note !== "") r.note = pt.note;
				// P3b 承诺清单：goal/startedAt（事件层投影；提取失败留空展示回退 tab 名）
				if (pt.goal) r.goal = pt.goal;
				if (pt.startedAt) r.startedAt = pt.startedAt;
			}
			// 待处置层按 kind 分流（2026-11-11 拍板）：kind:结论 → 进 N（逐条 ack 消）；
			// kind:提问 → ⚑ pendingQuestions（不进 N）；中间叙述/系统通知 → 仅进未读。
			// 投影为权威态（voided 已剔除；unacked 已排除已 ack），旧账本只补投影缺失项。
			const inQ = pt ? unansweredQuestions(pt) : 0;
			const unackedList = pt ? [...pt.unacked.values()] : [];
			// 单 5 · 台账兜底（2026-11-11 红单）：投影 ∪ 台账待处置。事件侧缺失（旧进程
			// 只写台账不写 deliver 事件）时看板仍显示欠账；两侧都有则按 id 去重。
			const ledgerPending = (list ?? []).filter(
				(d) => !d.voided && d.disposition === "待处置" && !projClaimedIds.has(d.id) && !ledgerClaimedIds.has(d.id),
			);
			for (const d of ledgerPending) ledgerClaimedIds.add(d.id);
			// 单 6：可定位性分流——投影侧以 tab 的 sessionId 为准，台账侧看记录自身。
			const union = unionPendingDeliveries(
				unackedList.map((u) => ({ ...u, sessionId: pt?.sessionId ?? null })),
				ledgerPending.map((d) => ({ ...d, sessionId: d.sessionId ?? null })),
			);
			const { locatable, unlocatable } = splitLocatablePending(union.all);
			for (const d of unlocatable) unlocatableDeliveries.push({ id: d.id, tab: r.label, kind: d.kind });
			const inCount = locatable.filter((d) => d.kind === "结论").length;
			const inQuestions = Math.max(inQ, locatable.filter((d) => d.kind === "提问").length);
			// 未读层（2026-11-11 拍板）：M = 未销读实质事件数——未读投递（按 id 精确销读）
			// + 未查看异常（presentedAnomaly 晚于 lastReadAt）+ 退场未读（终态且无 tab 级查看）。
			const readIds = pt?.readDeliveryIds ?? new Set<string>();
			// 单 6：台账独有待处置没有 deliveryId 级 read 可销（事件缺失 → 从未有逐 id
			// read 事件），改由 **tab 级查看时点** 销：settledAt 晚于 lastReadAt 才算未读。
			const ledgerOnlyIds = new Set(ledgerPending.map((d) => d.id));
			const unreadDeliveries = locatable.filter((u) =>
				ledgerOnlyIds.has(u.id)
					? !pt?.lastReadAt || (u.settledAt ?? "") > (pt.lastReadAt ?? "")
					: !readIds.has(u.id),
			).length;
			// 退场未读（审计必修 3）：终态事件晚于最近一次 tab 级查看才算未读——原判据
			// 掺 readIds（投递精确销读集）且无时点比较，tab 级 read 也清不掉。
			// 单 6：退场未读也必须「可定位」——没有 sessionId 的终态行既拉不到内容也销不掉，
			// 计成未读只会变成永远消不掉的幽灵账（且会触发唤醒）。
			const exitUnread =
				pt &&
				Boolean(pt.sessionId) &&
				TERMINAL_PHASES.has(pt.phase) &&
				(!pt.lastReadAt || (pt.lastExitAt ? pt.lastReadAt < pt.lastExitAt : false))
					? 1
					: 0;
			const unread = unreadDeliveries + exitUnread + (anomalyUnread.get(r.label) ?? 0);
			// 出 N：投影配对口径（downlink/consume 按 downlinkId 配对，按收方 sessionId
			// 归属行；2026-11-11 修正数量差口径，见 BOARD-EVENTS-UNIFY §5）。
			const outCount = pt ? pt.outstandingDownlink : 0;
			r.counts = { inCount, inQuestions, outCount, unread };
			// 单 2 可发现性：未处置投递逐条带 id（--detail 呈现，tab_close 提醒复用）
			const pend = [...locatable].sort((a, b) => ((a.settledAt ?? "") < (b.settledAt ?? "") ? -1 : 1));
			if (pend.length > 0) {
				r.pendingDeliveries = pend.slice(0, 10).map((d) => ({
					id: d.id,
					kind: d.kind,
					...(d.settledAt ? { settledAt: d.settledAt } : {}),
					...((("summary" in d ? d.summary : undefined) ?? "") ? { summary: ("summary" in d ? d.summary : undefined) as string } : {}),
				}));
			}
		}
		// 单 2（方案 D · S2）：**孤儿投递行**——投递/投影里有「结论待处置或待答」，
		// 但 board 台账已无该 label 的行（tab 关闭后被 GC/从未落台账）。这些死账
		// 原来看不见也拿不到 id；合成「已退」行让 N 可发现、id 可复制、ack 可执行。
		// 归零后自然退出默认视图（isLiveOrDebtRow：inCount=0 且无未读）。
		const rowLabels = new Set(annotated.records.map((r) => r.label));
		for (const [label, list] of byTab) {
			if (rowLabels.has(label)) continue;
			const pt = proj?.tabs.get(label);
			const unackedList = pt ? [...pt.unacked.values()] : [];
			// 单 5 · 台账兜底：孤儿行同样取并集（台账有、事件无的死账必须可发现可 ack）
			const orphanLedgerPending = list.filter(
				(d) => !d.voided && d.disposition === "待处置" && !projClaimedIds.has(d.id) && !ledgerClaimedIds.has(d.id),
			);
			for (const d of orphanLedgerPending) ledgerClaimedIds.add(d.id);
			const union = unionPendingDeliveries(
				unackedList.map((u) => ({ ...u, sessionId: pt?.sessionId ?? null })),
				orphanLedgerPending.map((d) => ({ ...d, sessionId: d.sessionId ?? null })),
			);
			const { locatable, unlocatable } = splitLocatablePending(union.all);
			for (const d of unlocatable) unlocatableDeliveries.push({ id: d.id, tab: label, kind: d.kind });
			const inCount = locatable.filter((d) => d.kind === "结论").length;
			const inQuestions = Math.max(pt ? unansweredQuestions(pt) : 0, locatable.filter((d) => d.kind === "提问").length);
			if (inCount === 0 && inQuestions === 0) continue;
			const sorted = [...locatable].sort((a, b) => ((a.settledAt ?? "") < (b.settledAt ?? "") ? -1 : 1));
			const latest = sorted[sorted.length - 1];
			const readIds = pt?.readDeliveryIds ?? new Set<string>();
			// 单 6：孤儿行沿用同一销读口径——台账独有按 tab 级查看时点，投影投递按 id；
			// 「|| sorted.length」旧写法会把已查看过的孤儿账永远算成未读（幽灵未读）。
			const orphanLedgerIds = new Set(orphanLedgerPending.map((d) => d.id));
			const unread = locatable.filter((u) =>
				orphanLedgerIds.has(u.id)
					? !pt?.lastReadAt || (u.settledAt ?? "") > (pt.lastReadAt ?? "")
					: !readIds.has(u.id),
			).length;
			annotated.records.push({
				label,
				project: projectForTab(label) ?? "?",
				status: (pt && TERMINAL_PHASES.has(pt.phase) ? pt.phase : "exited") as TabStatus,
				lastAt: latest?.settledAt ?? now.toISOString(),
				...(latest?.summary ? { summary: latest.summary } : {}),
				...(pt?.note ? { note: pt.note } : {}),
				orphanDeliveryRow: true,
				pendingDeliveries: sorted.slice(0, 10).map((d) => ({
					id: d.id,
					kind: d.kind,
					...(d.settledAt ? { settledAt: d.settledAt } : {}),
					...(d.summary ? { summary: d.summary } : {}),
				})),
				counts: { inCount, inQuestions, outCount: 0, unread },
			});
		}
	} catch {
		/* 账本不可读：处置列整列 — */
	}
	return {
		ledger,
		records: annotated.records,
		ownership: annotated.summary,
		projectionDegraded,
		unlocatableDeliveries,
	};
}

/**
 * 渲染单一来源：collectRecords + renderBoard（提取+落盘+渲染）。allHistory=全史
 * （/tab-board --full；--all 为废弃别名）。
 */
export function buildBoardText(
	entries: unknown[],
	sessionId: string,
	opts?: { allHistory?: boolean },
): string {
	const now = new Date();
	const { ledger, records: merged, ownership, projectionDegraded } = collectRecords(entries, sessionId, cachedOwnershipContext());
	// P3a：台账不再落盘（只读回放；投影快照承担缓存）
	// §15 定稿：默认视图 = 活窗口行 + 欠账行（renderBoard collapse 折叠历史行）；
	// --all 普查视图全量（collapse:false）。承诺清单视图退役为过滤条件。
	return renderBoard(merged, {
		now: now.toISOString(),
		nowMs: now.getTime(),
		recentWindowMs: resolveRecentWindowMs(process.env),
		ownership,
		...(projectionDegraded ? { projectionDegraded } : {}),
		...(opts?.allHistory ? { collapse: false as const } : {}),
	});
}

/** 当前活跃扩展实例（ticker 跨 session_start 复用；pi 实例可能被重建——扩展重载/
 *  测试多实例——闭包捕获旧 pi 会把空闲唤醒发到旧会话面）。 */
let activePi: ExtensionAPI | undefined;

/* ---- 进程级单例状态（ticker 与判变基线跨 session_start 复用；扩展重载/重复装载
   不得堆叠 ticker，也不得让旧闭包把唤醒发到旧会话面） ---- */
let lastSessionId: string | undefined;
/** 看板推送 v2 判变基线：上次推送时的看板签名（行内容指纹，不含随时钟漂移的
 *  运行龄/ctx 水位）。无事件集、无正文——内容物只有看板。 */
let lastBoardSignature: string | undefined;
/** 最近一次推送时的 label→五态映射（门铃行带名：变化单名取差集，P3b）。 */
let lastStates: Map<string, TabCounts> | undefined;
/**
 * 入向修订号（已退役）：旧双轨判变的轨道之一（2026-11-12 单 10 P0 拆除）。
 * 旧 gate 要求「entries 派生 sig 翻转 + 修订号升」双轨同时成立才唤醒，任一轨
 * 失明即静默（现场实测 26 分钟空窗）。新判变单源化到事件投影指纹，本计数仅
 * 保留变量与 API 兼容，不再参与唤醒判定。
 */
let inboundRevision = 0;
let lastStructureKey = "";
/**
 * 唤醒主体限定（§5.0 P0，2026-11-11 实证）：**空闲唤醒只属于 origin。**被派遣 tab
 * （PI_PROJECT_SWITCHER_TAB 在身）是「被观察对象」，不启动 idle 推送、不做搭便车——
 * 否则它每次交活产生的 deliver 进它自己的看板，判变→自我唤醒→再交活，10 分钟一次
 * 无限回路（@130 现场实证：待处置 1→7 全是自己被自己叫醒产生的回复）。tab 侧保留
 * /tab-board 手动查询。
 */
let dispatchedTab = false;
/** 本进程自己的会话 id：通用防线用——本会话自己产生的 deliver 不算「有事发生」。 */
let ownSessionId: string | undefined;
/**
 * 唤醒指纹基线（单 10 P0 判变单源化）：上次推送时的事件投影指纹。
 * undefined = 尚未锚定（首个合格 tick 锚定，不回溯轰炸）。
 */
let lastWakeFp: string | undefined;

/** 入向事件到达（旧双轨判变遗留 API）：单源化后不再参与唤醒判定。 */
export function noteInboundEvent(): void {
	inboundRevision++;
}

/** 本进程会话 id（index.ts receiveDelivery 自投递防线用）。 */
export function ownSessionIdForGate(): string | undefined {
	return ownSessionId;
}

/* ---- 唤醒门禁留痕（单 10 P0，2026-11-12）：「为什么不推」逐分支可归因 ----
 * 2026-11-12 现场实测（T0→T+40 八场景）：实质变化落账（16:02:38Z deliver）到看板
 * 唤醒实际送达（16:33:23Z）之间有 ~26 分钟静默空窗，而所有否决分支零留痕，事后
 * 不可归因。本通道把 idle 推送每个否决分支的结构化 reason 落 wake-gate 事件，
 * 同 reason 节流（no-change 5min，其余 1min）不刷屏。
 */
const wakeGateTraceLast = new Map<string, number>();
/** 节流下限：no-change 每 5 分钟最多一条，其余 reason 每分钟一条（key 取 reason 首段）。 */
const WAKE_GATE_TRACE_MIN_MS: Record<string, number> = { "no-change": 5 * 60_000 };
const WAKE_GATE_TRACE_DEFAULT_MS = 60_000;

/** 门禁诊断日志（单 12）：PI_PPS_DEBUG=1 才输出；同前缀同分钟节流，防 tick 连刷。 */
const gateDebug = debugLogger("[pi-project-switcher wake-gate]");
const gateDebugLast = new Map<string, number>();
export function logGateDebug(msg: string): void {
	try {
		const key = msg.slice(0, 60);
		const now = Date.now();
		if (now - (gateDebugLast.get(key) ?? 0) < 60_000) return;
		gateDebugLast.set(key, now);
		gateDebug(msg);
	} catch {
		/* 诊断自身静默 */
	}
}

export function logWakeGate(reason: string, detail?: string): void {
	try {
		const now = Date.now();
		const key = reason.split(":")[0] ?? reason;
		const min = WAKE_GATE_TRACE_MIN_MS[key] ?? WAKE_GATE_TRACE_DEFAULT_MS;
		if (now - (wakeGateTraceLast.get(key) ?? 0) < min) return;
		wakeGateTraceLast.set(key, now);
		emitEvent(
			{
				type: "wake-gate",
				reason,
				source: "idle",
				...(detail ? { signature: detail.slice(0, 200) } : {}),
				by: "board",
			},
			{ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT },
		);
	} catch {
		/* 观察面自身静默降级：留痕失败不得反过来打断主流程 */
	}
}

/** 测试复位：进程级判变状态（与 resetWakeBudget 同族）。 */
export function resetWakeGate(): void {
	inboundRevision = 0;
	lastStructureKey = "";
	lastBoardSignature = undefined;
	lastStates = undefined;
	lastWakeFp = undefined;
	wakeGateTraceLast.clear(); // 留痕节流窗一并复位：测试间互不吞事件
}
/** 最近活动时刻（活跃期绝不碰前缀）。 */
let lastActivityMs = Date.now();
/** 本空闲窗是否已请求过维护压缩。 */
let compactRequested = false;
/** unified 拦截标志时刻（发起后压缩迟迟未发生时自动过期，不劫持原生压缩）。 */
let unifiedNextCompactAt = 0;
/** 弱引用当前会话操作面（ticker 用；stale 全兜底）。 */
let sessionRef: {
	getSessionId(): string;
	getEntries(): unknown[];
	compact(options?: unknown): void;
	/** compact 的 promise 形态：catch 内核同步拒绝（维护重试语义依赖）。 */
	compactP(): Promise<unknown>;
} | null = null;
let ticker: ReturnType<typeof setInterval> | undefined;

export default function boardExtension(pi: ExtensionAPI) {
	activePi = pi;

	/* ------------------------------------------------------------ */
	/* 门铃计数：压缩后冻结全量快照 + 常态贴尾单行计数（补录八拍板）     */
	/* ------------------------------------------------------------ */

	/**
	 * unified 拦截标志：仅扩展自己发起的压缩（/unified、TTL 维护）置位；
	 * session_before_compact 见标志才返回 unified 摘要并清除。原生 /compact
	 * 与自动溢出压缩无标志 → 不拦截，走内置自由摘要（压缩后照旧追加活看板卡）。
	 * 带时间戳：发起后压缩迟迟未发生的边界下，标志过期自动失效，不劫持原生压缩。
	 */
	const UNIFIED_FLAG_TTL_MS = 5 * 60 * 1000;
	const requestUnified = (): boolean => {
		unifiedNextCompactAt = Date.now();
		return true;
	};
	const consumeUnified = (): boolean => {
		if (unifiedNextCompactAt && Date.now() - unifiedNextCompactAt <= UNIFIED_FLAG_TTL_MS) {
			unifiedNextCompactAt = 0;
			return true;
		}
		unifiedNextCompactAt = 0;
		return false;
	};

	/**
	 * 压缩后注入全量冻结快照（补录八拍板第③层）：一次性恢复基线，之后不再
	 * 原地刷新（明细明细会随时间过时，但不改历史条目——前缀缓存不破）；
	 * 后续变化由贴尾门铃计数行维护「有没有变」的直觉，明细看板由拉取兜底。
	 */
	const injectFrozenSnapshot = (ctx: ExtensionContext): void => {
		const text = buildBoardText(ctx.sessionManager.getEntries(), lastSessionId ?? "unknown");
		try {
			pi.sendMessage(
				{ customType: MSG_BOARD, content: text, display: true, details: { at: new Date().toISOString(), frozen: true } },
				{ triggerTurn: false },
			);
			// 快照即基线：看板签名以现势锚定（之后的推送只在看板内容变化时发生）
			lastBoardSignature = boardSignatureOf(
				collectRecords(ctx.sessionManager.getEntries(), lastSessionId ?? "unknown", cachedOwnershipContext()).records,
				activeAnomalyFingerprints(),
			);
		} catch {
			return; // stale：放弃注入（新运行时自行接管）
		}
	};

	/**
	 * 看板**实质状态签名**（注入内容基线/测试签名；**不是 idle 唤醒判据**——现行判据见下方
	 * `wakeFingerprintOf` 事件投影指纹，2026-11-12 单 10 单源化）：
	 * 计算集合 = tab 相位 + 异常状态 + 进 N + 新 M + ⚑（有序、逐 tab）。
	 * **内部名（进/新/出）与展示名（待处置/未读）故意不同名，勿同步改**：签名是稳定
	 * 标识，改字面会让既有基线全部失效（同一状态被判成变化 → 假唤醒/漏唤醒）。
	 * 可读性改动只发生在展示层（countsCol/countsLine/countsRoster 文案）。
	 * **不含**轮次、运行龄、ctx 水位、最近动作、机械摘要——「还在干活」不算变化，
	 * 「有事发生了」才算（在跑→空闲、起跑、退场、异常出现/解除、欠账/未读/⚑ 变化）。
	 */
	const boardSignatureOf = (records: TabRecord[], anomalyLabels: Set<string>): string => {
		const view = records.filter(isLiveOrDebtRow);
		return [...view]
			.sort((a, b) => (a.label < b.label ? -1 : 1))
			.map((r) => {
				const c = countsOf(r);
				const anom = anomalyLabels.has(r.label) || (r.live?.errStreak ?? 0) > 0 ? "A" : "-";
				return `${r.label}|${mechPhaseOf(r)}|${anom}|${c.inCount}|${c.unread}|${c.inQuestions}`;
			})
			.join("\n");
	};

	/**
	 * 唤醒指纹（单 10 P0 判变单源化，2026-11-12）：**事件投影单一来源**——
	 * 行集（排除本会话行）× 相位 × deliver 累计数 × 异常信号集。
	 * 不含：未读/⚑ 计数（origin 处置动作驱动，随 ack/销读回落——「唤醒只响应
	 * 有事发生，不响应我处理过」，提问到达已由 deliver 计数覆盖）、轮次/运行龄/
	 * ctx 水位（过程计数）。
	 * 跨进程权威性：deliver/exit/close/reconcile 由各进程写共享事件日志，本进程
	 * 不经手也能看见；异常信号由 ctl/mailbox 现扫。快照来源行（无生命周期事件）
	 * 的相位漂移不进指纹——它们的退场必有事件，否则是快照残留（S2 口径不认）。
	 */
	const wakeFingerprintOf = (
		pr: Extract<ProjectionResult, { degraded: false }>,
		anomalyLabels: Set<string>,
	): string => {
		const rows = [...pr.tabs.values()]
			.filter((t) => !ownSessionId || t.sessionId !== ownSessionId)
			.map((t) => `${t.tab}|${t.phase}|d${t.deliverCount}`)
			.sort();
		return [...rows, `anom:${[...anomalyLabels].sort().join(",")}`].join("\n");
	};

	/** 当前成立的异常信号指纹集（E2；同时用于看板行标异常与 presentedAnomaly 登记）。 */
	const activeAnomalyFingerprints = (): Set<string> => {
		const out = new Set<string>();
		try {
			const liveRoot = process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT;
			const own = cachedOwnershipContext();
			for (const s of scanAnomalySignals(
				{
					stateRoot: liveRoot,
					mailboxDir: MAILBOX_DIR,
					...(own ? { windowIdByLabel: own.windowIdByLabel, aliveWindowIds: own.aliveWindowIds } : {}),
				},
				resolveThresholds(process.env),
				Date.now(),
			)) {
				out.add(s.tabLabel);
			}
		} catch (e) {
			/* 扫描失败：不标异常（保守不虚报）；不再全哑（单 12）——这是异常指纹失明点 */
			logGateDebug(`anomaly fingerprint scan failed: ${e instanceof Error ? e.message : String(e)}`);
		}
		return out;
	};

	/**
	 * 看板推送（v2，双触发点共用）：
	 * - source="input"（S1 搭便车）：**始终**注入一份看板（活窗 + 欠账 + ⚑ + 异常标记 +
	 *   机械摘要），不判变、不唤醒；作为回复尾巴进上下文（triggerTurn:false）。
	 * - source="idle"（S2 空闲唤醒）：用户沉默 ≥ PI_PPS_IDLE_PUSH_MIN（tick 侧判定）
	 *   **且**看板相对上次推送有变化 → 注入看板并起回合；无变化零动作（不烧 token）。
	 *   唤醒预算（allowWakeTurn，S8）超限 → 不唤醒、不注入，基线不动，等下一次
	 *   搭便车把变化带出（变化不丢）。
	 * 内容物只有看板：正文永不进入本函数（正文由 origin 按需 tab_history 拉取）。
	 */
	const pushBoard = (ctx: { getSessionId(): string; getEntries(): unknown[] }, source: "input" | "idle", evidence?: string[]): void => {
		const sid = lastSessionId ?? ctx.getSessionId();
		// 先经 buildBoardText 合并+落盘台账（保 ticker 路径的台账持久化语义）
		buildBoardText(ctx.getEntries(), sid);
		const { records } = collectRecords(ctx.getEntries(), sid, cachedOwnershipContext());
		const anomalyLabels = activeAnomalyFingerprints();
		const sig = boardSignatureOf(records, anomalyLabels);
		// 事件投影：唤醒判变唯一权威源（降级 → 本轮不推、基线不动、留痕；恢复后变化照常带出）
		let proj: Extract<ProjectionResult, { degraded: false }> | undefined;
		let projErr: string | undefined;
		try {
			const p = readProjection();
			if (p.degraded) projErr = p.reason;
			else proj = p;
		} catch (e) {
			projErr = e instanceof Error ? e.message : String(e);
		}
		const fp = proj ? wakeFingerprintOf(proj, anomalyLabels) : undefined;
		// 唤醒门禁（单 10 P0 判变单源化）：idle 只认投影指纹——「有事发生了」才算变化。
		// 旧双轨（entries 派生 sig 翻转 + 修订号升，须同时成立）拆除：跨进程 deliver
		// 不经本进程会话即可见，任一轨失明不再可能静默吞掉唤醒。
		if (source === "idle" && !evidence?.length) {
			if (!proj) {
				logWakeGate(`gate-error:${projErr ?? "unknown"}`);
				return; // 变化不丢：基线不动，投影恢复后同一变化照常带出
			}
			// 首个 tick 只锚定基线（不拿「从未推送过」当变化——否则会话一空闲就假唤醒）
			if (lastWakeFp === undefined) {
				lastWakeFp = fp!;
				lastBoardSignature = sig;
				lastStates = countsStateOf(records);
				logWakeGate("anchored", fp!);
				return;
			}
			if (fp === lastWakeFp) {
				// 无实质变化：不唤醒不烧 token（基线即现势，无需推进）
				logWakeGate("no-change", fp);
				return;
			}
			// 有变化 → 走下方推送（预算限流在发送前判定）
		}
		const line = countsRoster(records, source === "input" ? lastStates : undefined, {
			anomalyLabels,
			usurge: evidence,
		});
		const now = new Date().toISOString();
		const content = evidence?.length ? `${line}\n${evidence.join("\n")}` : line;
		try {
			if (source === "idle") {
				if (!allowWakeTurn()) {
					// 单 1 必修 6：唤醒被预算抑制也要留痕（到了、有变化、但没醒——可归因）
					emitEvent(
						{
							type: "wake-suppressed",
							reason: "budget",
							source,
							signature: sig.slice(0, 200),
							by: "board",
						},
						{ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT },
					);
					return; // S8 超限：不唤醒不注入，基线不动（下次搭便车带出）
				}
				(activePi as unknown as { sendUserMessage?: (c: string, o?: unknown) => void })?.sendUserMessage?.(
					`${content}\n（看板唤醒：用户已沉默 ≥${resolveIdlePushMin(process.env)} 分钟且有看板变化，请处置或继续）`,
					{ deliverAs: "followUp" },
				);
			} else {
				(activePi ?? pi).sendMessage(
					{ customType: MSG_COUNTS, content, display: true, details: { at: now, source } },
					{ triggerTurn: false },
				);
			}
		} catch (e) {
			/* stale：放弃（下个 tick/消息重判），留痕可归因；基线不动（变化不丢） */
			const msg = e instanceof Error ? e.message : String(e);
			logWakeGate(`send-error:${msg}`);
			logGateDebug(`idle wake send failed: ${msg}`);
			return;
		}
		// 注入成功即推进基线（含唤醒指纹）；异常呈现登记催办时钟（首报时刻，不随重复推送重置）
		if (fp !== undefined) lastWakeFp = fp;
		lastBoardSignature = sig;
		lastStates = countsStateOf(records);
		try {
			const liveRoot = process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT;
			const own = cachedOwnershipContext();
			for (const sg of scanAnomalySignals(
				{
					stateRoot: liveRoot,
					mailboxDir: MAILBOX_DIR,
					...(own ? { windowIdByLabel: own.windowIdByLabel, aliveWindowIds: own.aliveWindowIds } : {}),
				},
				resolveThresholds(process.env),
				Date.parse(now),
			)) {
				const aFp = `anom:${sg.kind}:${sg.tabLabel}`;
				if (!presentedAnomaly.has(aFp)) presentedAnomaly.set(aFp, now); // 催办时钟起点=首次呈现
			}
		} catch {
			/* 扫描失败：催办无从谈起（不虚设） */
		}
	};

	/** ticker：检出 tab 状态变化（仅变化才动）+ TTL 对齐维护窗判定。 */
	const tick = (): void => {
		// 自动档无主快照 GC（补录二十）：默认关（env 未设零开销）；1h 节流
		maybeAutoGcSnapshots(debugLogger("[pi-project-switcher snapshot-gc]"));
		// 归属上下文 TTL 刷新（单 13）：到期才真刷新，成本一次时间比较
		maybeRefreshOwnership();
		const ctx = sessionRef;
		if (!ctx) return;
		try {
			if (maintenanceDue(lastActivityMs, Date.now(), resolveCompactIdleMin(process.env), compactRequested)) {
				compactRequested = true; // 先锁（防在途重复点火）
				requestUnified();
				// 编程式真压缩 → session_before_compact unified 管线。
				// 必须 catch：pi 内核 compact 会同步拒绝（"Already compacted"/
				// "Nothing to compact (session too small)"/无模型/handler 异常），
				// 不接住则冷却锁永不释放，整个空闲窗静默卡死无重试。
				void ctx.compactP().then(() => {
					compactRequested = true;
				}).catch((e) => {
					// 失败（内核同步拒绝）：保持冷却锁，重试窗（默认 10min）后
					// 解锁重试——既不静默卡死整窗，也不按 30s tick 连打失败压缩
					logGateDebug(`unified compact failed, retry window armed: ${e instanceof Error ? e.message : String(e)}`);
					setTimeout(() => {
						compactRequested = false;
					}, resolveCompactRetryMs(process.env)).unref?.();
				});
			}
		} catch {
			/* stale / 无 compact 能力：静默 */
		}
		// 判变定时注入（2026-11-11 拍板：敲门退役改判变定时注入）：origin 空闲满
		// 阈且计数判变（countsKey ≠ 上次注入基线）→ 注入默认视图全量行（同搭便车
		// 管线同信封）；注入后基线更新，同一次变化终身注入一次；无变化零注入；
		// origin 活跃（回合内/刚输入）时不注入，等空闲窗判（不打断）。
		try {
			// 唤醒主体限定：被派遣 tab 不做 idle 推送（自我唤醒回路防线，§5.0 P0）
			if (!dispatchedTab && Date.now() - lastActivityMs >= resolveIdlePushMin(process.env) * 60000) {
				pushBoard({ getSessionId: () => ctx.getSessionId(), getEntries: () => ctx.getEntries() }, "idle");
			}
		} catch (e) {
			/* 投影不可用：下个 tick 重判；不再全哑（单 12：同分钟节流诊断） */
			logGateDebug(`tick idle-push failed: ${e instanceof Error ? e.message : String(e)}`);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		lastSessionId = ctx.sessionManager.getSessionId();
		dispatchedTab = Boolean(parseTabMarker(process.env[TAB_ENV_VAR])); // 与 watchdog 同口径
		ownSessionId = lastSessionId;
		lastActivityMs = Date.now();
		compactRequested = false;
		unifiedNextCompactAt = 0;
		lastBoardSignature = undefined; // 基线=现势（首个 input 搭便车时锚定，不回溯轰炸）
		lastStates = undefined;
		lastStructureKey = "";
		lastWakeFp = undefined; // 新会话基线：既有入向事件不回溯唤醒（首个合格 tick 锚定）
		void refreshOwnershipContext();
		sessionRef = {
			getSessionId: () => ctx.sessionManager.getSessionId(),
			getEntries: () => ctx.sessionManager.getEntries(),
			compact: (options?: unknown) => ctx.compact(options as never),
			compactP: () => {
				try {
					return Promise.resolve((ctx.compact as unknown as (o?: unknown) => unknown)());
				} catch (e) {
					return Promise.reject(e); // 内核同步抛出（如 compact 能力缺失）
				}
			},
		};
		// 单实例语义：session_start 只保留一个 ticker（扩展重载/重复装载不堆叠）。
		// 被派遣 tab 仍挂 ticker（GC/维护压缩），但 tick 内的 idle 推送按 dispatchedTab 禁用。
		if (ticker) clearInterval(ticker);
		ticker = setInterval(tick, resolveBoardTickMs(process.env));
		ticker.unref?.();
	});

	// 活动信号：输入/回合结束即刷新活动时刻，并解除本窗维护锁
	const markActivity = (): void => {
		lastActivityMs = Date.now();
		compactRequested = false;
	};

	pi.on("input", (_event, ctx) => {
		markActivity();
		// §8 搭便车（2026-11-11 定稿落地）：origin 被真实消息唤醒时判变注入页脚
		//（triggerTurn:false，随当前回合入上下文，不独立起回合）；计数没变零注入。
		// 替代退役的 ticker 周期门铃行——watchdog 恢复唯一主动敲门。
		try {
			// 被派遣 tab 不做搭便车（看板是 origin 面向物；tab 侧只留 /tab-board 手动查询）
			if (!dispatchedTab) {
				pushBoard({ getSessionId: () => ctx.sessionManager.getSessionId(), getEntries: () => ctx.sessionManager.getEntries() }, "input");
			}
		} catch {
			/* 投影不可用：放弃本次页脚，不干扰用户回合 */
		}
	});

	// turn_end 边界：门铃计数只在计数真变化时贴尾追加（ticker 已判变并经
	// pushCountsIfChanged 推送；此处仅 markActivity，不再原地改写历史条目）。
	(pi.on as unknown as (
		event: "turn_end",
		handler: (e: unknown, ctx: ExtensionContext) => Promise<{ entries: unknown[] } | undefined> | { entries: unknown[] } | undefined,
	) => void)("turn_end", (_event, ctx) => {
		markActivity();
		return undefined;
	});

	// 压缩成功后注入全量冻结快照（补录八拍板第③层；零 LLM、triggerTurn:false）：
	// 一次性恢复基线，之后不原地刷新；后续变化靠贴尾门铃计数行，明细看板
	// tab_board/portfolio 按需拉取。历史条目不再被 context_edit 改写，前缀
	// 缓存不再被看板打破。mailbox 注入管道（行动层）不受影响——本卡是显示层。
	pi.on("session_compact", (_event, ctx) => {
		lastSessionId = ctx.sessionManager.getSessionId();
		injectFrozenSnapshot(ctx);
	});

	/* ------------------------------------------------------------ */
	/* unified 压缩看板（DESIGN 压缩骨架节·拍板更新）                  */
	/* ------------------------------------------------------------ */


	/**
	 * unified 管线：骨架四段由受控 LLM 调用填槽（累积式，继承上一张卡）。
	 * 摘要落盘只含骨架段——明细段唯一载体是压缩后注入的活看板卡（自定义
	 * 消息条目，可被 context_edit 原地刷新；compaction 条目本身不是
	 * ContextEditableContent，无法原地刷新）。LLM 失败时骨架段为空，压缩
	 * 照常完成（活看板卡兜底明细）。
	 */
	// 结构化事件类型（与新旧版 pi 的 SessionBeforeCompactEvent 均兼容；本仓
	// node_modules 是 0.85.1 旧类型，不导出该事件类型，故本地声明 + 注册处收窄）
	type CompactEvent = {
		preparation: {
			messagesToSummarize: unknown[];
			firstKeptEntryId: string;
			tokensBefore: number;
			previousSummary?: string;
			settings: { reserveTokens: number };
		};
		branchEntries: unknown[];
		signal?: AbortSignal;
	};

	const buildUnified = async (
		event: CompactEvent,
		ctx: ExtensionContext,
	): Promise<{ skeleton: string; usage?: unknown }> => {
		buildBoardText(event.branchEntries, lastSessionId ?? "unknown"); // 顺带合并台账（活看板卡注入时取现势）
		const model = ctx.model;
		if (!model) return { skeleton: "" }; // 无模型：骨架空，明细由活看板卡兜底
		const prevCard = previousSkeleton(event.preparation.previousSummary);
		try {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			const apiKey = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.apiKey : undefined;
			const headers = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.headers : undefined;
			const { text, usage } = await generateSummaryWithUsage(
				convertToLlm(event.preparation.messagesToSummarize as never[]),
				model,
				event.preparation.settings.reserveTokens,
				apiKey,
				headers as Record<string, string> | undefined,
				event.signal,
				skeletonInstructions(prevCard),
				undefined,
				ctx.thinkingLevel,
				undefined,
				undefined,
				undefined,
				undefined,
				ctx.sessionManager.getSessionId(),
			);
			// 分拣员机械审计（补录三第 4 条）：缺段/空主线 → 本轮分拣失败，
			// 兜底 clamp 原文不清空（摘要内容保住，标注/分拣降级）；通过则回填 ⚠️ 标注，
			// 违规（旧条目未申报去向）记日志。
			const audit = auditSkeleton(text, prevCard);
			if (!audit.ok) {
				debugLog("[pi-project-switcher]", `骨架审计未过，clamp 原文兑底：${audit.reason}`);
				return { skeleton: clampSkeleton(text), usage };
			}
			// 去向存疑条目已由 auditSkeleton 标进卡内（⚠️去向存疑）；此处只留调试级诊断
			for (const v of audit.violations) debugLog("[pi-project-switcher]", `去向存疑：${v}`);
			return { skeleton: audit.skeleton, usage };
		} catch {
			// LLM 不可用/失败：骨架空，压缩照常完成（活看板卡兜底明细）
			return { skeleton: "" };
		}
	};

	(pi.on as unknown as (
		event: "session_before_compact",
		handler: (e: CompactEvent, ctx: ExtensionContext) => Promise<{ compaction: Record<string, unknown> } | undefined>,
	) => void)("session_before_compact", async (event, ctx) => {
		// 来源区分：仅扩展发起（/unified、TTL 维护置位）才拦截为 unified 摘要；
		// 原生 /compact、自动阈值/溢出压缩一律不拦截（内置自由摘要照常，
		// 压缩后由 session_compact 追加活看板卡兜底）。
		if (!consumeUnified()) return undefined;
		lastSessionId = ctx.sessionManager.getSessionId();
		const { skeleton, usage } = await buildUnified(event, ctx);
		return {
			compaction: {
				summary: buildUnifiedCard(skeleton, ""), // 只含骨架段；明细段=活看板卡
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				...(usage ? { usage } : {}),
				details: { unified: true, skeletonOnly: true, at: new Date().toISOString() },
			},
		};
	});

	// 手动独立命令：对当前会话跑一次 unified 管线并展示（不写入上下文）；
	// /compact 保留为内置自由摘要兑底。
	// /unified：直接发起真压缩（ctx.compact → session_before_compact unified
	// 管线落盘），压缩后上下文 = 骨架摘要 + 活看板卡，上下文骤降即时可见。
	// 与 /compact 的关系：/compact 是内置自由摘要兜底（不走 unified 管线），
	// 二者并存、语义不同，不做别名。预览（原行为）降级为 /unified --preview。
	pi.registerCommand("unified", {
		description:
			"Run a real compaction through the unified pipeline (skeleton summary + live tab board land in context). Use --preview to only render the card without touching context.",
		handler: async (args, ctx) => {
			// stale 纪律：ctx 读取收敛到 await 前，出口全部兜底。
			const preview = args.trim().split(/\s+/).includes("--preview");
			if (!preview) {
				try {
					requestUnified();
					// 真压缩：结果（骨架摘要+活看板卡）经压缩事件落盘。compact 的异步失败
					//（如「Already compacted / Nothing to compact (session too small)）
					// 不会同步抛，必须经 onError 接住，否则用户只见"已发起"却无压缩
					//（fire-and-forget 静默吞错，@95 诊断 2026-11-08）。
					ctx.compact({
						onError: (error: Error) => {
							unifiedNextCompactAt = 0; // 失败：撤销拦截标志，不劫持原生压缩
							const msg = error?.message ?? String(error);
							const nothing = /nothing to compact|already compacted|session too small/i.test(msg);
							notifyQuiet(
								ctx,
								nothing
									? `unified 压缩未执行：${msg}（当前上下文没有可压缩内容，稍后再试）`
									: `unified 压缩失败：${msg}`,
								"error",
							);
						},
					});
					notifyQuiet(ctx, "已发起 unified 压缩：完成后上下文 = 骨架摘要 + 活看板卡（/board 可随时看现势）。", "info");
				} catch {
					unifiedNextCompactAt = 0; // 发起失败：撤销拦截标志，不劫持原生压缩
					notifyQuiet(ctx, "unified 压缩发起失败（ctx 可能已失效）", "error");
				}
				return;
			}
			// --preview：旧 notify 预览，不改上下文
			lastSessionId = ctx.sessionManager.getSessionId();
			const entries = ctx.sessionManager.getEntries();
			const model = ctx.model;
			const registry = ctx.modelRegistry;
			const ui = ctx.ui;
			const boardText = buildBoardText(entries, lastSessionId ?? "unknown");
			let skeleton = "";
			if (model) {
				try {
					const auth = await registry.getApiKeyAndHeaders(model);
					const apiKey = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.apiKey : undefined;
					const messages = entries
						.map((e) => (e as { type?: string }).type === "message" ? (e as unknown as { message: unknown }).message : null)
						.filter((m): m is NonNullable<typeof m> => Boolean(m));
					const { text } = await generateSummaryWithUsage(
						convertToLlm(messages as never[]),
						model,
						4096,
						apiKey,
						undefined,
						undefined,
						skeletonInstructions(),
					);
					skeleton = text;
				} catch {
					skeleton = ""; // LLM 失败：纯看板兑底
				}
			}
			const card = buildUnifiedCard(skeleton, boardText);
			notifyQuiet(ui, card);
		},
	});

	pi.registerMessageRenderer<{ at?: string }>(MSG_BOARD, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : "";
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(raw, 0, 0));
		return box;
	});

	// 门铃计数行（补录八）：单行紧凑呈现，与快照卡同底色
	pi.registerMessageRenderer<{ at?: string }>(MSG_COUNTS, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : "";
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(raw, 0, 0));
		return box;
	});

	// 命名统一：/tab-board 为正名（与工具 tab_board 同名），/board 保留为废弃别名，两者同一 handler
	const boardCommandHandler = async (args: string, ctx: ExtensionContext) => {
		lastSessionId = ctx.sessionManager.getSessionId();
		// 台账对账 GC（补录十七，触发①看板渲染）：fire-and-forget，不阻塞渲染
		reconcileLedgersFireAndForget(
			debugLogger("[pi-project-switcher reconcile]"),
			process.env[BOARD_DIR_ENV_VAR],
		);
		// 归属判定上下文现势化（补录十九）：渲染前刷新，tmux 不可用降级保守
		await refreshOwnershipContext();
		const ui = ctx.ui;
		const flags = args.trim().split(/\s+/);
		// 视图入口合并（2026-11-11 用户拍板）：--full 为唯一历史展开开关；
		// --all 降为废弃别名（等价 --full，沿用 /board 别名处置惯例：先标注后删）。
		const full = flags.includes("--full") || flags.includes("--all");
		const legacyAll = flags.includes("--all") && !flags.includes("--full");
		// 一次性收敛（补录十八）：/tab-board --prune-legacy [--confirm]。默认 dry-run
		// 只算不写，打印将标记/跳过的行数与理由；--confirm 才写盘。幂等。
		if (flags.includes("--prune-legacy")) {
			const confirm = flags.includes("--confirm");
			try {
				const res = await pruneLegacyLedgers({ confirm });
				notifyQuiet(ui, pruneLegacySummary(res));
			} catch (err) {
				notifyQuiet(ui, `prune-legacy 失败：${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		// 无主快照 GC（补录二十）：/tab-board --gc-snapshots [--confirm]。默认 dry-run
		// 只列清单与理由；--confirm 才搬入 trash。幂等；台账行一律不碰。
		if (flags.includes("--gc-snapshots")) {
			const confirm = flags.includes("--confirm");
			try {
				const res = await gcOrphanSnapshots({ confirm });
				notifyQuiet(ui, gcSnapshotsSummary(res));
			} catch (err) {
				notifyQuiet(ui, `gc-snapshots 失败：${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		// 死信作废（BOARD-EVENTS-UNIFY §8）：/tab-board --void-stale [--confirm]。
		// 默认 dry-run 只列清单与理由；--confirm 才写 voided 标记 + void 事件。
		// 逻辑作废，物理删除一行一条都不做；幂等。
		if (flags.includes("--void-stale")) {
			const confirm = flags.includes("--confirm");
			try {
				const res = voidStaleDeliveries({ confirm, log: debugLogger("[pi-project-switcher void-stale]") });
				notifyQuiet(ui, voidStaleSummary(res));
			} catch (err) {
				notifyQuiet(ui, `void-stale 失败：${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		// blob GC（BOARD-EVENTS-UNIFY §2-4/§12 P3a）：/tab-board --gc-blobs [--confirm]。
		// 默认 dry-run 只列清单与理由；--confirm 才删零引用且超保留期的 blob
		// （只动 blobs/，台账/投递/事件记录一个字节不碰）。幂等。
		if (flags.includes("--gc-blobs")) {
			const confirm = flags.includes("--confirm");
			try {
				const res = gcBlobs({ confirm, log: debugLogger("[pi-project-switcher gc-blobs]") });
				notifyQuiet(ui, gcBlobsSummary(res));
			} catch (err) {
				notifyQuiet(ui, `gc-blobs 失败：${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		const text = buildBoardText(ctx.sessionManager.getEntries(), lastSessionId ?? "unknown", { allHistory: full });
		notifyQuiet(ui, legacyAll ? `${text}\n（--all 已废弃：等价 --full，后续版本移除；请改用 --full）` : text);
	};

	/** gc-snapshots 结果摘要（dry-run 与 confirm 同一文案骨架）。 */
	function gcSnapshotsSummary(res: GcSnapshotsResult): string {
		if (res.skippedRound) {
			return `gc-snapshots：整轮跳过（${res.skippedRound}），未读写任何文件`;
		}
		const mode = res.written ? `已入 trash（${res.trashDir ?? "?"}）` : "dry-run（加 --confirm 才入 trash）";
		const lines = [
			`gc-snapshots：将清理 ${res.candidates.length} 个无主快照，跳过 ${res.skipped.length} 个（${mode}）`,
			...res.candidates.slice(0, 20).map((r) => `- [将清理] ${r.file}（label=${r.label}）${r.reason}`),
			...(res.candidates.length > 20 ? [`- …另有 ${res.candidates.length - 20} 个`] : []),
			...res.skipped.slice(0, 10).map((r) => `- [跳过] ${r.file}（label=${r.label}）：${r.reason}`),
		];
		return lines.join("\n");
	}

	/** gc-blobs 结果摘要（dry-run 与 confirm 同一文案骨架）。 */
	function gcBlobsSummary(res: BlobGcResult): string {
		if (res.skippedRound) {
			return `gc-blobs：整轮跳过（${res.skippedRound}），未读写任何文件`;
		}
		const mode = res.deleted > 0 ? `已删除 ${res.deleted} 个` : "dry-run（加 --confirm 才删除）";
		const lines = [
			`gc-blobs：将清理 ${res.candidates.length} 个零引用过期 blob，跳过 ${res.skipped.length} 个（${mode}）`,
			...res.candidates.slice(0, 20).map((r) => `- [将清理] ${r.bodyRef.slice(0, 12)}…（${r.size}B）${r.reason}`),
			...(res.candidates.length > 20 ? [`- …另有 ${res.candidates.length - 20} 个`] : []),
			...res.skipped.slice(0, 10).map((r) => `- [跳过] ${r.bodyRef.slice(0, 12)}…：${r.reason}`),
		];
		return lines.join("\n");
	}

	/** void-stale 结果摘要（dry-run 与 confirm 同一文案骨架）。 */
	function voidStaleSummary(res: VoidStaleResult): string {
		const mode = res.written > 0 ? `已写盘（void ${res.written} 条）` : "dry-run（加 --confirm 才写盘）";
		const lines = [
			`void-stale：将作废 ${res.candidates.length} 条陈旧投递，跳过 ${res.skipped.length} 条（${mode}）`,
			...res.candidates.slice(0, 20).map((r) => `- [将作废] ${r.id}（tab=${r.tab}，${r.settledAt}）${r.reason}`),
			...(res.candidates.length > 20 ? [`- …另有 ${res.candidates.length - 20} 条`] : []),
			...res.skipped.slice(0, 10).map((r) => `- [跳过] ${r.id}（tab=${r.tab}）：${r.reason}`),
		];
		return lines.join("\n");
	}

	/** prune-legacy 结果摘要（dry-run 与 confirm 同一文案骨架）。 */
	function pruneLegacySummary(res: PruneLegacyResult): string {
		if (res.skippedRound) {
			return `prune-legacy：整轮跳过（${res.skippedRound}），未读写任何台账`;
		}
		const mode = res.written ? "已写盘" : "dry-run（加 --confirm 才写盘）";
		const lines = [
			`prune-legacy：将标记 ${res.planned.length} 行，跳过 ${res.skipped.length} 行（${mode}）`,
			...res.planned.slice(0, 20).map((r) => `- [将标记] ${r.label}（${r.file}）${r.reason}`),
			...(res.planned.length > 20 ? [`- …另有 ${res.planned.length - 20} 行`] : []),
			...res.skipped.slice(0, 10).map((r) => `- [跳过] ${r.label}：${r.reason}`),
		];
		return lines.join("\n");
	}
	pi.registerCommand("tab-board", {
		description: "Render the deterministic tab lifecycle board (dispatch/receipt/self-exit)",
		handler: boardCommandHandler,
	});
	pi.registerCommand("board", {
		description: "(deprecated alias of /tab-board, 将移除) Render the deterministic tab lifecycle board",
		handler: boardCommandHandler,
	});

	/* ------------------------------------------------------------ */
	/* portfolio 只读工具（DESIGN §7 Phase 7：任务台账结构化查询）      */
	/* ------------------------------------------------------------ */
	// 场地兼容：老测试桩/降级环境可能没有 registerTool —— 有才注册（只读工具，缺了不影响看板）
	if (typeof pi.registerTool === "function")
		pi.registerTool({
			name: "portfolio",
		label: "Task portfolio ledger (read-only)",
		description:
			"Read-only structured view of the deterministic tab lifecycle ledger (§7 Phase 7): every dispatched tab incl. exited ones, " +
			"with per-tab status (running/reported/exited), report outcome & changes (commit), open items, pending questions, and an event " +
			"timeline (question/answered/report/exited). Zero-LLM; rebuilt from session entries + persisted board ledgers + live snapshots, " +
			"so it survives restarts and context compaction. Pass tab=<label> to narrow to one tab (exact or prefix match); omit for all.",
		parameters: Type.Object({
			tab: Type.Optional(Type.String({ description: "Optional tab label filter (exact or prefix match)." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				lastSessionId = ctx.sessionManager.getSessionId();
				await refreshOwnershipContext(); // 活窗计数现势化（2026-11-11 拍板：只数真实活跃窗口）
				const entries = ctx.sessionManager.getEntries();
				const { records } = collectRecords(entries, lastSessionId ?? ctx.sessionManager.getSessionId(), cachedOwnershipContext()); // 只读：不落盘台账
				const filter = params.tab?.trim();
				const selected = filter
					? records.filter((r) => r.label === filter || r.label.startsWith(filter))
					: records;
				// §6 投递→处置时间线（补录十七）：处置账本记录并入时间线
				const dispositions = Object.values(loadMergedDeliveryLedger(lastSessionId ?? "unknown").deliveries);
				const view = portfolioView(selected, extractTabEvents(entries), new Date().toISOString(), dispositions);
				if (filter && selected.length === 0) {
					const known = records.map((r) => r.label).join(", ") || "(none)";
					return textResult(`No tab matches "${filter}". Known labels: ${known}`);
				}
				// 未读层销读（2026-11-11 拍板）：portfolio 定点查询 = origin 实际查看过
				// 该 tab → 该 tab 全部未读投递销读（机械，零 LLM）
				if (filter) {
					const proj = readProjection();
					if (!proj.degraded) {
						for (const r of selected) {
							const t = proj.tabs.get(r.label);
							if (!t) continue;
							// tab 级 read（2026-11-11 复审附带）：经 portfolio 定点查看同样要销
							// 异常未读/退场未读（非投递类），与「拉取实际返回即销」同口径。
							try {
								emitEvent({ type: "read", tab: r.label, ...(t.sessionId ? { sessionId: t.sessionId } : {}), ...(r.project ? { project: r.project } : {}), by: "origin" }, {});
							} catch {
								/* 销读失败不致命 */
							}
							for (const u of t.unacked.values()) {
								if (!t.readDeliveryIds.has(u.id)) {
									try {
										emitEvent({ type: "read", tab: r.label, ...(t.sessionId ? { sessionId: t.sessionId } : {}), ...(r.project ? { project: r.project } : {}), deliveryId: u.id, by: "origin" }, {});
									} catch {
										/* 销读失败不致命 */
									}
								}
							}
						}
					}
				}
				// 单 1 必修 3：账实对账（缺失投递 = 事件里没有、账本里有）随结构化结果回报
				const rec = reconcileDeliveryEvents({ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT });
				const withReconcile = rec.missing.length > 0 || rec.skipped
					? {
							...view,
							reconcile: {
								lostDeliveries: rec.missing.length,
								reportedThisRun: rec.reported,
								tabs: [...new Set(rec.missing.map((m) => m.tab))],
								...(rec.skipped ? { skipped: rec.skipped } : {}),
							},
						}
					: view;
				return textResult(JSON.stringify(withReconcile, null, 2));
			} catch (err) {
				return textResult(`Error building portfolio: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});
}
