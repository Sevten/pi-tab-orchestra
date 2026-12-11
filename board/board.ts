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
 * - 手动查看：/tab-board 即时提取 + 渲染；/unified 对当前会话跑一次 unified
 *   管线并展示（不写入上下文）。（2026-11-13 重构单 A：unified 管线机件拆至
 *   unified-compaction.ts，本模块只经工厂接线；职责归“确定性看板”。）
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

import { debugLog, debugLogger } from "../core/debug.ts";
import { notifyQuiet, textResult } from "../core/ui-util.ts";
import { RoleGateVisibilityCounter, resolveRoleGateVisibilityN, ROLE_GATE_VISIBILITY_HINT as ROLE_GATE_HINT } from "../domain/role-gate-visibility.ts";
import { createUnifiedCompaction } from "../domain/unified-compaction.ts";
import { settleStaleAccepted } from "../domain/stale-settle.ts";
import { buildOwnershipModel, rowSessionIdOf, type WindowOwnershipModel } from "../domain/window-ownership.ts";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	BOARD_RECENT_ENV_VAR,
	resolveRecentWindowMs,
	BOARD_TICK_ENV_VAR,
	resolveIdlePushMin,
	presentedAnomaly,
	allowWakeTurn,
	resolveBoardTickMs,
	extractTabRecords,
	dropStaleLabelReport,
	mergeIntoLedger,
	mergeSnapshots,
	ledgerView,
	type LedgerTab,
	structuredLedgerView,
	LEDGER_OUTPUT_SCHEMA,
	extractTabEvents,
	pruneLedger,
	renderBoard,
	countsStateOf,
	countsKey,
	countsOf,
	boardZones,
	isLiveOrDebtRow,
	splitLocatablePending,
	countPendingDeliveries,
	mechPhaseOf,
	emptyLedger,
	idleRoleGate,
	errorPauseGate,
	violationGate,
	errStreakHighWaterMark,
	rebuildPresentedAnomaly,
	type AnomalyWindowContext,
	type BoardLedger,
	type TabRecord,
	type TabStatus,
} from "../domain/board/board-render.ts";
import { STATE_ROOT, STATE_ROOT_ENV_VAR, readSnapshotFile, sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { fmtDuration } from "../core/ui-util.ts";
import { MAILBOX_DIR } from "../delivery/mailbox.ts";
import { scanAnomalySignals } from "../watchdog/watchdog.ts";
import { readEvents, emitEvent, projectForTab, projectSlug, DEGRADED_DIR_NAME, UNKNOWN_PROJECT_SLUG } from "../core/events.ts";
import { eventFaceSelfProbe } from "../core/event-probe.ts";
import { resolveThresholds } from "../domain/watchdog-core.ts";
import { parseListWindows, LIST_FORMAT, insideTmux } from "../infra/tabs.ts";
import { adapter, adapterInjected, listWindowsViaAdapter, liveWindowIdsViaAdapter } from "../infra/tmux-adapter.ts";
import { physicalKeyOf, type RegistryRowPhysicalKey } from "../domain/registry.ts";
import { dispatchedForm, resolveCallerIdentity, selfTabRecordBySession } from "../core/self-tab.ts";
import { selfDeliverSessionIds } from "../domain/projection.ts";
import { readPinnedRole } from "./pm-charter.ts";
import { readViolationState, violationWakeHint, type ViolationState } from "../domain/violation-state.ts";
import {registryPath, openRegistry, planEmptySeatSweep, planDeadRowSweep, duplicateSessionIds} from "../domain/registry.ts";
import { resolveRole, pinnedRoleOf } from "../domain/role.ts";
import { resolveBoardScope, filterBoardRowsByScope, scopeGlobalRequested, prepareBoard, filterWakeRowsByScope, filterAnomalyLabelsByScope, wakeRowKey, type BoardScope } from "../domain/scope.ts";
// 看板结构重构单（board-restructure S2，2026-11-30）：三消费线收敛 State.tick——
// 一次 snapshot + buildBoardModel + 同 tickMs memo（I1 同 tick 同快照机械保证）。
import { buildBoardModel, boardModelToLedgerView, type BoardModel, type BoardView, type BoardModelInput } from "../domain/board/model.ts";
import { judgeBoardInject, type BoardBaseline } from "../domain/board/inject-judge.ts";
import { diffChangeSegments, changeKeyHash, type BoardChangeSegments } from "../domain/board/board-render.ts";
import { sameRepoSafe } from "../domain/scope.ts";

/**
 * 瘦身主键映射派生（identity-key-unify 单，2026-12-05；guard-unify 腿 B 收口为
 * 唯一形态）：主键 = sessionId（身份唯一主键；label 是从属属性，label→project
 * 映射已删）。无 sid 行不瘦身（保守全列）。纯函数可单测。
 */
export function foreignPmSessionMapByRows(
	rows: Array<{ project?: string; releasedAt?: string; role?: "pm" | "worker"; sessionId?: string | null }>,
	homeProject: string,
): Map<string, string> {
	const out = new Map<string, string>();
	for (const t of rows) {
		if (t.role !== "pm" || !t.project) continue;
		if (sameRepoSafe(t.project, homeProject)) continue; // own-project PM rows never slim (declared identity)
		const sid = typeof t.sessionId === "string" ? t.sessionId.trim() : "";
		if (sid) out.set(sid, t.project);
	}
	return out;
}

/** hash 留痕兜底（导入环安全：changeKeyHash 失败降级为空）。 */
function changeKeyHashSafe(segs: BoardChangeSegments): string {
	try {
		return changeKeyHash(segs);
	} catch {
		return "";
	}
}

/**
 * identity-key-unify 单（2026-12-05）：无 sessionId 看板行的台账记录回落查找——
 * 行 identityKey 未命中（该行无 sessionId）时，按行 label 在 bucket.labels 别名
 * 集里找唯一匹配的 bucket（考古行兼容；多义不猜 = undefined）。
 */
function byTabFallback(
	byIdentity: Map<string, { records: DeliveryRecord[]; labels: Set<string> }>,
	label: string,
): DeliveryRecord[] | undefined {
	if (!label) return undefined;
	const hits: DeliveryRecord[][] = [];
	for (const b of byIdentity.values()) if (b.labels.has(label)) hits.push(b.records);
	return hits.length === 1 ? hits[0] : undefined;
}

/** 尾斜杠归一（board-scope projectKey 同款前段；指纹反查用最小实现）。 */
const stripTail = (p: string): string => p.replace(/[\\/]+$/, "");
import { resolveStewardRef } from "../core/breadcrumbs.ts";
import { snapshotFreshSessions } from "./reconcile.ts";
import {
	readBoardLedgerSnapshot,
	tabDispositions,
	type DeliveryLedger,
	type DeliveryRecord,
} from "../domain/dispositions.ts";
// BOARD-EVENTS-UNIFY P2：读侧投影（TabView/DebtView 由事件日志 fold；degraded 保守降级）
import { readProjection, projectionRowFor, unansweredQuestions, TERMINAL_PHASES, type ProjectionResult, type ProjectionTab } from "../domain/projection.ts";
import { getBlob, type TabEvent } from "../core/events.ts";
import { readAllDeliverEvents } from "../domain/taskbook.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";
import type { TabCounts, IdentityTag } from "../domain/board/board-render.ts"; // §15 门铃行带名差集（进/出计数）
import { identityTagResolver, identityTagOf, type SelfBudgetTag } from "../domain/board/board-render.ts";
import { applyEventOverlay } from "../domain/dispositions.ts";
import { identityKeyOf } from "../domain/identity-key.ts"; // identity-key-unify 单：身份归一键唯一出处
import { isToleratedSelfObligation, isObligationInScope, pendingObligations, obligationChangeSegments, type Obligation } from "../domain/obligations.ts";
import { findOriginSessionFile } from "../delivery/delivery.ts";

/** 终态台账相位集（事件叠加可覆盖的目标；orphan-snapshot 是渲染层视图不劫）。 */
const TERMINAL_TAB_STATUS: ReadonlySet<string> = new Set(["exited", "closed", "dead-inferred"]);

/**
 * F2 scope input: dlId -> origin (dispatcher) session id, built from the same
 * cross-slug event stream (downlink events carry sender.sessionId). One pass,
 * mtime-cached per root — the obligation query itself re-reads report events
 * every tick, so this map must stay cheap; the 5s TTL mirrors other low-freq
 * disk re-reads (budget/unattended style). Map miss = provenance unknown.
 */
let downlinkOriginCache: { root: string; at: number; map: Map<string, string> } | null = null;
const DOWNLINK_ORIGIN_TTL_MS = 5000;
export function buildDownlinkOriginMap(stateRoot: string): Map<string, string> {
	const now = Date.now();
	if (downlinkOriginCache && downlinkOriginCache.root === stateRoot && now - downlinkOriginCache.at < DOWNLINK_ORIGIN_TTL_MS) {
		return downlinkOriginCache.map;
	}
	const map = new Map<string, string>();
	try {
		const eventsDir = join(stateRoot, "events");
		if (existsSync(eventsDir)) {
			for (const d of readdirSync(eventsDir, { withFileTypes: true })) {
				if (!d.isDirectory() || d.name === DEGRADED_DIR_NAME || d.name === UNKNOWN_PROJECT_SLUG) continue;
				try {
					for (const e of readEvents(join(eventsDir, d.name))) {
						if (e.type !== "downlink") continue;
						const dlId = typeof e.downlinkId === "string" ? e.downlinkId : "";
						const sender = (e.sender ?? {}) as { sessionId?: unknown };
						// Downlink events address the RECEIVER on sessionId; the sender
						// (dispatching session) travels on originSessionId (dispatch
						// context line ①) or sender.sessionId (envelope copy).
						const origin =
							(typeof e.originSessionId === "string" && e.originSessionId) ||
							(typeof sender.sessionId === "string" && sender.sessionId) ||
							"";
						if (dlId && origin) map.set(dlId, origin);
					}
				} catch {
					/* one broken slug: skip */
				}
			}
		}
	} catch {
		/* unreadable events dir: empty map = provenance unknown (fail-closed) */
	}
	downlinkOriginCache = { root: stateRoot, at: now, map };
	return map;
}

/**
 * dqfix unit (2026-12-08): pending-ghost suppression for terminal rows.
 * A closed/exited row must not render pending counts: the projection keeps
 * unacked entries on close deliberately (audit face), but the count/render
 * face zeroes them - obligations of a dead tab surface via the debt zone,
 * not the pending column. Pure face so the board-model test can lock it.
 */
export function pendingCountsForTerminalRow(
	status: string | undefined,
	pending: { inCount: number; inQuestions: number },
): { inCount: number; inQuestions: number } {
	return TERMINAL_TAB_STATUS.has(status ?? "") ? { inCount: 0, inQuestions: 0 } : pending;
}
import { annotateSnapshotRunning, livenessViewFromListWindowsOutput, type OwnershipContext, type OwnershipSummary } from "../domain/reconcile-core.ts";
import type { LivenessView } from "../domain/liveness.ts";
import { isTestEnv } from "../core/test-guard.ts";
import { reconcileLedgersFireAndForget, pruneLegacyLedgers, type PruneLegacyResult } from "./reconcile.ts";
import { gcOrphanSnapshots, maybeAutoGcSnapshots, setSnapshotGcRoleGate, type GcSnapshotsResult } from "../infra/gc-snapshots.ts";
import { gcBlobs, type BlobGcResult } from "../infra/gc-blobs.ts";
import { voidStaleDeliveries, type VoidStaleResult } from "../infra/void-stale.ts";
// 无人值守（C 单，2026-11-30 拍板，规格 §五）：idle 注入准入判据取数口。
import { initUnattendedFromEnv, isUnattendedForProject, refreshUnattendedFromDisk, setUnattendedForProject } from "../domain/unattended.ts";
import { guardWindowActive } from "../domain/guard-off.ts";
import { getBudgetOverride, initBudgetOverrideFromDisk, refreshBudgetOverrideFromDisk } from "../domain/bash-budget.ts";
// module load: load the per-project map cache only (no session yet, no seeding);
// session_start re-inits with the resolved project. Pure cache warm, no write.
try { refreshUnattendedFromDisk(); } catch { /* fail-safe: consumers default off */ }
initBudgetOverrideFromDisk(); // 持久化单（2026-12-08）：盘为真值源——文件存在读盘（重启/版本漂移不再静默回默认），无文件落盘缺省 null

/** 自定义消息类型（registerMessageRenderer 共用）。 */
export const MSG_BOARD = "tab-board";
/** 注入卡载体类型（idle 免检尾巴 / input 搭便车卡；board-inject-parity 单 2026-11-27：
 *  协议标识不进呈现面——renderer 已注册，呈现只画正文）。 */
export const MSG_COUNTS = "tab-counts";
/** 门铃计数行消息类型（补录八：常态注入唯一载体，贴尾追加不原地改）。 */
/** 纪律回顾卡类型（回顾注入已退役 2026-11-23 拍板；类型保留供旧会话回放渲染）。 */
export const MSG_VIOLATION_RECALL = "tab-violation-recall";
/** 纪律提醒卡类型（纪律提醒通道改造 2026-11-22：独立系统卡，不进 tool_result）。 */
export const MSG_DISCIPLINE_NOTICE = "discipline-notice";

/** 台账目录覆盖（集成测试/场地隔离用）。 */
export const BOARD_DIR_ENV_VAR = "PI_TAB_ORCHESTRA_BOARD_DIR";
/** 台账 TTL（毫秒）：环境变量可覆盖，默认 14 天。 */
export const BOARD_TTL_ENV_VAR = "PI_TAB_ORCHESTRA_BOARD_TTL_MS";
const DEFAULT_TTL_MS = 14 * 24 * 3600 * 1000;

/* ------------------------------------------------------------ */
/* 归属判定上下文（补录十九）：缓存 + 异步刷新                        */
/* ------------------------------------------------------------ */

/**
 * 归属判定上下文缓存：tmux 调用是异步的，而 collectRecords 的主要调用方
 * （ticker 门铃计数、压缩前快照）是同步路径——取最近一次刷新的现势缓存。
 * 初始/不可用时 available=false（保守：不做归属判定，页脚标注核对不可用）。
 */
let ownershipCtxCache: OwnershipContext = { windowIdBySessionId: new Map(), tabIdBySessionId: new Map(), aliveWindowIds: new Set(), available: false };
/** 本会话窗（TMUX_PANE）的 tmux 序号（拍板②：新建窗口即有行有 id；undefined = 非 tmux/未刷新）。 */
let selfWindowIndex: number | undefined;
/** 归属上下文最近一次刷新时刻（单 13 TTL 刷新用；0 = 从未刷新）。 */
let ownershipCtxFetchedAt = 0;
/** 归属上下文 TTL 默认：5 分钟。长空闲窗内 origin 不再持一次性快照跑到天荒地老。 */
export const OWNERSHIP_TTL_DEFAULT_MS = 5 * 60_000;

function cachedOwnershipContext(): OwnershipContext | undefined {
	return ownershipCtxCache.available ? ownershipCtxCache : undefined;
}

/**
 * 异常标记的窗口持有前提上下文（补录四十一）：与收藏的归属上下文同源，
 * 但**不做 available 判定**——`OwnershipSummary.available=false` 时行区仍保守全计活窗，
 * 异常标记必须同步保守（undefined = 全认，行为同旧版）；tmux 可用时才真判持有。
 * 只暴露纯判定需要的三件（label→windowId / 存活 windowId / legacy 第二判定路径）。
 */
function anomalyWindowContext(): AnomalyWindowContext | undefined {
	if (!ownershipCtxCache.available) return undefined;
	// U1: the judgment face only knows the pid primitive; the ctx triple is retired payload (shape compat).
	return {
		windowIdBySessionId: ownershipCtxCache.windowIdBySessionId ?? new Map(),
		aliveWindowIds: ownershipCtxCache.aliveWindowIds ?? new Set(),
		...(ownershipCtxCache.fresh ? { fresh: ownershipCtxCache.fresh } : {}),
		stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT,
	};
}

/**
 * 刷新归属判定上下文（异步，fire-and-forget）：tmux list-windows -a 取存活
 * windowId 集合 + 窗口名集合；registry 供 label→windowId 映射；快照新鲜度
 * 扫描供 legacy 第二判定路径（复用 reconcile 同源函数，口径不漂移）。
 * tmux 失败 → available=false（保守，不误判无主）。
 */
export async function refreshOwnershipContext(): Promise<OwnershipContext> {
	try {
		const r = await listWindowsViaAdapter();
		if (r.code !== 0) {
			logGateDebug(`ownership refresh failed: tmux exit ${r.code}`);
			ownershipCtxCache = { windowIdBySessionId: new Map(), tabIdBySessionId: new Map(), aliveWindowIds: new Set(), available: false };
			ownershipCtxFetchedAt = Date.now();
			return ownershipCtxCache;
		}
		const wins = parseListWindows(r.stdout);
		const reg = openRegistry(registryPath()).load();
		// 归属模型单一装配器（2026-11-24 归属判定重构单）：存活三件套 + 序号映射
		// + 本会话窗（TMUX_PANE 自证）一次装配，不再手拼（序号列键=label，反查补丁退役）。
		const m = buildOwnershipModel({ windows: wins, registryRows: reg, selfPane: process.env.TMUX_PANE, freshSessions: snapshotFreshSessions() });
		selfWindowIndex = m.selfWindow?.index;
		lastOwnershipModel = m;
		ownershipCtxCache = {
			windowIdBySessionId: m.windowIdBySessionId,
			tabIdBySessionId: m.tabIdBySessionId,
			aliveWindowIds: m.aliveWindowIds,
			fresh: m.fresh,
			available: true,
			// tab-id 单（2026-11-30）：序号列取数源 = tabIdBySessionId（T 号口径，键 = sessionId）。
		};
		ownershipCtxFetchedAt = Date.now();
		// 存活反投影同步装配（ownership-facts-reprojection 单①）：同一份 tmux 清单
		// 复用（list-windows 输出已在手），不再另起 tmux 调用；失败不阻断归属刷新。
		try {
			livenessCtxCache = livenessViewFromListWindowsOutput(r.stdout);
		} catch {
			livenessCtxCache = undefined;
		}
	} catch (e) {
		try {
			emitEvent(
				{ type: "wake-gate", reason: "ownership-refresh-failed", source: "idle", note: (e instanceof Error ? e.message : String(e)).slice(0, 200), by: "board" },
				{ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT },
			);
		} catch { /* trace face unavailable */ }
		logGateDebug(`ownership refresh failed: ${e instanceof Error ? e.message : String(e)}`);
		selfWindowIndex = undefined;
		lastOwnershipModel = undefined;
		ownershipCtxCache = { windowIdBySessionId: new Map(), tabIdBySessionId: new Map(), aliveWindowIds: new Set(), available: false };
		ownershipCtxFetchedAt = Date.now();
	}
	return ownershipCtxCache;
}

/** 归属模型最近一次装配结果（2026-11-24 重构单；undefined = tmux 不可用/未刷新）。 */
let lastOwnershipModel: WindowOwnershipModel | undefined;

/** 存活反投影视图缓存（同上：undefined = tmux 不可用/未刷新；与归属上下文同拍刷新）。 */
let livenessCtxCache: LivenessView | undefined;

/** 测试注入在位标记（guard-unify-A 测试隔离单 2026-12-05）：true = 测试显式注入过视图。 */
let livenessInjectedForTest = false;

/** 测试/诊断面：归属模型单一真源出口（渲染核对三态/序号列取数消费）。 */
export function cachedOwnershipModel(): WindowOwnershipModel | undefined {
	return lastOwnershipModel;
}

/**
 * 存活反投影视图出口（装配体/工具链取数；undefined = tmux 不可用/未刷新）。
 * 测试密封（guard-unify-A 测试隔离单 2026-12-05）：测试环境（isTestEnv 口径）下
 * 真机 liveness 视图不得流入渲染/判定——parity fixture 的 windowId 与真机 tmux
 * 共用窗 id 空间，displayLabelFix/windowNameFix 按 windowId 反查会把真机窗名灌进
 * test assembly (PM acceptance triple-fail root cause). Seal surface = this exit
 * (all three consumer lines route through here, single-point closure).
 * Explicit test-injection exception (setLivenessViewForTest). Production unchanged.
 */
export function cachedLivenessView(): LivenessView | undefined {
	// withAdapter() injection takes precedence (the adapter scope IS the seam —
	// leg 2 part B retired the old override parameter in its favor).
	if (adapterInjected()) return adapter().alive();
	if (isTestEnv() && !livenessInjectedForTest) return undefined;
	return livenessCtxCache;
}

/** 测试面：注入存活反投影视图桩（undefined 恢复真实缓存并解除注入密封）。 */
export function setLivenessViewForTest(v: LivenessView | undefined): void {
	livenessCtxCache = v;
	livenessInjectedForTest = v !== undefined;
}

/** 测试/诊断面：归属上下文最近一次刷新时刻（0 = 从未刷新）。 */
export function ownershipCacheFetchedAt(): number {
	return ownershipCtxFetchedAt;
}

/** 测试/诊断面：本会话窗 tmux 序号（拍板②：序号列=实窗 id；undefined = 非 tmux/未刷新）。 */
export function ownershipSelfWindowIndex(): number | undefined {
	return selfWindowIndex;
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

/** Event-face self-probe interval (evfix unit 2026-12-08): default 60m; 0 = off. */
const EVENT_PROBE_INTERVAL_DEFAULT_MS = 60 * 60_000;
let lastEventProbeAt = 0;

/** Low-frequency tick call: write->readback self-proof (one write + one read; persists only on degradation). */
export function maybeRunEventProbe(now = Date.now()): void {
	const raw = Number(process.env["PI_PPS_EVENT_PROBE_MS"] ?? EVENT_PROBE_INTERVAL_DEFAULT_MS);
	if (!Number.isFinite(raw) || raw <= 0) return; // 0 = off
	if (now - lastEventProbeAt < raw) return;
	lastEventProbeAt = now;
	try {
		eventFaceSelfProbe({});
	} catch {
		/* probe never breaks the tick; failure already persisted by the probe itself */
	}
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
 */

/** 本机全部状态快照压成看板需要的最小形状（含补录二在跑统计字段 + 补录四错误栏 + 补录十一来源判定）。 */
export function currentSnapshots(): {
	label: string; sessionId?: string; project: string; phase: string; lastEventAt?: string;
	turns?: number; startedAt?: string; segmentStartAt?: string; segmentTurns?: number; segmentEndAt?: string;
	ctxPercent?: number | null; lastAction?: string; model?: string; lastTools?: { tool: string; summary: string; at: string; ok: boolean }[];
	errStreak?: number; lastError?: { message: string; at: string }; dispatched?: boolean;
	/** 当前在跑的工具调用（单 B #3：看板行调用态数据源，2026-11-23 拍板）。 */
	currentTool?: { tool: string; summary: string; startedAt: string };
	/** tool-loop 采集环（退化模式矩阵单：最新输出列重复计数数据源）。 */
	loopRing?: { tool: string; normalized: string; outputHash: string; stateSig?: string }[];
	/** B 类标记采集（退化模式矩阵单：信息层标记数据源）。 */
	bMarkers?: { fileTouchCounts: Record<string, number>; sawVerification: boolean; doneClaimed: boolean };
}[] {
	const out: {
		label: string; sessionId?: string; project: string; phase: string; lastEventAt?: string;
		turns?: number; startedAt?: string; segmentStartAt?: string; segmentTurns?: number; segmentEndAt?: string;
		ctxPercent?: number | null; lastAction?: string; model?: string; lastTools?: { tool: string; summary: string; at: string; ok: boolean }[];
		errStreak?: number; lastError?: { message: string; at: string }; dispatched?: boolean;
		currentTool?: { tool: string; summary: string; startedAt: string };
		loopRing?: { tool: string; normalized: string; outputHash: string; stateSig?: string }[];
		bMarkers?: { fileTouchCounts: Record<string, number>; sawVerification: boolean; doneClaimed: boolean };
	}[] = [];
	// 现取 env（STATE_ROOT 常量模块首载冻结：测试/换根场地会读到错误目录）
	const root = process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT;
	// U4 (DELIVERY-LOOP section 4.7): the board reads snapshots PER REGISTRY ROW
	// (ctl/<S> per row), not by readdir of the whole ctl directory (250+ stale
	// residue files). Snapshots of sessions without a row are invisible here -
	// under U4 every live process has a row (session_start rules 1-5), so a
	// rowless snapshot is residue by construction; the GC sweeper owns it.
	try {
		const rowSids = openRegistry(registryPath()).load()
			.map((t) => rowSessionIdOf(t))
			.filter((sid): sid is string => Boolean(sid));
		for (const id of [...new Set(rowSids)]) {
			const s = readSnapshotFile(root, id);
			if (!s) continue;
			const last = s.lastTools[s.lastTools.length - 1];
			out.push({
				label: s.label,
				sessionId: s.sessionId,
				// manifest leg 2 (board slug): display the declared hub name - a code/
				// worker row shows pi-tab-orchestra, not code. Undeclared falls back to
				// basename (current behavior).
				project: projectSlug(s.project || "") || s.project,
				phase: s.phase,
				lastEventAt: s.lastEventAt,
				turns: s.turnCount,
				startedAt: s.startedAt,
				// 任务段口径（2026-12-01 拍板）：段字段透传（快照层单一来源）。
				...(s.segmentStartAt ? { segmentStartAt: s.segmentStartAt } : {}),
				...(typeof s.segmentTurns === "number" ? { segmentTurns: s.segmentTurns } : {}),
				...(s.segmentEndAt ? { segmentEndAt: s.segmentEndAt } : {}),
				// 追加②：lastTools 透传（四层降级②历史工具取数源）。
				...(s.lastTools?.length ? { lastTools: s.lastTools } : {}),
				ctxPercent: s.usage.contextLevel,
				...(last ? { lastAction: last.tool } : {}),
				...(s.model ? { model: s.model } : {}),
				...(s.apiFailStreak > 0 ? { errStreak: s.apiFailStreak } : {}),
				...(s.lastError ? { lastError: s.lastError } : {}),
				...(s.dispatched ? { dispatched: true } : {}),
				...(s.currentTool ? { currentTool: { ...s.currentTool } } : {}),
				...(s.loopRing?.length ? { loopRing: s.loopRing } : {}),
				...(s.bMarkers ? { bMarkers: s.bMarkers } : {}),
			});
		}
	} catch {
		/* 快照读不到就只靠台账 */
	}
	return out;
}

/**
 * 取数单一来源（收敛任务 2026-11-08）：提取 + 台账合并（TTL 清理）+ 快照合并。
 * /tab-board、活看板卡、agent 工具（tab_board/tab_ledger）全部经此函数取数——
 * 任何视图的字段口径（含 ctx%）从这里出发，不再各自拼装。只读不落盘；
 * 落盘由 renderBoardText（渲染路径）负责。
 */
export interface BoardRecordOptions {
	/** 自产回执排除（2026-11-22 单）。 */
	excludeDeliverSessionIds?: ReadonlySet<string>;
	/** 本会话会话 id（指纹层豁免；board-ledger-unify 单②：投影读参数并入本函数——物理上只存在一次投影读调用）。 */
	selfOrigin?: string;
	/** 本会话项目（projectKey 归一；ack/void 写点不带 origin 时的豁免回退判据）。 */
	selfProject?: string;
	/** 存活反投影视图（ownership-facts-reprojection 单①，2026-11-29 拍板）：
	 *  tmux 窗口 ∩ 进程存活的事实集。undefined = 未供/不可用（保守：不反投影清账，
	 *  行为同旧版）。供给时：registry 失真行标记无效（看板行集==存活窗集）、
	 *  活窗行标签改取 tmux 窗名真值（标签同源化拍板①）。 */
	liveness?: LivenessView;
}

export function collectRecords(entries: unknown[], sessionId: string, ownership?: OwnershipContext, opts?: BoardRecordOptions): {
	ledger: BoardLedger;
	records: TabRecord[];
	ownership?: OwnershipSummary;
	projectionDegraded?: string;
	/** U3 one read point: pending obligations (ready - acked) + their change segments. */
	obligations?: Obligation[];
	/** 计数不可用（ledger-single-source-counting 单·件四，2026-11-29）：台账严格读
	 *  失败的 fail-closed reason；undefined = 计数正常。渲染层出「⚠ 计数不可用」行，
	 *  判变键 pending 段同源翻转（countingUnavailable 变化即键变化）。 */
	countingUnavailable?: string;
	/** 单 6：不可定位（无 sessionId）的待处置投递——不计未读/不成行/不唤醒，只供清理呈现。 */
	unlocatableDeliveries?: Array<{ id: string; tab: string; kind: string }>;
	/** board-ledger-unify 单②：投影读唯一调用点的产物随取数一并下发——pushBoard/工具链复用此投影，不再另起 readProjection。 */
	projection?: Extract<ProjectionResult, { degraded: false }>;
} {
	const unlocatableDeliveries: Array<{ id: string; tab: string; kind: string }> = [];
	const now = new Date();
	const records: TabRecord[] = extractTabRecords(entries);
	// P3a 读路径收敛：旧台账文件只读回放（不再写入，写入点已退役）；
	// 相位/处置权威态 = 事件投影叠加。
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
	// 本会话行窗 id 回填（board-assembly-regression 单②沿革；identity-key-closure
	// 单键化）：spawn 前本会话行可能在 ownership 刷新之前渲染（refreshOwnershipContext
	// fire-and-forget 未落地），windowIdBySessionId 无本行 → 归属判定 verdict=fresh，
	// 行进历史区而非活窗区——spawn 后首拍看板新工人行缺失（实证）。本会话窗 id 由
	// TMUX_PANE 自证：取数层回填行 windowId + ownership.windowIdBySessionId 补本行
	// 映射（键 = sessionId），归属判定 verdict 即 window（活窗区），与 registry 现势
	// 对齐（不猜不硬编：TMUX_PANE 缺失/registry 无本窗行/快照集合无此行 = 不动）。
	const pane = process.env.TMUX_PANE;
	if (pane?.startsWith("%") && ownership?.available) {
		// registry 现势 label→windowId 补全（board-assembly-regression 单②终稿）：
		// ownership 刷新竞态窗口内 windowIdByLabel 缺行 → 归属判定 verdict=fresh，
		// spawn 后首拍新工人行进历史区（实证）。registry 是 label→windowId 的
		// 单一真源：逐行补缺（不覆盖已判定的映射），本会话窗（TMUX_PANE 自证）行
		// 补进 aliveWindowIds（本会话窗必有进程）。不猜不硬编：registry 失明 = 不动。
		try {
			for (const t of openRegistry(registryPath()).load()) {
				if (t.releasedAt) continue;
				// Physical key reads go through the Layer-1 controlled exit (gate 2 scan 3).
				const key = physicalKeyOf(t);
				const sid = rowSessionIdOf(t);
				if (sid && !ownership.windowIdBySessionId?.has(sid) && key) {
					ownership.windowIdBySessionId?.set(sid, key);
					// 存活补判：registry 行的窗口 ∈ tmux 事实存活集（liveness 在手 =
					// 本拍 tmux 清单；spawn 竞态窗口内新行刚落 tmux，窗必在清单——
					// 不在 = 窗已消亡，交给 liveness 反投影清账，不虚判存活）。
					const liv = cachedLivenessView();
					if (liv?.windowNameByWindowId?.has(key)) {
						ownership.aliveWindowIds?.add(key);
					}
				}
			}
		} catch {
			/* registry 失明：保守不动（归属判定走 fresh/unknown 路径） */
		}
	}
	// 归属判定（补录十九）：快照行只有有活着的持有者（tmux 窗口/会话近期活动）
	// 才算在跑；无主 → 快照(无主)（不计在跑，不删文件）；tmux 不可用 → 保守跳过。
	// 已回执/已自退/已关闭行一律不动。
	// Identity facts before judgment (identity-key-closure closure): the registry
	// sessionId must be ON the row before ownershipVerdict runs — rows without a
	// sessionId are fail-closed "unknown" by design, so a ledger row whose
	// registry record carries the session id would otherwise never be judged
	// dead when its window closes (regression: the ghost-row flip test). The
	// source annotations below are re-applied at the assembly face (idempotent).
	// Identity facts before judgment (identity-key-closure closure): the registry
	// sessionId must be ON the row before ownershipVerdict runs — rows without a
	// sessionId are fail-closed "unknown" by design, so a ledger row whose
	// registry record carries the session id would otherwise never be judged
	// dead when its window closes (regression: the ghost-row flip test).
	// IN-PLACE backfill (no row copies): the count-mount loop below mutates the
	// same objects; a copying join would silently drop the counts it mounts.
	try {
		const reg = openRegistry(registryPath()).load();
		const byLabel = new Map(reg.map((t) => [t.label, t]));
		for (const r of merged) {
			if (typeof r.sessionId === "string" && r.sessionId.trim()) continue;
			const hit = byLabel.get(r.label);
			const rsid = typeof hit?.sessionId === "string" ? hit.sessionId.trim() : "";
			if (rsid) r.sessionId = rsid;
		}
	} catch { /* registry blind: rows keep their own identity */ }
	const annotated = annotateSnapshotRunning(
		merged as TabRecord[],
		snapshotOriginLabels,
		ownership,
	);
	if (process.env.PI_PPS_BOARD_DBG === "1") {
		try {
			console.error("[BDG3]", JSON.stringify(annotated.records.map((r) => ({ label: r.label, status: r.status, sid: (r as { sessionId?: string }).sessionId, dispatched: r.dispatched, counts: r.counts }))));
		} catch { /* debug only */ }
	}
	// 存活反投影（ownership-facts-reprojection 单①，2026-11-29 用户拍板）：“登记项与
	// 进程事实对账，进程不存在即行无效”。数据层实现（非渲染过滤）：liveness 视图在
	// 手（opts 供给 ∨ 同拍缓存）时——
	// ① registry 失真行（窗口不在事实存活集）→ 标 dead-inferred（幽灵行不出现）；
	// ② 活窗行 label 改取 tmux window_name 真值（标签同源化拍板①：一处命名两处
	//    呈现，看板标签与 tmux 窗名逐字符一致；registry label 失真时仍显示窗名真值）。
	// tmux 不可用 / 视图未供 → 保守跳过（行为同旧版，不据空事实清账）。
	const liveness = cachedLivenessView();
	// Display-only alias map (windowId -> live window name); not a judgment face.
	const windowNameByLabel = new Map<string, string>();
	if (liveness?.available) {
		const invalidated = new Set(liveness.invalidatedLabels);
		for (const r of annotated.records) {
			if (invalidated.has(r.label) && r.status === "running") {
				r.status = "dead-inferred";
				r.orphanAt = new Date().toISOString();
				r.orphanReason = "registry 登记与进程事实对账失败：窗口不在存活反投影集（进程不存在即行无效）";
			}
		}
		for (const [wid, name] of liveness.windowNameByWindowId) windowNameByLabel.set(wid, name);
	}
	// windowNameFix by row identity: the annotated rows carry their registry
	// label (they came from registry/ledger joins by label) — the liveness view
	// is re-projected label → name below, no physical key read (gate 2 scan 3).
	const windowNameByRowLabel = new Map<string, string>();
	if (liveness?.available) {
		for (const row of liveness.rows) windowNameByRowLabel.set(row.label, liveness.windowNameByWindowId.get(physicalKeyOf(row) ?? "") ?? row.label);
	}
	const windowNameFix = (r: { label: string; windowId?: RegistryRowPhysicalKey }): string => {
		if (!liveness?.available) return r.label;
		return windowNameByRowLabel.get(r.label) ?? r.label;
	};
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
	// 计数不可用（ledger-single-source-counting 单·件四，2026-11-29）：台账读失败 =
	// fail-closed——计数面静默清零即吞账，不静默、不回退投影计数；reason 随取数面
	// 下发（渲染层「⚠ 计数不可用」行 + 判变键 pending 段同源翻转，见 boardChangeSegments）。
	let countingUnavailable: string | undefined;
	let proj: Extract<ProjectionResult, { degraded: false }> | undefined;
	// board-ledger-single-read 单（2026-11-30）：账面单一读点 readBoardLedgerSnapshot——
	// 头部 totals / 行级 pendingCol / 判变键 / 锚定四处共用本快照，各自不再有取数路径。
	let dl: DeliveryLedger | undefined;
	try {
		const snap = readBoardLedgerSnapshot(sessionId || "unknown", {
			...(opts?.excludeDeliverSessionIds ? { excludeDeliverSessionIds: opts.excludeDeliverSessionIds } : {}),
			...(opts?.selfOrigin ? { selfOrigin: opts.selfOrigin } : {}),
			...(opts?.selfProject ? { selfProject: opts.selfProject } : {}),
		});
		dl = snap.ledger;
		proj = snap.projection as typeof proj;
		if (snap.projectionDegraded) projectionDegraded = snap.projectionDegraded;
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
				...(own ? { windowIdBySessionId: own.windowIdBySessionId, aliveWindowIds: own.aliveWindowIds } : {}),
			},
			resolveThresholds(process.env),
			Date.now(),
		);
		// 机械重建（机械对账拍板 E）：presentedAnomaly 是进程内 Map，跨进程/重启
		// 看不到他进程已呈现过什么——用现扫信号 × 投影 lastReadAt 机械重建（补缺
		// 不覆盖），未查看异常数口径在多进程下不再依赖内存 Map 的一致性。
		rebuildPresentedAnomaly(presentedAnomaly, sigs, (label) => projectionRowFor(proj, { label })?.lastReadAt);
		for (const s of sigs) {
			// 信号面 = 纯异常五信号（债务类已退役，无需再筛）
			const fp = `anom:${s.kind}:${s.tabLabel}`;
			const presented = presentedAnomaly.get(fp);
			if (!presented) continue;
			const lr = projectionRowFor(proj, { label: s.tabLabel })?.lastReadAt;
			if (lr && lr >= presented) continue;
			anomalyUnread.set(s.tabLabel, (anomalyUnread.get(s.tabLabel) ?? 0) + 1);
		}
	} catch {
		/* 异常未读不可得：不计（保守不虚报） */
	}
	// U3 one read point: declared outside the ledger try so the query result is
	// returned even when the delivery ledger is unreadable (obligations come from
	// their own event file, not the delivery ledger).
	let obligations: Obligation[] = [];
	try {
		if (!dl) throw new Error(projectionDegraded ?? "delivery ledger unreadable");
		// identity-key-unify 单（2026-12-05）：台账记录聚合键从 tab 字符串改为 identityKey
		//（sessionId 优先）。同 sessionId 双名（老 tab 字符串 deliver + 新 label 记录）
		// 此前分行（症状①）；旧 tab 名只保留为显示别名（labels 集合，考古不丢）。
		const byIdentity = new Map<string, { records: DeliveryRecord[]; labels: Set<string> }>();
		for (const rec of Object.values(dl.deliveries)) {
			const key = identityKeyOf({ sessionId: rec.sessionId, tab: rec.tab });
			const bucket = byIdentity.get(key) ?? { records: [], labels: new Set<string>() };
			bucket.records.push(rec);
			if (rec.tab) bucket.labels.add(rec.tab);
			byIdentity.set(key, bucket);
			// 机械摘要（2026-11-11 未读层）：emit 时生成，投影回填到处置台账记录
			//（tab_ledger / board --detail 逐条呈现；零 LLM）——行键已 sessionId 化，
			// 按行 sessionId 取投影行（不再按 tab 字符串）。
			const u = (proj && rec.sessionId ? proj.tabs.get(rec.sessionId) : undefined)?.unacked.get(rec.id);
			if (u?.summary && !rec.summary) rec.summary = u.summary;
		}
		const ledgerClaimedIds = new Set<string>();
		// Pull-mode leg B: pending is derived from session files + ack marks.
		const sessionsRoot = join(homedir(), ".pi", "agent", "sessions");
		const regRows = (() => {
			try {
				return openRegistry(registryPath()).load();
			} catch {
				return [];
			}
		})();
		const fileBySid = new Map<string, string>();
		const dispatchedSids = new Set<string>();
		for (const row of regRows) {
			const sid = row.sessionId ?? (row.sessionFile ? sessionIdFromSessionFile(row.sessionFile) : undefined);
			if (!sid) continue;
			if (row.sessionFile) fileBySid.set(sid, row.sessionFile);
			if (row.dispatched) dispatchedSids.add(sid);
		}
		const ackedBySid = new Map<string, Set<string>>();
		for (const t of proj?.tabs.values() ?? []) {
			if (t.sessionId && t.ackedTurns.size > 0) ackedBySid.set(t.sessionId, t.ackedTurns);
		}
		const fileCache = new Map<string, string | null>();
		const sessionFileForRow = (r: { sessionId?: string }): string | null => {
			const sid = r.sessionId;
			if (!sid) return null;
			if (fileCache.has(sid)) return fileCache.get(sid) ?? null;
			let file = fileBySid.get(sid);
			if (!file) {
				try {
					file = findOriginSessionFile(sid, sessionsRoot) ?? undefined;
				} catch {
					file = undefined;
				}
			}
			const out = file ?? null;
			fileCache.set(sid, out);
			return out;
		};
		// U3 one read point (DESIGN-DELIVERY-LOOP §3.3/§3.6): pending is the ledger
		// query — report-ready minus report-acked by turnId — never a per-row session
		// file derivation or a ctl-snapshot computation. One query feeds the row
		// pending column, header totals, change key and wake baseline.
		// F2 scope (2026-12-11): the reader = the calling session (its project per
		// the registry-project-truth rule) — obligations of other dispatchers /
		// other projects never enter this board's pending face. F1 tolerance: the
		// caller's own dlId-less rows (already-written wrong shape) drop here.
		const readerProject = opts?.selfProject;
		const downlinkOriginByDlId = buildDownlinkOriginMap(process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT);
		// dlId-less scope input: the session's project comes from its REGISTRY row
		// (registry-project-truth) — the event's own project field is the write-side
		// slug (basename), never a reliable path identity.
		const sidProject = new Map<string, string>();
		try {
			for (const row of openRegistry(registryPath()).load()) {
				if (row.sessionId && row.project) sidProject.set(row.sessionId, row.project);
			}
		} catch { /* unreadable registry: dlId-less rows fall to the self rule only */ }
		obligations = pendingObligations(process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT, {
			now: now.getTime(),
			readerSessionId: sessionId || undefined,
		}).filter(
			(o) =>
				// F1: the caller's own dlId-less rows are the misclassified user-turn shape.
				!isToleratedSelfObligation({ sessionId: o.sessionId, dlId: o.dlId, origin: o.origin }, sessionId) &&
				isObligationInScope(
					{ sessionId: o.sessionId, dlId: o.dlId, ...(sidProject.get(o.sessionId) ? { project: sidProject.get(o.sessionId)! } : {}) },
					(dlId) => downlinkOriginByDlId.get(dlId),
					{ sessionId: sessionId || undefined, ...(readerProject ? { project: readerProject } : {}) },
				),
		);
		const obligationBySid = new Map<string, Obligation[]>();
		for (const o of obligations) {
			const list = obligationBySid.get(o.sessionId) ?? [];
			list.push(o);
			obligationBySid.set(o.sessionId, list);
		}
		const pendingForRow = (r: { sessionId?: string }): Obligation | null => {
			const sid = r.sessionId;
			if (!sid) return null;
			return obligationBySid.get(sid)?.[0] ?? null;
		};
		for (const r of merged) {
			if (!r.dispatched && r.sessionId && dispatchedSids.has(r.sessionId)) r.dispatched = true;
		}
		for (const r of merged) {
			// 行聚合键 = identityKey（sessionId 主键；无 sid 行回落 label——旧口径）。
			const ikey = identityKeyOf({ sessionId: r.sessionId, tab: r.label, label: r.label });
			const bucket = byIdentity.get(ikey);
			const list = bucket?.records ?? (bucket ? undefined : byTabFallback(byIdentity, r.label));
			if (list) r.deliveries = tabDispositions(list, now.getTime());
			// 2026-11-16 标签碰撞：叠加前先剔上一代同 label 残留回执（提取层按 label 折叠，
			// 同 label 旧窗的 Outcome/Changes 会残留在新单行上）。2026-11-17 起新格式回执头
			// 带 sid 精确归属，本时点判据降为老格式回执（无 sid）的兜底路径
			const pt0 = projectionRowFor(proj, { label: r.label, sessionId: r.sessionId });
			if (pt0?.startedAt) {
				const cleaned = dropStaleLabelReport(r, pt0.startedAt);
				if (cleaned !== r) {
					r.outcome = cleaned.outcome;
					r.changes = cleaned.changes;
					r.openItems = cleaned.openItems;
					r.summary = cleaned.summary;
				}
			}
			const pt = pt0;
			if (pt?.tabId) r.tabId = pt.tabId;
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
				// 派遣上下文回带单⑤（2026-11-25）：最后回复列 + 回执提醒行取数。
				// 十列·最后回复 = 最近 deliver 正文首行摘要 ≤30 字（事件层 lastDeliverSummary，
				// 由 lastDeliverSummaryOf 从事件流投影回填）；lastDeliverInReplyTo/At 供 --detail 提醒行。
				const ld = lastDeliverOf(pt);
				if (ld) {
					r.lastDeliverSummary = ld.summary;
					if (ld.inReplyTo) r.lastDeliverInReplyTo = ld.inReplyTo;
					r.lastDeliverAt = ld.at;
				}
				// 任务列退役（2026-12-01 追加③修订拍板）：activeTaskSummary 取数链整体退役
				//（标签列 slug 承担「是什么任务」；goal 字段保留供 tab_ledger structured 出口）。
				// P3b 承诺清单：goal/startedAt（事件层投影；提取失败留空展示回退 tab 名）
				if (pt.goal) r.goal = pt.goal;
				if (pt.startedAt) r.startedAt = pt.startedAt;
			}
			// Pull-mode leg B: pending = last turn kind in {conclusion, question} and
			// not acked, sourced from the session file. Rows with no session file at
			// all (legacy synthetic fixtures / orphaned ledgers) keep the historical
			// ledger view so no work is silently swallowed.
			const pending = pendingForRow(r);
			const sessionFile = sessionFileForRow(r);
			const contractOpen = Boolean(r.dispatched);
			const outCount = pt ? pt.outstandingDownlink : 0;
			// dqfix unit (2026-12-08): exited/closed rows no longer count as pending
			// (p1-reconcile-scope ghost - the projection deliberately keeps unacked on
			// close, but the count/render face must zero them: a dead tab's obligations
			// surface via the debt zone, not the pending column).
			const terminalRow = TERMINAL_TAB_STATUS.has(r.status);
			// Deliverable 3 (2026-12-11): per-turn pending — the count is the number
			// of pending obligations of this row (no "later supersedes earlier");
			// question-kind obligations count into inQuestions (the ⚑ face).
			const rowObls = obligationBySid.get(r.sessionId ?? "") ?? [];
			let inCount = contractOpen ? rowObls.filter((o) => o.kind !== "提问").length : 0;
			let inQuestions = contractOpen ? rowObls.filter((o) => o.kind === "提问").length : 0;
			if (rowObls.length === 0 && pending) {
				inCount = pending.kind === "结论" ? 1 : 0;
				inQuestions = pending.kind === "提问" ? 1 : 0;
			}
			({ inCount, inQuestions } = pendingCountsForTerminalRow(r.status, { inCount, inQuestions }));
			let unread = 0;
			let legacyRows: { id: string; kind: string; settledAt?: string; summary?: string }[] | undefined;
			if (!sessionFile) {
				const ledgerPending = (list ?? []).filter((d) => !d.voided && d.disposition === "待处置");
				for (const d of ledgerPending) ledgerClaimedIds.add(d.id);
				const { locatable, unlocatable } = splitLocatablePending(
					ledgerPending.map((d) => ({ ...d, sessionId: d.sessionId ?? null })),
				);
				for (const d of unlocatable) unlocatableDeliveries.push({ id: d.id, tab: r.label, kind: d.kind });
				const counted = countPendingDeliveries(locatable);
				const cnt = pendingCountsForTerminalRow(r.status, { inCount: contractOpen ? counted.inCount : 0, inQuestions: Math.max(pt ? unansweredQuestions(pt) : 0, counted.inQuestions) });
				inCount = cnt.inCount;
				inQuestions = cnt.inQuestions;
				unread = 0; // unread concept removed (pull-mode leg B)
				legacyRows = [...locatable]
					.sort((a, b) => ((a.settledAt ?? "") < (b.settledAt ?? "") ? -1 : 1))
					.slice(0, 10)
					.map((d) => ({
						id: d.id,
						kind: d.kind,
						...(d.settledAt ? { settledAt: d.settledAt } : {}),
						...((("summary" in d ? d.summary : undefined) ?? "") ? { summary: ("summary" in d ? d.summary : undefined) as string } : {}),
					}));
			}
			r.counts = { inCount, inQuestions, outCount, unread };
			delete r.pendingDeliveries;
			// Deliverable 3 (2026-12-11): the row carries EVERY pending turn (one
			// entry per obligation) so the column can render kinds; the oldest
			// obligation's age/overdue keep the marker semantics.
			const rowObligations = !terminalRow ? (obligationBySid.get(r.sessionId ?? "") ?? []) : [];
			if (rowObligations.length > 0) {
				r.pendingDeliveries = rowObligations.map((o) => ({ id: o.turnId, kind: o.kind, ...(o.overdue ? { overdue: true } : {}) }));
				const oldest = rowObligations.reduce((a, b) => (a.ageMs >= b.ageMs ? a : b));
				r.obligationOverdue = oldest.overdue;
				r.obligationAgeMs = oldest.ageMs;
			} else if (!terminalRow && legacyRows && legacyRows.length > 0) {
				r.pendingDeliveries = legacyRows;
			}
		}
		} catch (e) {
		// fail-closed（件四）：台账不可读 = 计数不可用，不静默当空账（吞账面已随
		// 单消灭——旧「处置列整列 —」回退正是静默清零形态）。投影不可用不影响
		// 计数（台账单源），只标 projectionDegraded。
		countingUnavailable = e instanceof Error ? e.message : String(e);
	}
	return {
		ledger,
		// 来源列叠（补录四十七）：registry 的 type/manual 并到行上，看板据实显示
		// 「自动 / 手动-attach / 手动 / 派遣 / 自有」；台账行无 registry 记录时不加字段。
		records: annotateRegistrySource(annotated.records).map((r) => {
			if (r.status !== "running") return r; // 非活窗区行：历史不重写
			const shown = windowNameFix(r);
			if (shown === r.label) return r;
			return { ...r, label: shown, registryLabel: r.label } as TabRecord;
		}),
		ownership: annotated.summary,
		projectionDegraded,
		countingUnavailable,
		...(proj ? { projection: proj } : {}),
		unlocatableDeliveries,
		// U3 one read point: obligation change segments + the header total — the
		// same query the row pending column consumed above.
		obligations,
	};
}

/**
 * 渲染单一来源：collectRecords + renderBoard（提取+落盘+渲染）。allHistory=全史
 * （/tab-board --full）。
 */
/**
 * 身份列标注（2026-11-25 worker 细分收平拍板）：副角色标注层已退役（deputyLabels
 * 唯一消费点 identityTagResolver 随单收平——worker 恒 [工人]；2026-11-24 严格归一
 * 曾以项目名缀「·副管家」
 * 旧标注层退役，单一标注面）。registry 不可读时静默不标（保守不虚标）。
 */
/**
 * 来源列叠（补录四十七，默认全纳管）：把 registry 的 `type`/`manual` 并到台账行，
 * 供 renderBoard 的「来源」列如实区分 自动（auto-adopted）/ 手动-attach / 手动 /
 * 派遣 / 自有。identity-key-unify 单（2026-12-05）：匹配键 = identityKey（行
 * sessionId 优先，主键对账；无 sid 行回落 windowId/label 旧链）——症状②：
 * auto-adopted 行 label 漂移时按 label 匹配不上，role/来源叠注丢失。零 LLM。
 */
export function annotateRegistrySource<R extends { label: string; windowId?: RegistryRowPhysicalKey; sessionId?: string | null }>(records: R[]): R[] {
	let reg: { windowId: RegistryRowPhysicalKey; label: string; type?: string; manual?: boolean; role?: "pm" | "worker"; sessionFile?: string; sessionId?: string }[];
	try {
		reg = openRegistry(registryPath()).load();
	} catch {
		return records;
	}
	if (reg.length === 0) return records;
	const bySession = new Map(
		reg
			.filter((t) => typeof t.sessionId === "string" && t.sessionId.trim() !== "")
			.map((t) => [t.sessionId!.trim(), t]),
	);
	const byLabel = new Map(reg.map((t) => [t.label, t]));
	return records.map((r) => {
		const sid = typeof (r as { sessionId?: string | null }).sessionId === "string" ? ((r as { sessionId?: string | null }).sessionId as string).trim() : "";
		// Primary = sessionId (identity key); fallback = label (display alias,
		// never a judgment key - U4 removed the physical-key join on this face).
		const hit =
			(sid ? bySession.get(sid) : undefined) ??
			byLabel.get(r.label);
		if (!hit) return r;
		const extra: Record<string, unknown> = {};
		if (hit.type === "auto-adopted" || hit.type === "attached") extra.registryType = hit.type;
		if (hit.manual) extra.registryManual = true;
		// guard-unify 腿 A 步骤③沿革（identity-key-closure 单）：行 sessionId 回填
		// （身份事实先于判定）——台账/快照行缺 sid 时以 registry 命中行的 sessionId
		// 补齐（hit.sessionId 是身份真值）；本会话行经 rowRelation 判关系需行携带
		// sessionId；无 sid 行不得判 PM（isPmRoleRow label 回落支随此回填对活窗行不可达）。
		if (!sid && typeof hit.sessionId === "string" && hit.sessionId.trim()) extra.sessionId = hit.sessionId.trim();
		// identity-key-unify 单（甲方案·不猜）：role 字段缺失的 registry 记录
		// （auto-adopted 裸行）不进 registryRole——身份列显「—」，不缺省猜「工人」
		//（resolveRole 缺省 worker 是命令面口径，看板显示面不同默认）。
		if (hit.role === "pm" || hit.role === "worker") {
			try {
				extra.registryRole = resolveRole(hit);
			} catch {
				/* 角色判定失败不虚标（观察面自身静默降级） */
			}
		}
		return Object.keys(extra).length ? { ...r, ...extra } : r;
	});
}

/* ------------------------------------------------------------------ */
/* 十列取数（派遣上下文回带单⑤，2026-11-25）                            */
/* ------------------------------------------------------------------ */

/** 事件投影行 → 最近 deliver 的摘要/关联（collectRecords 行回填）。 */
function lastDeliverOf(pt: ProjectionTab): { summary: string; inReplyTo?: string; at: string } | null {
	try {
		const evs = readAllDeliverEvents(resolveStateRoot()).filter((e) => pt.sessionId && e.sessionId === pt.sessionId);
		if (evs.length === 0) return null;
		const last = evs[evs.length - 1];
		return {
			summary: (typeof last.summary === "string" && last.summary ? last.summary : "").slice(0, 30),
			...(typeof last.inReplyTo === "string" ? { inReplyTo: last.inReplyTo } : {}),
			at: last.at,
		};
	} catch {
		return null;
	}
}

/** activeTaskSummaryOf 已退役（2026-12-01 追加③修订拍板：任务列删除）。 */


export interface BoardEntryOptions {
	allHistory?: boolean; project?: string; detail?: boolean; detailKind?: string; stewardView?: boolean; scopeGlobal?: boolean; excludeDeliverSessionIds?: ReadonlySet<string>;
}

export interface BoardAssembleOptions extends BoardEntryOptions {
	/** tab_board 行级筛选/限量数据面（装配外取数，经数据参数传入；非第二套装配逻辑）。 */
	rowsOverride?: TabRecord[];
	/** 自发会话兼快照行（tab_board 兑底）数据面。 */
	snapshotRowsOverride?: TabRecord[];
	/** tab_board full/detail 展开的历史折叠行数（防「同刻 1 vs 2 单」双视角差）。 */
	historyFold?: { shown: number; total: number };
	/** 本会话行退出 label 查询输出（tab-board-debtids 单 ②）：label 过滤命中时置位，
	 *  渲染层本会话行不渲染；本会话状态在常规看板永远可得。 */
	labelFiltered?: boolean;
	/** 外部已取的归属上下文（薄包装「WithTmux」传入；缺省 = 用现势缓存）。 */
	ownershipOverride?: OwnershipContext;
	// Tests needing window names/alive data inject a FakeAdapter via withAdapter().
}

/**
 * 当前成立的异常信号指纹集（E2；看板行标异常与唤醒指纹共用同一扫描出口）。
 * 模块级（board-inject-parity 单）：renderInputs 参数集把异常集也并入单一参数
 * 源，装配线与注入线不再各扫一遍。
 */
const computeAnomalyLabels = (): Set<string> => {
	const out = new Set<string>();
	try {
		const liveRoot = process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT;
		const own = cachedOwnershipContext();
		for (const s of scanAnomalySignals(
			{
				stateRoot: liveRoot,
				mailboxDir: MAILBOX_DIR,
				...(own ? { windowIdBySessionId: own.windowIdBySessionId, aliveWindowIds: own.aliveWindowIds } : {}),
			},
			resolveThresholds(process.env),
			Date.now(),
		)) {
			out.add(s.tabLabel);
		}
	} catch (e) {
		/* Scan failure: no anomaly mark (conservative, no false claims); F5 trace: visible, never console-only */
		try {
			emitEvent(
				{ type: "wake-gate", reason: "anomaly-scan-failed", source: "idle", note: (e instanceof Error ? e.message : String(e)).slice(0, 200), by: "board" },
				{ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT },
			);
		} catch { /* trace face unavailable */ }
		logGateDebug(`anomaly fingerprint scan failed: ${e instanceof Error ? e.message : String(e)}`);
	}
	return out;
};

/**
 * 看板渲染完整参数集（board-inject-parity 单 2026-11-27）：renderBoard 的 opts 形状
 * （单一参数源的唯一出口——参数清单只在此处存在，消费线零拼参数）。
 */
export type BoardRenderInputs = NonNullable<Parameters<typeof renderBoard>[1]>;

/** assembleRenderInputs 产物：inputs + 本会话单行化装配所需的中间件（行源保证用）。 */
export interface RenderInputsBundle {
	inputs: BoardRenderInputs;
	/** 本会话判定集（含 registry 行 label 补登记）——selfRowMerged 判定消费。 */
	selfIds: Set<string>;
	/** registry 现势本会话行（在场即给）——本会话行并入的行源。 */
	selfRegRow: { label: string; sessionId?: string; windowId: RegistryRowPhysicalKey; project?: string; releasedAt?: string; role?: "pm" | "worker" } | undefined;
	/** 本会话快照（readSnapshotFile(lastSessionId)；null = 无快照场地）。 */
	snap: ReturnType<typeof readSnapshotFile>;
}

/**
 * 渲染完整参数集装配（唯一出口，board-inject-parity 单 2026-11-27 结构归一）：
 * 本会话三件套（selfIds/selfIdentityTag：身份+轮数+时长+上下文）、
 * identityOf、异常集、序号列/归属模型——全部渲染所需参数只在此处拼装一次；
 * 所有取数线（装配体/pushBoard idle/搭便车/未来调用点）一律
 * （沿革注释：S2 前为 renderBoard(records, renderInputs)——已收敛 (model.rows, renderInputs)）
 * 消费同一对象，参数清单靠人肉对齐的
 * 双路径病灶物理消灭。纯取数（registry/快照读），零装配逻辑。
 */
export function assembleRenderInputs(
	sessionId: string,
	ownership: OwnershipSummary | undefined,
	nowMs: number,
	opts?: { anomalyLabels?: Set<string>; projectionDegraded?: string; countingUnavailable?: string; homeProject?: string; foreignPmRegistryPath?: string; unattended?: boolean },
): RenderInputsBundle {
	// 本会话判定集（归一单③同款）：selfIds + registry 现势行 + 本会话快照。
	const selfIds = new Set([sessionId, ...(lastSessionId && lastSessionId !== sessionId ? [lastSessionId] : [])]);
	const snap = lastSessionId ? readSnapshotFile(process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT, lastSessionId) : null;
	const identityOf = identityTagResolver(selfIds);
	const regRowsNow: Array<{ label: string; sessionId?: string; windowId: RegistryRowPhysicalKey; project?: string; releasedAt?: string; role?: "pm" | "worker" }> = (() => {
		try {
			return openRegistry(registryPath()).load() as never;
		} catch {
			return [];
		}
	})();
	const regRowLive = regRowsNow.filter((t) => !t.releasedAt);
	// 命中第三跳 basename 尾段比较（归一单③实修口径，与 filterBoardRowsByScope projectKey 同源）。
	const selfRegRow =
		(snap?.sessionId ? regRowLive.find((t) => t.sessionId === snap.sessionId) : undefined) ??
		regRowLive.find((t) => [...selfIds].some((sid) => sid && (t.sessionId === sid))) ??
		regRowLive.find((t) => t.project && stripTail(t.project).split(/[\\/]/).pop() === stripTail(process.cwd()).split(/[\\/]/).pop());
	// 本会话身份：registry 行在场走 identityTagOf 六形态；无行（裸窗 origin）回落纯「本会话」。
	const selfIdentityTag = selfRegRow
		? identityTagOf({ label: selfRegRow.label, sessionId: selfRegRow.sessionId ?? snap?.sessionId, registryRole: selfRegRow.role }, selfIds)
		: snap
			? identityTagOf({ label: snap.label, sessionId: snap.sessionId }, selfIds)
			: undefined;
	// bash 预算闸门标记退役（budget-tag-retire 单，2026-11-27 用户拍板）：看板「豁免 N · 拒 N」
	// 呈现面整体摘除。完整归因，防后人把同类标记加回来：
	// ① 状态生命周期错配：预算状态生命周期=单回合（handlers.ts input 时 bashBudgetReset），
	//    而看板展示的是随时会过期的状态——展示过期状态比不展示更糟；
	// ② 行动价值为零：被拒时工具结果+卡片当场可见，管家正在体验约束，无需看板复述；
	// ③ 竞态面根治：写者（handlers.ts setBashBudget 记账线）与读者（本渲染链）同监听
	//    input 事件，执行顺序无约定——渲染先跑即读到上回合遗留计数（用户实测：注入卡显示
	//    「拒 4」而实际本回合已清零）。标记退役=读者消失=竞态面消灭。
	// 所有权边界原则：呈现面读跨模块写状态前必须自问「这值在我读到时还成立吗」。
	// 快照记账字段（domain/snapshot.ts bashBudget + handlers.ts setBashBudget）保留不动——
	// violation-state 跨回合存活依赖快照，退役的只是呈现面。
	const selfBudget: SelfBudgetTag | undefined = selfRegRow
		? (() => {
				if (!snap) return undefined;
				// 任务段口径（2026-12-01 拍板）：本会话行两列同段口径——轮数 = 段内新增，
				// 时长 = 段龄（running 用 now，idle 用 segmentEndAt 冻结）；旧快照无段字段回退旧口径。
				const segStart = Date.parse(snap.segmentStartAt ?? "");
				const hasSeg = Number.isFinite(segStart);
				const running = snap.phase !== "idle";
				const segEnd = Date.parse(snap.segmentEndAt ?? "");
				const ageMs = hasSeg
					? (running || !Number.isFinite(segEnd) ? nowMs - segStart : segEnd - segStart)
					: (Number.isFinite(Date.parse(snap.startedAt)) ? nowMs - Date.parse(snap.startedAt) : NaN);
				return {
					...(typeof snap.segmentTurns === "number" ? { turns: snap.segmentTurns } : { turns: snap.turnCount }),
					...(Number.isFinite(ageMs) ? { age: fmtDuration(ageMs) } : {}),
					...(snap.usage.contextLevel != null ? { ctx: `${Math.round(snap.usage.contextLevel * 100)}%` } : {}),
				};
			})()
		: undefined;
	// 本会话判定集补登记：registry 行 label（渲染层 selfIds 命中按 sessionId ?? label 判）。
	if (selfRegRow) selfIds.add(selfRegRow.label);
	const inputs: BoardRenderInputs = {
		now: new Date(nowMs).toISOString(),
		nowMs,
		recentWindowMs: resolveRecentWindowMs(process.env),
		...(ownership ? { ownership } : {}),
		// tab-id 单（2026-11-30；窗 id 退役单归一）：T 号取数源随归属模型下发（行无号如实缺）。
		...(lastOwnershipModel?.available ? { tabIdBySessionId: lastOwnershipModel.tabIdBySessionId } : {}),
		...(lastOwnershipModel?.available ? { ownershipModel: lastOwnershipModel } : {}),
		...(opts?.projectionDegraded ? { projectionDegraded: opts.projectionDegraded } : {}),
		// 计数不可用（ledger-single-source-counting 单·件五）：fail-closed 告警行随参数集下发。
		...(opts?.countingUnavailable ? { countingUnavailable: opts.countingUnavailable } : {}),
		identityOf,
		// Unattended marker (C unit 2026-11-30; per-project unit 2026-12-11 changed
		// the read face): never read a global boolean here (two reads in one frame
		// break determinism); the sole caller BoardState.tick passes this project's
		// value in via opts (one read per frame, part of the memo key).
		...(opts?.unattended ? { unattended: true } : {}),
		// 护栏临时放开标记（/guard-off 单 2026-11-30）：放开窗未过期时头部加「护栏放开」
		//（放开期间可见，不静默；到期自然消失）。取数 = guardWindowActive 现读现判。
		...(guardWindowActive() ? { guardOff: true } : {}),
		// bash 预算闸调整标记（/budget 单 2026-12-01；持久化单 2026-12-08）：override 非空时头部加「预算调整」
		//（不静默；/budget on 恢复默认后消失；落盘 budget.json，重启/切窗仍生效）。取数 = 同域单例。
		...(getBudgetOverride() ? { budgetAdjusted: true } : {}),
		anomalyLabels: opts?.anomalyLabels ?? computeAnomalyLabels(),
		...(anomalyWindowContext() ? { anomalyWindows: anomalyWindowContext() } : {}),
		// 本会话单行化三件（归一单③）：判定集传入，渲染层就地合并。
		selfIds,
		...(selfIdentityTag ? { selfIdentityTag } : {}),
		...(selfBudget ? { selfBudget } : {}),
		// 跨项目管家行瘦身（pm-row-minimal 单）：本会话域项目 + registry 路径进参数集，
		// 渲染层对非本域管家行套极简列；缺省（非 PM 域）不瘦身。
		...(opts?.homeProject !== undefined ? { homeProject: opts.homeProject } : {}),
		// 单⑤（wake-gate-source-unify）：瘦身判据改引用形态——本函数已读 registry
		//（regRowLive），瘦身映射直接从该份现势派生（纯派生零额外读盘），渲染层
		// per-row openRegistry().load() 病灶消灭。
		// identity-key-unify 单：瘦身主键映射（sessionId→project）同源派生。
		...(opts?.homeProject !== undefined ? { foreignPmSessionMap: foreignPmSessionMapByRows(regRowLive, opts.homeProject) } : {}),
		...(opts?.foreignPmRegistryPath ? { foreignPmRegistryPath: opts.foreignPmRegistryPath } : {}),
		// U3 §3.4/§3.6: unwritten-event counter + obligation face ride the same
		// render inputs (all read faces consume one assembly).
		...(pendingEventWriteCount() > 0 ? { pendingEventWrites: pendingEventWriteCount() } : {}),
	};
	return { inputs, selfIds, selfRegRow, snap };
}

/**
 * 看板装配出口（board-restructure S2 c5 切线，2026-11-30）：装配逻辑收进
 * BoardState.tick（同 tickMs memo，I1）——本函数只做「取帧 + 视图形态叠加 +
 * 渲染」：数据面（rowsOverride/snapshotRowsOverride）经 tick 参数传入，视图面
 * （allHistory/detail/stewardView 等）在 renderInputs 上叠加。renderBoard 消费
 * 同一帧的 renderInputs——三线同帧（I1），判变取 model.changeSegs（I2）。
 */
async function assembleBoard(
	entries: unknown[],
	sessionId: string,
	opts?: BoardAssembleOptions,
): Promise<{ text: string; records: TabRecord[]; ownership?: OwnershipSummary }> {
	const t = await boardState.tick(entries, sessionId, {
		...(opts?.ownershipOverride ? { ownershipOverride: opts.ownershipOverride } : {}),
		...(opts?.excludeDeliverSessionIds ? { excludeDeliverSessionIds: opts.excludeDeliverSessionIds } : {}),
		...(opts?.rowsOverride ? { rowsOverride: opts.rowsOverride } : {}),
		...(opts?.snapshotRowsOverride ? { snapshotRowsOverride: opts.snapshotRowsOverride } : {}),
		...(opts?.scopeGlobal ? { scopeGlobal: true } : {}),
	});
	const renderInputs: BoardRenderInputs = {
		...t.renderInputs,
		...(opts?.allHistory ? { collapse: false as const } : {}),
		...(opts?.detail ? { detail: true } : {}),
		...(opts?.detailKind ? { detailKind: opts.detailKind } : {}),
		...(opts?.stewardView ? { stewardView: true } : {}),
		...(opts?.labelFiltered ? { labelFiltered: true } : {}),
		...(opts?.project ? { project: opts.project } : {}),
		...(opts?.historyFold ? { historyFold: opts.historyFold } : {}),
	};
	const text = renderBoard(t.model.rows, renderInputs);
	return { text, records: t.records, ...(t.ownership ? { ownership: t.ownership } : {}) };
}

/**
 * 薄包装·现场拉取（tab_board / /tab-board 命令 / tab_history 之后的活取数线）：
 * 现场刷新归属上下文后转调唯一装配体。装配逻辑零复制。
 */
export async function assembleBoardWithTmux(
	entries: unknown[],
	sessionId: string,
	opts?: BoardAssembleOptions,
): Promise<{ text: string; records: TabRecord[]; ownership?: OwnershipSummary }> {
	// 2026-11-26 归一单②：调用方已显式注入归属上下文（测试 seam / 上游已刷新）时
	// 尊重注入，不再二次刷新覆盖（此前无条件覆盖，测试注入恒失效）；缺省才现场刷新。
	const ownership = opts?.ownershipOverride ?? await refreshOwnershipContext();
	return ownership ? assembleBoard(entries, sessionId, { ...opts, ownershipOverride: ownership }) : assembleBoard(entries, sessionId, opts);
}

/* ------------------------------------------------------------------ */
/* BoardState（看板结构重构单 S2，2026-11-30；设计正本 docs/BOARD-RESTRUCTURE-DESIGN.md） */
/* ------------------------------------------------------------------ */

/** BoardState.tick 产物：三消费线共用的同一帧（I1 同 tick 同快照）。 */
export interface BoardTick {
	/** 装配帧：作用域收窄后的行集（pushBoard/装配体渲染消费同一行集）。 */
	records: TabRecord[];
	/** 全量行（collectRecords 原样，消费线 view 层再投影）。 */
	allRecords: TabRecord[];
	/** 归属摘要（annotateSnapshotRunning 产物）。 */
	ownership?: OwnershipSummary;
	/** 渲染完整参数集（assembleRenderInputs 唯一出口产物）。 */
	renderInputs: BoardRenderInputs;
	/** 本会话装配中间件（行源保证/selfRegRow/快照）。 */
	bundle: RenderInputsBundle;
	/** prepareBoard 产物（作用域 + 收窄结果）。 */
	prepared: ReturnType<typeof prepareBoard>;
	/** collectRecords 下发面（投影/降级/计数不可用/不可定位）。 */
	projection?: Extract<ProjectionResult, { degraded: false }>;
	projectionDegraded?: string;
	countingUnavailable?: string;
	unlocatableDeliveries: Array<{ id: string; tab: string; kind: string }>;
	/** ③ model（I2 判变与渲染同源）：rows/zones/totals/changeSegs 一次算齐。 */
	model: BoardModel;
	/** 本 tick 时刻（ms）——memo 键。 */
	atMs: number;
}

/**
 * BoardState —— 看板唯一可变状态所有者（I4 先建型；30 个 let 迁入在 S3）。
 * tick：① tmux 现刷 await（TTL 缓存仅过期才现刷）→ ② snapshot（collectRecords
 * + prepareBoard + assembleRenderInputs 一次装满）→ ③ model（buildBoardModel）
 * → ④ 同 tickMs memo（I1 同 tick 同快照机械保证）。
 */
class BoardState {
	private lastTick: BoardTick | undefined;
	/** memo 键（I1）：同一 tickMs **且**同一会话 entries 快照才复用——跨会话/条目
	 *  增长（新投递/新回执入 entries）必须现算，否则同拍新事件被旧帧吞掉。 */
	private lastKey = "";

	/**
	 * 三消费线唯一取数入口。sessionId/entries 由调用方注入（host 桥 S3 收拢）。
	 * opts 透传装配差异面（rowsOverride/scopeGlobal/exclude 等——tab_board 数据面
	 * 参数与 pushBoard 自伤豁免参数）。
	 */
	async tick(
		entries: unknown[],
		sessionId: string,
		opts?: {
			excludeDeliverSessionIds?: ReadonlySet<string>;
			selfOrigin?: string;
			scopeGlobal?: boolean;
			/** tab_board 数据面（行集/兑底行/折叠行数）——view 层差异，不经 memo 合并。 */
			rowsOverride?: TabRecord[];
			snapshotRowsOverride?: TabRecord[];
			/** 测试 seam / 上游已刷新（归一单②）：显式注入归属上下文，跳过现刷。 */
			ownershipOverride?: OwnershipContext;
			// 强制重算（测试 seam；TTL/ memo 均跳过）
			force?: boolean;
		},
	): Promise<BoardTick> {
		const nowMs = Date.now();
		// registry 内容指纹（现势行数+label 集）：memo 键含它——registry 现势变化
		//（同一 tickMs 内行 label/role 改写）必须现算，不能被旧帧吞掉。
		let registryFp = "";
		try {
			const regRows = openRegistry(registryPath()).load() as never[];
			registryFp = `${regRows.length}:${regRows.map((r) => (r as { label: string }).label).sort().join(",")}`;
			// I1 read-side reconcile (U4): a duplicate sessionId (a row shape that
			// predates the write-face guard) is a visible board anomaly, never silent.
			const dupes = duplicateSessionIds(regRows as never);
			if (dupes.size > 0) {
				registryFp += `|dups:${[...dupes.keys()].sort().join(",")}`;
				debugLog("[pi-tab-orchestra board]", `registry I1 anomaly: duplicate sessionIds ${[...dupes.keys()].join(", ")}`);
			}
		} catch {
			registryFp = "unreadable";
		}
		// 世界态指纹（I1 memo 正确性）：事件日志 stamp（字节+mtime 聚合）+ 台账 mtime
		// ——entries 之外的账面变化（他会话 deliver 落事件流）也必须现算（测试实证：
		// S1 搭便车第三拍依赖事件流增量被旧帧吞掉 = 漏变化）。readProjection 的
		// stamps 同款判据，此处独立轻扫（只 stat 不读）。
		const worldFp = eventsStampFingerprint();
		const memoKey = `${sessionId}|${entries.length}|${registryFp}|${worldFp}|${(opts?.excludeDeliverSessionIds?.size ?? 0)}|${opts?.scopeGlobal ? 1 : 0}|${opts?.ownershipOverride ? "own-inj" : "own-ttl"}`;
		// ④ memo：键全等（同会话/同条目/同 registry/同事件日志 stamps/同参数面）即复用
		// 同一帧（I1 三线同帧；tickMs 窗口不再单独判——键已含世界态，跨窗口键变即现算）。
		// 带 rowsOverride 等差异参数的调用每次现算（差异面是 view 层再投影）。
		if (!opts?.force && !opts?.rowsOverride && !opts?.snapshotRowsOverride && this.lastTick && this.lastKey === memoKey) {
			return this.lastTick;
		}
		// ① tmux 现刷 await（TTL 缓存仅过期才现刷）：同帧一次 list-windows，
		// 「渲染先于归属落地」竞态窗结构性消灭（T169 实例②根治形态）。
		// 归一单② seam：调用方显式注入归属上下文时尊重注入，不再二次刷新覆盖。
		if (opts?.ownershipOverride) {
			ownershipCtxCache = opts.ownershipOverride;
			ownershipCtxFetchedAt = Date.now();
		} else {
			await maybeRefreshOwnershipAsync();
		}
		const caller = resolveCallerIdentity(sessionId, ...(lastSessionId ? [{ lastSessionId }] : []));
		// ② snapshot：账面单一读点（collectRecords 内 readBoardLedgerSnapshot）+
		// 身份/异常/作用域一次装配。
		const collected = collectRecords(entries, caller.sid, cachedOwnershipContext(), {
			excludeDeliverSessionIds: opts?.excludeDeliverSessionIds ?? caller.selfExclude,
			...(caller.selfOrigin ? { selfOrigin: caller.selfOrigin } : {}),
			selfProject: process.cwd(),
		});
		const prepared = prepareBoard(collected.records, {
			tabMarkerPresent: dispatchedForm(caller.self),
			stewardRef: resolveStewardRef(entries as never),
			registryRows: (() => {
				try {
					return openRegistry(registryPath()).load() as never;
				} catch {
					return [];
				}
			})(),
			...(caller.sid ? { callerSessionId: caller.sid } : {}),
			cwd: process.cwd(),
			...(opts?.scopeGlobal || scopeGlobalRequested(process.env) ? { globalRequested: true } : {}),
		});
		// 行集（装配内默认 = 作用域收窄结果；tab_board 数据面 rowsOverride 只替行源）。
		const regRowsNow: Array<{ label: string; sessionId?: string; windowId: RegistryRowPhysicalKey; project?: string; releasedAt?: string; role?: "pm" | "worker" }> = (() => {
			try {
				return openRegistry(registryPath()).load() as never;
			} catch {
				return [];
			}
		})();
		const livenessNow = cachedLivenessView();
		const displayLabelFix = (r: { label: string; sessionId?: string; windowId?: RegistryRowPhysicalKey }): string => {
			const live = regRowsNow.filter((t) => !t.releasedAt);
			// Identity = sessionId (U4); label fallback is display-only.
			const hit =
				(r.sessionId ? live.find((t) => t.sessionId === r.sessionId) : undefined) ??
				live.find((t) => t.label === r.label);
			if (hit && livenessNow?.available) {
				const name = livenessNow.windowNameByWindowId.get(physicalKeyOf(hit) ?? "");
				if (name) return name;
			}
			return hit?.label ?? r.label;
		};
		const rows = (opts?.rowsOverride ?? prepared.rows).map((r) => {
			const shown = displayLabelFix(r);
			return shown === r.label ? r : { ...r, label: shown, registryLabel: r.label } as TabRecord;
		});
		const mergedScoped = opts?.snapshotRowsOverride ? [...rows, ...opts.snapshotRowsOverride] : rows;
		const bundle = assembleRenderInputs(caller.sid, collected.ownership, nowMs, {
			...(collected.projectionDegraded ? { projectionDegraded: collected.projectionDegraded } : {}),
			...(collected.countingUnavailable ? { countingUnavailable: collected.countingUnavailable } : {}),
			...(prepared.scope.kind === "pm" ? { homeProject: prepared.scope.project } : {}),
			// 无人值守持久化单（2026-12-03）：盘上标志进入 renderInputs = memo 键的一部分——
			// 跨进程/重启的 on↔off 变化不再被同 tickMs memo 帧吞掉（头部标记即时反映）。
			// unattended-per-project (2026-12-11): the flag is per project — the calling
			// session's registry row project, cwd fallback for row-less sessions.
			...(isUnattendedForProject(selfTabRecordBySession(sessionId)?.project ?? process.cwd()) ? { unattended: true } : {}),
		});
		// 本会话单行化行源保证：registry 本会话行不在现行集时并入一行（归一单③）。
		const { selfIds, selfRegRow, snap } = bundle;
		const selfRowMerged = mergedScoped.some(
			(r) => (r.sessionId && selfIds.has(r.sessionId)) || (selfRegRow && r.label === selfRegRow.label),
		);
		const mergedFinal =
			!selfRowMerged && selfRegRow
				? [
						...mergedScoped,
						{
							label: selfRegRow.label,
							project: selfRegRow.project,
							status: "running",
							lastAt: snap?.lastEventAt ?? new Date(nowMs).toISOString(),
							dispatched: false,
						} as TabRecord,
					]
				: mergedScoped;
		// ③ model（I2 判变与渲染同源）：行集/三区/头部计数/判变段一次算齐。
		// P0 self-wake guard + seat exclusion (self-caused change exclusion unit,
		// 2026-12-08): the change key ignores the caller's own rows AND every row
		// dispatched by the caller's PM SEAT (seat lineage, not one sessionId) —
		// a worker row appearing/flipping is the dispatch's own consequence, zero
		// news for the PM. Anomaly/obligation rows are NOT excluded: they are real
		// changes and keep waking the PM (they re-enter the key via their own
		// anomaly/debt segments below — see test/seat-exclusion.test.ts).
		// Rows stay rendered; only the change key ignores them.
		const seatExclude = caller.seatExclude ?? caller.selfExclude;
		const selfLabels = new Set<string>();
		if (seatExclude?.size) {
			for (const t of collected.projection?.tabs.values() ?? []) {
				if (t.sessionId && seatExclude.has(t.sessionId)) selfLabels.add(t.tab);
			}
			for (const r of mergedFinal) if (r.sessionId && seatExclude.has(r.sessionId)) selfLabels.add(r.label);
		}
		const modelInput: BoardModelInput = {
			records: mergedFinal,
			...bundle.inputs,
			...(seatExclude?.size ? { excludeChangeSessionIds: seatExclude } : {}),
			...(selfLabels.size ? { excludeChangeLabels: selfLabels } : {}),
			...(collected.obligations?.length ? { obligationSegs: obligationChangeSegments(collected.obligations) } : {}),
			...(collected.obligations?.length ? { obligations: collected.obligations } : {}),
		};
		const model = buildBoardModel(modelInput);
		const boardTick: BoardTick = {
			records: mergedScoped,
			allRecords: collected.records,
			...(collected.ownership ? { ownership: collected.ownership } : {}),
			renderInputs: bundle.inputs,
			bundle,
			prepared,
			...(collected.projection ? { projection: collected.projection } : {}),
			...(collected.projectionDegraded ? { projectionDegraded: collected.projectionDegraded } : {}),
			...(collected.countingUnavailable ? { countingUnavailable: collected.countingUnavailable } : {}),
			...(collected.unlocatableDeliveries ? { unlocatableDeliveries: collected.unlocatableDeliveries } : { unlocatableDeliveries: [] }),
			model,
			atMs: nowMs,
		};
		this.lastTick = boardTick;
		this.lastKey = memoKey;
		return boardTick;
	}

	/** 测试/进程内复位（同 tickMs memo 清空）。 */
	reset(): void {
		this.lastTick = undefined;
		this.lastKey = "";
	}
}

/** 进程级 BoardState 单例（三消费线共用；S3 收拢 30 let 时成为唯一宿主）。 */
const boardState = new BoardState();

/**
 * 世界态指纹（I1 memo 正确性配套）：stateRoot/events 全 slug 的 [size,mtime] 聚合
 * （readProjection stamps 同款判据，只 stat 不读）+ 交付台账目录 mtime。
 * 事件流/台账任一落盘变化 → 指纹变 → memo 失效现算。任何读失败 = "volatile"
 *（保守：下一拍现算，不缓存旧帧）。
 */
function eventsStampFingerprint(): string {
	try {
		const root = process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT;
		const eventsDir = join(root, "events");
		let fp = "";
		const slugs = existsSync(eventsDir) ? readdirSync(eventsDir).sort() : [];
		for (const slug of slugs) {
			try {
				const st = statSync(join(eventsDir, slug, "events.jsonl"));
				fp += `${slug}:${st.size},${st.mtimeMs};`;
			} catch { /* 无日志文件：零贡献 */ }
		}
		const dlDir = join(root, "delivery-ledger");
		try {
			const st = statSync(dlDir);
			fp += `dl:${st.mtimeMs};`;
		} catch { /* 无台账目录：零贡献 */ }
		// ctl 快照 stamps（warn 线数据源）：tab 侧每事件刷快照——回合活动也翻帧
		//（tick ② snapshot 的 records 经 mergeSnapshots 消费 currentSnapshots()）。
		const ctlDirP = join(root, "ctl");
		if (existsSync(ctlDirP)) {
			for (const name of readdirSync(ctlDirP).sort()) {
				if (!name.endsWith(".status.json")) continue;
				try {
					const st = statSync(join(ctlDirP, name));
					fp += `snap:${name.replace(/\.status\.json$/, "")}:${st.size},${st.mtimeMs};`;
				} catch { /* 竞态删除：跳过 */ }
			}
		}
		return fp || "empty";
	} catch {
		return "volatile";
	}
}

/** 工具线 tick 桥（S2 c7）：tools/board.ts 经此取帧——BoardState 类本体 S3 收拢 30 let 时才公开。 */
export function boardTickForTool(
	entries: unknown[],
	sessionId: string,
	opts?: {
		excludeDeliverSessionIds?: ReadonlySet<string>;
		scopeGlobal?: boolean;
	},
): Promise<BoardTick> {
	return boardState.tick(entries, sessionId, opts);
}

/** TTL 判据 + await 现刷（tick ① 的唯一 tmux 触点；TTL 未到零 tmux 调用）。 */
async function maybeRefreshOwnershipAsync(maxAgeMs: number = OWNERSHIP_TTL_DEFAULT_MS): Promise<void> {
	if (Date.now() - ownershipCtxFetchedAt < maxAgeMs) return;
	await refreshOwnershipContext();
}

/* ---- 前台门禁整线已退役（C 单，2026-11-30）：替换为无人值守标志（domain/unattended.ts）。 */

/** 当前活跃扩展实例（ticker 跨 session_start 复用；pi 实例可能被重建——扩展重载/
 *  测试多实例——闭包捕获旧 pi 会把空闲唤醒发到旧会话面）。 */
let activePi: ExtensionAPI | undefined;

/* ---- 遥控压缩（tab_compact，2026-11-22 拍板单）进程级单例态 ----
 * boardExtension（本文件）是 unified 工厂实例的唯一宿主；handlers.ts 的 ctl
 * deps 经此桥接 requestUnified 与压缩在途态。压缩完成/失败时置回 idle。 */
let compactRequest: (() => boolean) | null = null; // unified.requestUnified（boardExtension 装配）
let compacting = false; // 压缩在途（重入拒绝）

/** handlers.ts（ctl deps）取 compact 发起函数；未装配时 null（如实报 unreachable）。 */
export function takeCompactRequest(): (() => boolean) | null {
	return compactRequest;
}

/** 压缩在途态（ctl getState isCompacting 自报 + compact 重入拒绝判据）。 */
export function isCompactingNow(): boolean {
	return compacting;
}

/** handlers.ts（ctl deps）在压缩发起/收尾时置/清在途态。 */
export function setCompacting(v: boolean): void {
	compacting = v;
}

/** boardExtension 装配 unified 发起函数（进程级单例，重载即重绑）。 */
function bindCompactRequest(request: () => boolean): void {
	compactRequest = request;
}

/** 测试专用注入口（NODE_ENV=test 才可用；生产调用为 no-op 返回 false）。 */
export function __bindCompactRequestForTest(request: () => boolean): boolean {
	if (process.env["NODE_ENV"] !== "test") return false;
	bindCompactRequest(request);
	return true;
}

/* ---- 进程级单例状态（ticker 与判变基线跨 session_start 复用；扩展重载/重复装载
   不得堆叠 ticker，也不得让旧闭包把唤醒发到旧会话面） ---- */
let lastSessionId: string | undefined;
/** 看板推送 v2 判变基线：上次推送时的看板签名（行内容指纹，不含随时钟漂移的
 *  运行龄/ctx 水位）。无事件集、无正文——内容物只有看板。 */
/** 最近一次推送时的 label→五态映射（门铃行带名：变化单名取差集，P3b）。 */
let lastStates: Map<string, TabCounts> | undefined;
/**
 * The single presentation baseline (inject-judge, BoardBaseline per design §3.2).
 * It is the only "what was delivered last" state for BOTH trigger lines. Advanced at
 * the unique point: after a successful send; consumed without a send at the consume
 * points (tab_board render success, steward's own spawn/close/ack/steer exits, idle
 * anchoring tick). Invalidated (undefined) at session_start / tree-switch / reanchor;
 * session_compact keeps the baseline but sets the postCompact flag.
 */
let lastBoardBaseline: BoardBaseline | undefined;
/** First user message after compaction: previous card no longer in context. */
let postCompactPending = false;
/** Same-turn window (S1 caller state; reset on each user input event). */
let tailSentThisTurn = false;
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
 * （PI_TAB_ORCHESTRA_TAB 在身）是「被观察对象」，不启动 idle 推送、不做搭便车——
 * 否则它每次交活产生的 deliver 进它自己的看板，判变→自我唤醒→再交活，10 分钟一次
 * 无限回路（现场实证：待处置 1→7 全是自己被自己叫醒产生的回复）。tab 侧保留
 * /tab-board 手动查询。
 */
let dispatchedTab = false; // 仅统计/兼容保留：唤醒权已改按角色判定（idleRoleGate）
/** 本进程自己的会话 id：通用防线用——本会话自己产生的 deliver 不算「有事发生」。 */
let ownSessionId: string | undefined;
/** 本会话最近一次真人输入时点（角色修复单②：异常态暂停的恢复判据）。 */
let lastUserInputAt: string | undefined;

/**
 * 唤醒角色门禁输入采集：纯函数 idleRoleGate（board-core）的现场取数。
 * board-role-visibility 收严单（2026-11-27 拍板）后判定只看 dispatched+钉定角色——
 * 原 ownLiveWorkers/ownPending（「工人兼派遣来源」放行判据）随 worker-dispatcher
 * 分支一并退役，取数面同步删除。
 */
function roleGateInputs(sid: string | undefined): {
	dispatched: boolean;
	pinned: "pm" | "worker" | undefined;
} {
	const self = selfTabRecordBySession(sid);
	const dispatched = dispatchedForm(self);
	let pinned: "pm" | "worker" | undefined;
	try {
		pinned = self?.role ?? readPinnedRole(sid);
	} catch {
		/* 读不到 = 老记录语义：保守禁言 */
	}
	return { dispatched, pinned };
}
/**
 * 异常态注入门禁取数（角色修复单②）：本会话快照的错误栏 + 真人输入时点。
 * 快照读不到/无错误 → 全零（放行）；取数失败同义（观察面自身静默降级）。
 */
function errorPauseInputs(sid: string | undefined): { apiFailStreak: number; lastErrorAt?: string; lastUserInputAt?: string } {
	try {
		const root = process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT;
		const candidates = sid
			? [sid, ...(lastSessionId && lastSessionId !== sid ? [lastSessionId] : [])]
			: lastSessionId
				? [lastSessionId]
				: [];
		for (const id of candidates) {
			const s = readSnapshotFile(root, id);
			if (s && (s.apiFailStreak > 0 || s.lastError)) {
				return {
					apiFailStreak: s.apiFailStreak,
					...(s.lastError ? { lastErrorAt: s.lastError.at } : {}),
					...(lastUserInputAt ? { lastUserInputAt } : {}),
				};
			}
		}
	} catch {
		/* 快照读不到就放行（保守不误禁） */
	}
	return { apiFailStreak: 0, ...(lastUserInputAt ? { lastUserInputAt } : {}) };
}

/** 异常态门禁判定（两条注入线同用）：暂停时返回 reason 供留痕，放行返回 undefined。
 *  导出供 handlers 的 watchdog 唤醒注入线同判（角色修复单②：watchdog 唤醒同判）。 */
export function errorPauseRejectReason(sid: string | undefined): string | undefined {
	const gate = errorPauseGate(errorPauseInputs(sid));
	return gate.paused ? gate.reason : undefined;
}

/**
 * 违规降级门取数（补录五十二）：上一回合的跨回合持久化违规计数（STATE_ROOT 下
 * violation-state.json，见 domain/violation-state.ts）。读不到/坏掉 → 零违规
 * （治理面自己的状态文件坏了不得反过来锁住唤醒）。
 */
function violationInputs(): { priorViolations: number; threshold: number; state: ViolationState } {
	const st = readViolationState(process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT);
	return { priorViolations: st.lastTurnViolations, threshold: st.lastTurnSoftThreshold, state: st };
}

/**
 * 违规降级门判定（idle 线专用）：门落时返回 {reason, hint}，放行返回 undefined。
 *
 * 语义（克制，2026-11-18 PM 拍板）：门**不否决唤醒**——世界有变化仍要叫醒人，
 * 只是把「请处置或继续」换成「本回合限派单/只读」。用户真实输入起的回合永不经过
 * 本门（input 搭便车线不调它）：用户在场即用户主导。门落必须留痕（wake-gate
 * `violation-gate:N`）。
 */
export function violationGateOutcome(): { reason: string; hint: string } | undefined {
	try {
		const inputs = violationInputs();
		const g = violationGate(inputs);
		if (g.allow) return undefined;
		return {
			reason: `violation-gate:${inputs.priorViolations}`,
			hint: violationWakeHint(inputs.priorViolations, tierNoteOf(inputs.state)),
		};
	} catch {
		/* 状态读失败：按放行（保守不误限） */
		return undefined;
	}
}

/** 分档档位标注（纯读）：有分档计数时返回档位描述，供文案如实标注。 */
function tierNoteOf(st: ViolationState): "read" | "write" | { read: number; write: number } | undefined {
	if (st.lastTurnReadViolations === undefined && st.lastTurnWriteViolations === undefined) return undefined;
	const read = st.lastTurnReadViolations ?? 0;
	const write = st.lastTurnWriteViolations ?? 0;
	if (read > 0 && write === 0) return "read";
	if (write > 0 && read === 0) return "write";
	return { read, write };
}

/** 当前持久化违规状态（handlers 启动注入/落盘判据读同此源）。 */
export function currentViolationState(): ViolationState {
	try {
		return readViolationState(process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT);
	} catch {
		return { lastTurnViolations: 0, lastTurnSoftThreshold: 0, streak: 0 };
	}
}

/** Active anomaly set scanner bridge (consume points ②③); set after the scanner is declared. */
let activeAnomalyFingerprintsRef: (() => Set<string>) | undefined;

/** 测试面：复位锚点③引用（与 resetWakeGate 同族，防测试间泄漏）。 */
/* ---- DSM: delivery drain production wiring (index injects the dispatch adapter) ---- */
import { drainDeliveries, type QueuedDelivery } from "../domain/delivery/delivery-pipeline.ts";
import type { DrainDeps } from "../domain/delivery/delivery-pipeline.ts";
/** runDispatch + sendMessage + steer adapters (index injects; avoids board→tools cycles). */
let deliveryDrainDeps: (Pick<DrainDeps, "dispatch" | "sendMessage" | "steer"> & { rows?: DrainDeps["rows"] }) | null = null;
/** Live-row source for G1 (evaluated fresh at each drain tick). */
let deliveryRowSource: (() => DrainDeps["rows"]) | null = null;
export function setDeliveryRowSource(fn: (() => DrainDeps["rows"]) | null): void {
	deliveryRowSource = fn;
}
export function setDeliveryDrainDeps(
	fn: (Pick<DrainDeps, "dispatch" | "sendMessage" | "steer"> & { rows?: DrainDeps["rows"] }) | null,
): void {
	deliveryDrainDeps = fn;
}
/** U3 (§3.4): retry face for unwritten obligation events; handlers/index injects. */
let pendingEventWriteRetry: (() => void) | null = null;
let pendingEventWriteCount: () => number = () => 0;
export function setPendingEventWriteFace(retry: (() => void) | null, count: () => number): void {
	pendingEventWriteRetry = retry;
	pendingEventWriteCount = count;
}
async function runQueuedDrain(): Promise<{ dispatched: number; blocked: number; dropped: number }> {
	if (!deliveryDrainDeps) return { dispatched: 0, blocked: 0, dropped: 0 };
	return drainDeliveries({
		...deliveryDrainDeps,
		...(deliveryRowSource ? { rows: deliveryRowSource() } : { rows: [] }),
	}).then((r) => ({ dispatched: r.dispatched.length, blocked: r.blocked.length, dropped: r.dropped.length }));
}

/** Legacy inbound-event counter (old dual-track wake gate, retired 2026-11-12): kept for API
 *  compatibility only; it takes no part in injection judgment. */
export function noteInboundEvent(): void {
	inboundRevision++;
}

/**
 * Consume request (inject-judge design §3.2, "self-caused change is consumed at the
 * source"): tab_board tool render success and the steward's own spawn/close/ack/steer
 * exits. The frame is NOT computed here — ownership/liveness may still settle right
 * after the action — instead the next pushBoard frame (the authoritative one, same
 * snapshot as the judgment) becomes the baseline without any send.
 */
let consumePending = false;
export function anchorWakeBaseline(): void {
	consumePending = true;
}

/** 本进程会话 id（index.ts receiveDelivery 自投递防线用）。 */
export function ownSessionIdForGate(): string | undefined {
	return ownSessionId;
}

/** board-ledger-unify 单①：工具链取本进程 lastSessionId 的桥接（两链 sid 同序）。 */
export function lastCallerSid(): string | undefined {
	return lastSessionId;
}

/* ---- 唤醒门禁留痕（单 10 P0，2026-11-12）：「为什么不推」逐分支可归因 ----
 * 2026-11-12 现场实测（T0→T+40 八场景）：实质变化落账（16:02:38Z deliver）到看板
 * 唤醒实际送达（16:33:23Z）之间有 ~26 分钟静默空窗，而所有否决分支零留痕，事后
 * 不可归因。本通道把 idle 推送每个否决分支的结构化 reason 落 wake-gate 事件，
 * 同 reason 节流（no-change 5min，其余 1min）不刷屏。
 */
const wakeGateTraceLast = new Map<string, number>();
/** 节流下限：no-change 每 5 分钟最多一条，其余 reason 每分钟一条（key 取 reason 首段）。 */
const WAKE_GATE_TRACE_MIN_MS: Record<string, number> = { "no-change": 5 * 60_000, "pushed": 0 };
const WAKE_GATE_TRACE_DEFAULT_MS = 60_000;

/** 门禁诊断日志（单 12）：PI_PPS_DEBUG=1 才输出；同前缀同分钟节流，防 tick 连刷。 */
const gateDebug = debugLogger("[pi-tab-orchestra wake-gate]");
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

/** role-gate 连续拒绝可见性（④，2026-11-20 拍板）：信息层计数器（idle+input 两线共用；
 *  达阈提示一次，放行即复位；永不进 watchdog 告警）。 */
const roleGateVisibility = new RoleGateVisibilityCounter(resolveRoleGateVisibilityN());
/** 可见性提示的呈现面：状态栏（有 UI）+ debug 行；取不到 UI 静默降级 debug。 */
function notifyRoleGateVisibility(ui: unknown, streak: number): void {
	try {
		const u = ui as { setStatus?: (k: string, v?: string) => void } | undefined;
		u?.setStatus?.("role-gate-visibility", `role-gate ×${streak}：本窗未登记角色 → 看板注入被拒 ×${streak}。在窗内 /role 认领（管家或工人）后恢复。`);
	} catch {
		/* 无 UI：降级 debug */
	}
	logGateDebug(ROLE_GATE_HINT);
}

export function logWakeGate(reason: string, detail?: string, source: "idle" | "input" | "session_tree" | "tool" | "self-op" = "idle", changeSegs?: { prev: BoardChangeSegments; next: BoardChangeSegments }, noteOverride?: string): void {
	try {
		const now = Date.now();
		const key = reason.split(":")[0] ?? reason;
		const min = WAKE_GATE_TRACE_MIN_MS[key] ?? WAKE_GATE_TRACE_DEFAULT_MS;
		if (min > 0 && now - (wakeGateTraceLast.get(key) ?? 0) < min) return;
		wakeGateTraceLast.set(key, now);
		// 段级 diff 留痕（wake-gate-source-unify 单②，2026-11-29 用户拍板「不要只记
		// hash」）：diff 由判定用的同一份段集算出（diffChangeSegments），日志落
		// `+pending:19→21`、`-row:label|空闲` 这类增删改段原文，禁止另拼「给人看的键」
		//（判定与留痕双真值源禁止）。无段集（非判变路径）时 detail 原样落 signature。
		let diff: string | undefined;
		if (changeSegs) {
			const segs = diffChangeSegments(changeSegs.prev, changeSegs.next);
			diff = segs.length > 0 ? segs.join(" · ").slice(0, 180) : "segs-identical";
		}
		emitEvent(
			{
				type: "wake-gate",
				reason,
				source,
				...(noteOverride
					? { note: noteOverride }
					: changeSegs
						? { signature: changeKeyHashSafe(changeSegs.next), ...(diff ? { note: diff } : {}) }
						: detail
							? { signature: detail.slice(0, 200) }
							: {}),
				by: "board",
			},
			{ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT },
		);
	} catch {
		/* 观察面自身静默降级：留痕失败不得反过来打断主流程 */
	}
}

/** 拦截侧降噪（wake-gate-log-fix 单②）：真翻转才落记录，同 reason 10min 节流；
 *  suppressed=N 记窗口内被吞掉的后续同 reason 拦截次数。 */
const GATE_TRACE_SUPPRESS_MS = 10 * 60_000;
const gateSuppressLast = new Map<string, number>();
const gateSuppressCount = new Map<string, number>();

/** 测试复位：进程级判变状态（与 resetWakeBudget 同族）。 */
export function resetWakeGate(): void {
	inboundRevision = 0;
	lastStructureKey = "";
	lastStates = undefined;
	consumePending = false;
	lastUserInputAt = undefined; // 测试间互不污染（角色修复单②）
	lastBoardBaseline = undefined; // presentation baseline (inject-judge leg 1)
	postCompactPending = false; // compaction flag resets with the baseline
	tailSentThisTurn = false;
	wakeGateTraceLast.clear(); // 留痕节流窗一并复位：测试间互不吞事件
	gateSuppressLast.clear(); // 拦截侧 10min 节流窗复位（wake-gate-log-fix 单②）
	gateSuppressCount.clear();
}
/** 最近活动时刻（idle 判变注入与空闲判定的唯一时间源）。 */
let lastActivityMs = Date.now();
/** 弱引用当前会话操作面（ticker 用；stale 全兜底）。 */
let sessionRef: {
	getSessionId(): string;
	getEntries(): unknown[];
} | null = null;
let ticker: ReturnType<typeof setInterval> | undefined;

export default function boardExtension(pi: ExtensionAPI) {
	activePi = pi;

	// unified 压缩管线（2026-11-13 重构单 A 拆至 unified-compaction.ts）：
	// 拦截标志态保留在 boardExtension 闭包内（工厂实例级，语义与搬移前一致），
	// 事件/命令注册点不变（见下方 registerUnified 调用处）。
	const unified = createUnifiedCompaction({
		getLastSessionId: () => lastSessionId,
		setLastSessionId: (id) => {
			lastSessionId = id;
		},
	}); // 活看板卡附挂已拆除（2026-11-25 差异面清理单②）：看板到达靠既有三通道
	// 遥控压缩（tab_compact 2026-11-22 拍板单）：unified 发起函数桥接给 handlers
	// 的 ctl deps（同进程单例态，模块级导出 takeCompactRequest/isCompactingNow）。
	bindCompactRequest(unified.requestUnified);

	// U1 single-runner GC gate (DESIGN §4.7): the sweep runs only in the PM-role
	// process; every other tab's ticker call is a zero-cost no-op.
	setSnapshotGcRoleGate(() => {
		try {
			return pinnedRoleOf(openRegistry().load(), lastSessionId);
		} catch {
			return undefined;
		}
	});

	/* 压缩后冻结快照注入 + 贴尾门铃计数行 + boardSignatureOf「有没有变」门铃比对
	 * 机制已整体退役（2026-11-26 看板取数面归一单①）：压缩后看板基线恢复交还
	 * input 搭便车/idle 唤醒两条活取数线（assembleBoardWithTmux 现刷），「有没有变」
	 * change judgment is owned solely by the inject judge (judgeBoardInject). The
	 * MSG_BOARD renderer stays (legacy session replay). */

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
	// 锚点②③（2026-11-26 唤醒触发面收紧单）：指纹器与作用域解析器向模块层桥接，
	// 供 tab_board 工具（锚点②）与自操作工具出口（锚点③）同源取指纹。

	/** 当前成立的异常信号指纹集（E2）：薄委托模块级 computeAnomalyLabels 唯一出口。 */
	const activeAnomalyFingerprints = computeAnomalyLabels;

	// Consume points (anchorWakeBaseline) read the anomaly set through this bridge.

	/**
	 * Board push (two trigger lines, one judge — inject-judge design §3.3):
	 * - source="input" (S1 hitchhike): judged by judgeBoardInject; injected as a
	 *   non-turn tail (triggerTurn:false) when the verdict says inject.
	 * - source="idle" (S2 idle wake): silence >= PI_PPS_IDLE_PUSH_MIN (tick side) plus
	 *   the WHEN-gates below (anchoring tick, unattended, wake budget, violation tail);
	 *   judgeBoardInject decides WHETHER to inject, as a turn. No change = no turn and
	 *   no token burn. Budget exhaustion keeps the baseline untouched so the change is
	 *   carried by the next eligible tick.
	 * - The baseline (lastBoardBaseline) has one advance point: after a successful send
	 *   (both lines). Consume points that advance without sending (lazy, at the next
	 *   pushBoard frame): tab_board render
	 *   success and the steward's own spawn/close/ack/steer exits (anchorWakeBaseline),
	 *   plus the idle anchoring tick below.
	 * Content is the board only: report bodies never enter this function.
	 */
	const pushBoard = async (ctx: { getSessionId(): string; getEntries(): unknown[] }, source: "input" | "idle", evidence?: string[]): Promise<void> => {
		// 放行侧落痕基线采样（wake-gate-log-fix 单①）：进入即拍 prevSegs 快照——
		// 本函数多处推进/复位基线，尾部落痕必须用推送前的那一份，禁止读后态。
	const prevSegsAtEntry = lastBoardBaseline?.segs;
		// board-restructure S2 c6（2026-11-30）：注入线切 State.tick（消费线②）——
		// 与装配体/tab_board 同帧取数（I1），判变取 model.changeSegs（I2）。
		const caller = resolveCallerIdentity(ctx.getSessionId(), ...(lastSessionId ? [{ lastSessionId }] : []));
		const sid = caller.sid;
		const t = await boardState.tick(ctx.getEntries(), sid, {
			...(caller.selfExclude?.size ? { excludeDeliverSessionIds: caller.selfExclude } : {}),
			...(caller.selfOrigin ? { selfOrigin: caller.selfOrigin } : {}),
		});
		if (process.env.PI_PPS_DEBUG === "1") { const oc = cachedOwnershipContext(); console.error("[OWNDBG]", oc ? "alive=" + [...(oc.aliveWindowIds ?? new Set())].join(",") : "absent"); }
		const { prepared, ownership, projection: collectedProj, projectionDegraded: collectedDegraded, countingUnavailable: collectedCountingUnavailable, model } = t;
		const boardScope = prepared.scope;
		const records = t.records;
		// board-scope 留痕（2026-11-22 排查单）：作用域分档+收窄结果每次推送均落 wake-gate，
		// 实机复核不再靠猜（60s 节流同 logGateDebug 口径）。
		logWakeGate(
			`board-scope:${boardScope.kind}${"project" in boardScope && boardScope.project ? `:${boardScope.project.replace(/[\\/]+$/, "")}` : ""}`,
			`narrowed=${prepared.narrowed} rows=${records.length}/${t.allRecords.length}${prepared.narrowed ? ` caller=${sid}` : ""}`,
			source,
		);
		// 全局水位行退役（2026-11-24 拍板）：管家异常本就在管家行状态上可见，
		// 全局行统计冗余；他项目信息走 --full/--scope-global 参数路径。指纹也不再
		// 有水位行维度（原「水位行不入指纹」的语义冲突随之消解）。
		const anomalyLabels = activeAnomalyFingerprints();
		const anomalyWindows = anomalyWindowContext();
		// 事件投影：唤醒判变唯一权威源（降级 → 本轮不推、基线不动、留痕；恢复后变化照常带出）
		// board-ledger-unify 单②：复用 collectRecords 下发的投影（唯一调用点），不再另读。
		let proj: Extract<ProjectionResult, { degraded: false }> | undefined = collectedProj;
		let projErr: string | undefined = collectedDegraded;
		// 注入线零拼参数（board-inject-parity 单结构归一）：与装配体同源消费同一
		// renderInputs 完整参数集（assembleRenderInputs 唯一出口）——本会话三件套/
		// 异常集/序号列/归属模型与装配线逐字节同参，漏传病灶物理消灭。
		// 渲染与判变同源（I2）：本帧 model 一次算齐——渲染取 renderBoardText(model, view)，
		// 判变取 model.changeSegs（旧 boardChangeSegments 独立现算已随 S2 退役）。
		const renderInputs = assembleRenderInputs(sid, ownership, Date.now(), {
			anomalyLabels,
			...(anomalyWindows ? { anomalyWindows } : {}),
			...(boardScope.kind === "pm" ? { homeProject: boardScope.project } : {}),
			...(collectedCountingUnavailable ? { countingUnavailable: collectedCountingUnavailable } : {}),
		}).inputs;
		const line = renderBoard(t.model.rows, renderInputs);
		const now = new Date().toISOString();
		const changeSegs = t.model.changeSegs;
		const changeKey = changeKeyHash(changeSegs);
		// inject-judge leg 2 (design §3.3): the projection fingerprint no longer gates
		// delivery; the idle line asks the same judgeBoardInject as S1. Only WHEN-gates
		// remain here; the frame is rendered first so the anchoring tick can consume it.
		// Pending consume request: this frame becomes the baseline and nothing is sent.
		if (consumePending) {
			consumePending = false;
			lastBoardBaseline = { text: "", changeKey, segs: changeSegs, at: new Date().toISOString() };
			lastStates = countsStateOf(records, { ownership });
			logWakeGate("anchored", undefined, "tool", { prev: changeSegs, next: changeSegs });
			if (source === "idle") return;
		}
		if (source === "idle" && !evidence?.length) {
			if (!proj) {
				logWakeGate(`gate-error:${projErr ?? "unknown"}`);
				return; // change is not lost: baseline untouched, re-judged once the projection recovers
			}
			// Anchoring tick (a WHEN-gate, not a change judgment): the first idle tick
			// after session_start / tree-switch / reanchor consumes the current frame as
			// baseline and delivers nothing, so stale state is never reported as new.
			if (lastBoardBaseline === undefined) {
				lastBoardBaseline = { text: line, changeKey, segs: changeSegs, at: new Date().toISOString() };
				lastStates = countsStateOf(records, { ownership });
				logWakeGate("anchored", undefined, "idle", { prev: changeSegs, next: changeSegs });
				return;
			}
			// Unattended gate (C unit, 2026-11-30; per-project since 2026-12-11): the PM
			// process's idle-wake gate reads its OWN project's value (registry row
			// project, cwd fallback for row-less sessions). off never injects; anchored
			// baseline stays current so the backlog is carried out once switched back on.
			if (!isUnattendedForProject(selfTabRecordBySession(sid)?.project ?? process.cwd())) {
				await logGateBlocked("unattended-gate:off", "idle", ctx);
				return;
			}
		}
		// 唤醒尾巴（补录五十二）：违规降级门落时不给「继续硬扛」的许可，改写限派单/只读。
		// 门只作用于 idle 线（用户真实输入起的回合永不拦）；门落留痕 wake-gate `violation-gate:N`。
		// 纪律回顾挂尾（拍板 1b）已随 2026-11-23「纪律回顾卡退役」拍板撤除——bash 硬闸
		// 拒绝 + bash_budget_exempt 豁免已是强制反思点，事后软提醒噪声 > 信号。看板卡本体不动。
		let violationTail = `（看板唤醒：用户已沉默 ≥${resolveIdlePushMin(process.env)} 分钟且看板有变化，请处置或继续）`;
		if (source === "idle") {
			const vg = violationGateOutcome();
			if (vg) {
				// U3 (C8, DESIGN-DELIVERY-LOOP §3.6): an obligation-driven wake is a real
				// report arriving — never a "violation". The gate only swaps the tail text
				// when the change contains NO obligation segment; a new/changed obligation
				// keeps the standard tail (the change is worth acting on, not a breach).
				const obligationDriven = changeSegs.counters.some((c) => c.startsWith("obl:"));
				if (obligationDriven) {
					logWakeGate(`violation-gate-bypassed:obligation`, undefined, "idle");
				} else {
					violationTail = vg.hint;
					logWakeGate(vg.reason, undefined, "idle");
				}
			}
		}
		try {
			// Single judge for both trigger lines (inject-judge leg 2, design §3.1/§3.3):
			// identical input shape for S1 and S2; the caller never overrides the verdict.
			// The idle line starts a turn, so an S1 tail sent earlier in this turn does not
			// count as "already injected" for it (the wake message opens a new turn).
			const verdict = judgeBoardInject({
				rendered: line,
				changeKey,
				last: lastBoardBaseline,
				flags: {
					sameTurnPushed: source === "input" && tailSentThisTurn,
					postCompact: postCompactPending,
					evidence: Boolean(evidence?.length),
				},
			});
			// Trace: verdict:<reason> + segment diff on changed. Diff comes from the
			// SAME segment set the judgment used (changeSegs = model.changeSegs, I2).
			if (!verdict.inject) {
				// The idle line keeps its historical "no-change" reason (grep surface).
				logWakeGate(source === "idle" && verdict.reason === "no-change" ? "no-change" : `verdict:${verdict.reason}`, undefined, source, { prev: lastBoardBaseline?.segs ?? changeSegs, next: changeSegs });
				lastStates = countsStateOf(records, { ownership });
				return;
			}
			if (source === "idle") {
				// Wake turn (the only budget-consuming channel): budget is a WHEN-gate,
				// judged before the send; baseline untouched when suppressed.
				if (!allowWakeTurn()) {
					emitEvent(
						{
							type: "wake-suppressed",
							reason: "budget",
							source,
							signature: changeKey.slice(0, 200),
							by: "board",
						},
						{ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT },
					);
					return;
				}
				(activePi as unknown as { sendUserMessage?: (c: string, o?: unknown) => void })?.sendUserMessage?.(
					`${line}\n${violationTail}`,
					{ deliverAs: "followUp" },
				);
			} else {
				// S1 hitchhike line: non-turn tail (triggerTurn:false).
				const content = evidence?.length ? `${line}\n${evidence.join("\n")}` : line;
				(activePi ?? pi).sendMessage(
					{ customType: MSG_COUNTS, content, display: true, details: { at: now, source } },
					{ triggerTurn: false },
				);
				tailSentThisTurn = true;
			}
			// Baseline advance is the unique point, AFTER a successful send (both lines);
			// the post-compact flag is consumed by this injection.
			lastBoardBaseline = { text: line, changeKey, segs: changeSegs, at: now };
			postCompactPending = false;
		} catch (e) {
			/* stale：放弃（下个 tick/消息重判），留痕可归因；基线不动（变化不丢） */
			const msg = e instanceof Error ? e.message : String(e);
			logWakeGate(`send-error:${msg}`);
			logGateDebug(`idle wake send failed: ${msg}`);
			return;
		}
		// 放行侧落痕（wake-gate-log-fix 单①，2026-11-29 用户拍板）：仪表装在被拦一侧、
		// 放行一侧零记录是「什么变化导致了唤醒」查不出的根因之一——真正注入成功时
		// 记 reason=pushed，note 带段级 diff 原文（段集取判定用的同一份 changeSegs，
		// 禁止另算）。无 diff 但确实 push（首次锚定后首投等基线缺失场景）记
		// pushed:anchor 并注明。source 细分（单③）：idle/input 线各为独立 source，
		// evidence 直推附注，供 grep 归因。
		{
			const prevSegs = evidence?.length ? undefined : prevSegsAtEntry;
			const diffSegs = diffChangeSegments(prevSegs, changeSegs);
			// anchor 标签只给「基线缺失/首投」真形态（board-same-view 单②，2026-12-01 实机
			// 定性：06:13:09 与 06:21:30 两次 pushed:anchor 均为误标——行集无变化重复投递
			// 时 diff 为空但基线在身，不是基线缺失；诊断标签混淆会误导排查方向）。诊断面
			// 与判定面同源但语义分离：reanchor/session_tree 等**复位动作**在 logWakeGate
			// 侧有独立 reason（anchored:reanchor / tree-switch:baseline-reset），不靠 anchor
			// 反推。
			const anchorCase = prevSegsAtEntry === undefined;
			logWakeGate(
				anchorCase ? "pushed:anchor" : "pushed",
				undefined,
				source,
				{ prev: prevSegs ?? changeSegs, next: changeSegs },
				anchorCase
					? "anchor：基线缺失/首投，无段级 diff 可记"
					: evidence?.length
						? `evidence直推 · ${diffSegs.join(" · ").slice(0, 180)}`
						: diffSegs.length === 0
							? "re-push（段集与上次基线相同，同状态重投）"
							: diffSegs.join(" · ").slice(0, 180),
				);
		}
		// Injection succeeded: refresh the per-row counts snapshot (anomaly clock below).
		lastStates = countsStateOf(records, { ownership });
		try {
			const liveRoot = process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT;
			const own = cachedOwnershipContext();
			for (const sg of scanAnomalySignals(
				{
					stateRoot: liveRoot,
					mailboxDir: MAILBOX_DIR,
					...(own ? { windowIdBySessionId: own.windowIdBySessionId, aliveWindowIds: own.aliveWindowIds } : {}),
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

	/**
	 * Blocked-side noise reduction (wake-gate-log-fix unit ②): a blocked branch does not
	 * log on every tick — the current frame is compared with the baseline first and an
	 * unchanged board leaves zero log; a real change is logged with the segment diff
	 * (same frame as the judgment: model.changeSegs), throttled per reason.
	 */
	const logGateBlocked = async (reason: string, source: "idle" | "input", ctx?: { getSessionId(): string; getEntries(): unknown[] }): Promise<void> => {
		try {
			const key = reason.split(":")[0] ?? reason;
			// diff segment set: same source as the judgment (baseline segs vs the current frame).
			// No baseline yet (before the anchoring tick) or frame failure: no segments, reason only.
			let segs: { prev: BoardChangeSegments; next: BoardChangeSegments } | undefined;
			if (ctx && lastBoardBaseline) {
				try {
					const caller = resolveCallerIdentity(ctx.getSessionId(), ...(lastSessionId ? [{ lastSessionId }] : []));
					const frame = await boardState.tick(ctx.getEntries(), caller.sid, {
						...(caller.selfExclude?.size ? { excludeDeliverSessionIds: caller.selfExclude } : {}),
						...(caller.selfOrigin ? { selfOrigin: caller.selfOrigin } : {}),
					});
					segs = { prev: lastBoardBaseline.segs, next: frame.model.changeSegs };
				} catch { /* frame failure: no diff to attach */ }
			}
			if (!segs || changeKeyHash(segs.next) === lastBoardBaseline!.changeKey) {
				gateSuppressCount.delete(key); // no change: noise reset (no suppress accumulation)
				return;
			}
			const now = Date.now();
			const suppressed = gateSuppressCount.get(key) ?? 0;
			if (now - (gateSuppressLast.get(key) ?? 0) < GATE_TRACE_SUPPRESS_MS) {
				gateSuppressCount.set(key, suppressed + 1);
				return;
			}
			gateSuppressLast.set(key, now);
			gateSuppressCount.set(key, 0);
			logWakeGate(reason, undefined, source, segs, suppressed > 0 ? `suppressed=${suppressed}` : undefined);
		} catch { /* 拦截留痕失败静默：不打断主流程 */ }
	};

	/** ticker：检出 tab 状态变化（仅变化才动）+ idle 判变注入。 */
/**
 * F4 reason-text input: the current live tmux window id set (adapter-layer
 * fact bundle; the physical key never escapes the protocol layer — gate 2).
 * Used ONLY for the release reason wording; never an action target.
 */
async function liveWindowIdSetForSweep(): Promise<Set<string>> {
	try {
		return await liveWindowIdsViaAdapter();
	} catch {
		return new Set();
	}
}

	const tick = async (): Promise<void> => {
		// 自动档无主快照 GC（补录二十）：默认关（env 未设零开销）；1h 节流
		maybeAutoGcSnapshots(debugLogger("[pi-tab-orchestra snapshot-gc]"));
		// U3 §3.4: retry unwritten obligation events every tick, before anything else
		// reads the ledger (a recovered write must land before the next query).
		try {
			pendingEventWriteRetry?.();
		} catch { /* retry never breaks the tick */ }
		// DSM: delivery drain (repo-fact gates re-evaluated each tick), fire-and-
		// forget, never breaks the tick; failures emit a drain-error event (the
		// dqfix lesson: never silent).
		void runQueuedDrain().catch((e) => {
			// F5: emitEvent's internal failure path records the failure itself
			// (degraded/emit-failures.jsonl); the debug line is the second face.
			emitEvent({ type: "system", subtype: "dsm", action: "drain-error", note: e instanceof Error ? e.message : String(e), by: "agent:delivery-drain" }, {});
			logGateDebug(`delivery drain failed: ${e instanceof Error ? e.message : String(e)}`);
		});
		// 归属上下文 TTL 刷新（单 13）：到期才真刷新，成本一次时间比较
		maybeRefreshOwnership();
		// unattended-per-project (2026-12-11): tick low-frequency reread of the
		// per-project map (one stat; reload only on mtime change) — another process's
		// /unattended write becomes visible within one tick.
		refreshUnattendedFromDisk();
		// evfix unit (2026-12-08): event-face self-probe, low frequency (default
		// 60m, PI_PPS_EVENT_PROBE_MS to override; 0 = off). A failed write->readback
		// surfaces as a degraded note on the board header (no new watchdog signal).
		maybeRunEventProbe();
		// Closeout 0d (2026-12-10): stale-ACCEPTED sweep — re-derive LANDED/SETTLED
		// from durable facts (event blob + target session file) for chains whose
		// carrier file is already gone (the poll-keyed settle face can never see
		// them again). Durable-facts-only derivation, never ahead of the fact.
		try {
			settleStaleAccepted({});
		} catch { /* sweep never breaks the tick; failures recorded by the module */ }
		// budget 持久化单（2026-12-08）：同款 mtime 低频重读——其他进程 /budget 写盘
		//（budget.json）后本进程 ≤1 tick 可见。
		refreshBudgetOverrideFromDisk();
		// U4 empty-seat recycling (decision 2026-12-11): rows with no sessionId are
		// released when their declared pid is dead; never-declared rows fall to the
		// 30m age rule. Window existence is NOT an input. Pure planner + one locked
		// registry write pass; one system(seat-filled audit) note via the identity
		// event face when rows actually leave.
		try {
			const regRowsSweep = openRegistry(registryPath()).load();
			const plan = planEmptySeatSweep(regRowsSweep);
			if (plan.length > 0) {
				openRegistry(registryPath()).removeByTabIds(plan.map((r) => r.tabId));
				for (const r of plan) {
					emitEvent({ type: "system", subtype: "seat-swept", tabId: r.tabId, reason: r.reason, by: "empty-seat-sweep" } as never, {});
				}
			}
			// F4 dead-row release (2026-12-11 user decision + taskbook
			// obligations-followup): a row whose session is dead AND whose window is
			// gone is RELEASED by the tick (sanctioned writer). The row's windowId is
			// never used to act on any window: the live set here is an INPUT ONLY
			// (window-gone fact); a row whose window is alive but running another
			// session is structurally excluded by the planner. Release = releasedAt
			// patch + one `tab-released` event with the reason.
			// F4: dead-row release needs no tmux fact at all (row-only write; the
			// live window set is deliberately NOT an input — a row whose window is
			// alive but runs another session is still released as a row, and that
			// window is never touched from here). The READER's own row is never a
			// sweep candidate: this process declares its liveness through its own
			// running session, not through a ctl snapshot the sweep could miss.
			const selfRowTabId = regRowsSweep.find((r) => r.sessionId === sessionRef?.getSessionId?.())?.tabId;
			const deadPlan = planDeadRowSweep(
				regRowsSweep.filter((r) => r.tabId !== selfRowTabId),
				{ liveWindowIds: await liveWindowIdSetForSweep() },
			);
			if (deadPlan.length > 0) {
				for (const r of deadPlan) {
					openRegistry(registryPath()).mutateByTabId(r.tabId, { releasedAt: new Date().toISOString(), releasedReason: r.reason });
					emitEvent({ type: "tab-released", tabId: r.tabId, reason: r.reason, by: "dead-row-sweep" } as never, {});
				}
			}
		} catch { /* sweep is hygiene: never fatal */ }
		const ctx = sessionRef;
		if (!ctx) return;
		// 判变定时注入（2026-11-11 拍板：敲门退役改判变定时注入）：origin 空闲满
		// 阈且计数判变（countsKey ≠ 上次注入基线）→ 注入默认视图全量行（同搭便车
		// 管线同信封）；注入后基线更新，同一次变化终身注入一次；无变化零注入；
		// origin 活跃（回合内/刚输入）时不注入，等空闲窗判（不打断）。
		try {
			// 看板注入按角色判定（board-role-visibility 收严单，2026-11-27 拍板：仅 PM
			// 可见）：沿革=补录三十·追加单（2026-11-17）按钉定角色判——原「!dispatched →
			// allow(origin)」是 identity 未区分手动窗时代的产物，2026-11-24「无身份≠PM」
			// 后手动窗语义应算 worker；本单收严为四态：手动窗/工人/无钉定角色老记录一律
			// 禁言，仅钉定角色 pm 放行；工人的看板需求走 /tab-board 手动查询（人的通道，
			// 不受角色门禁）。否决一律留痕。
			if (Date.now() - lastActivityMs >= resolveIdlePushMin(process.env) * 60000) {
				// 异常态暂停（角色修复单②，2026-11-18）：上一回合 LLM 调用失败（429/额度
				// 耗尽）时 idle 唤醒短路不注入——否则错误滚屏每 10 分钟灌一轮上下文。
				// 恢复条件 = 收到用户真实输入；否决留痕（watchdog 唤醒同判见 handlers）。
				const pauseReason = errorPauseRejectReason(ctx.getSessionId());
				if (pauseReason) {
					await logGateBlocked(`error-pause:${pauseReason}`, "idle", { getSessionId: () => ctx.getSessionId(), getEntries: () => ctx.getEntries() });
				} else {
					// 无人值守门禁（C 单，2026-11-30 用户拍板，替代前台门禁）判在 pushBoard
					// 内（本函数 idle 分支的指纹判定后）：off 时仍然锚定基线（否则 off 期间
					// 基线永远缺失，切 on 后首 tick 会把积压变化吸进锚定基线、「变化不丢」破），
					// 只是不注入。S1 搭便车与 watchdog 告警线不经此门。
							const gate = idleRoleGate(roleGateInputs(ctx.getSessionId()));
						if (gate.allow) {
							// 渲染时同步现势化（2026-11-24 拍板 4：工人行=活窗机械强一致，去
							// fire-and-forget 竞态；崩溃残留靠渲染时 reconcile 自愈）。
							await refreshOwnershipContext();
							await pushBoard({ getSessionId: () => ctx.getSessionId(), getEntries: () => ctx.getEntries() }, "idle");
							roleGateVisibility.reset();
							try { (ctx as unknown as { ui?: { setStatus?: (k: string, v?: string) => void } }).ui?.setStatus?.("role-gate-visibility", undefined); } catch { /* 无 UI */ }
						} else {
							await logGateBlocked(`role-gate:${gate.reason}`, "idle", { getSessionId: () => ctx.getSessionId(), getEntries: () => ctx.getEntries() });
							// ④ 连续拒绝可见性（信息层）：达阈提示一次（状态栏+debug），永不进告警。
							const v = roleGateVisibility.record();
							if (v.reached) notifyRoleGateVisibility((ctx as unknown as { ui?: unknown }).ui, v.streak);
						}
				}
			}
		} catch (e) {
			// F5 (forensics): idle-push failures leave a wake-gate trace, never
			// console-only - a silently dead push line is exactly how the worker
			// report-loss went unnoticed for hours.
			const detail = e instanceof Error ? e.message : String(e);
			try {
				emitEvent(
					{ type: "wake-gate", reason: "idle-push-failed", source: "idle", note: detail.slice(0, 200), by: "board" },
					{ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT },
				);
			} catch { /* trace face unavailable: fall through to debug */ }
			logGateDebug(`tick idle-push failed: ${detail}`);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		// 覆写前暂存旧会话 id（2026-11-23 三修②安全网）：同进程会话轮换的旧值线索。
		lastSessionId = ctx.sessionManager.getSessionId();
		ownSessionId = lastSessionId;
		initUnattendedFromEnv(selfTabRecordBySession(lastSessionId)?.project ?? process.cwd()); // unattended-per-project (2026-12-11): disk is the source of truth for this project; a missing map entry seeds from PI_PPS_UNATTENDED=1 (env-init) else off
		initBudgetOverrideFromDisk(); // budget 持久化单（2026-12-08）：盘为真值源——文件存在读盘（重启/切窗不再静默回默认），无文件落盘缺省 null
		lastActivityMs = Date.now();
		lastUserInputAt = undefined; // 新会话基线：异常态暂停状态不跨会话携带
		unified.resetFlag();
		lastStates = undefined;
		lastStructureKey = "";
		lastBoardBaseline = undefined; // new session baseline: do not inherit the previous session's rows
		consumePending = false;
		postCompactPending = false;
		tailSentThisTurn = false;
		// 本窗 windowId（2026-11-23 三修②安全网）：ticker 重锚补试定位本窗行用；
		// TMUX_PANE 直接可解（currentWindowId 同款判定），取不到 = 非 tmux = 无安全网。
		const pane = process.env.TMUX_PANE;
		void refreshOwnershipContext();
		sessionRef = {
			getSessionId: () => ctx.sessionManager.getSessionId(),
			getEntries: () => ctx.sessionManager.getEntries(),
		};
		// 单实例语义：session_start 只保留一个 ticker（扩展重载/重复装载不堆叠）。
		// 被派遣 tab 仍挂 ticker（快照 GC/归属 TTL）；tick 内 idle 推送按角色门禁 idleRoleGate 判。
		if (ticker) clearInterval(ticker);
		ticker = setInterval(tick, resolveBoardTickMs(process.env));
		ticker.unref?.();
	});

	// Shutdown symmetry (U1 follow-up flake root cause, 2026-12-10): the ticker
	// outlived the session and every test that assembled board.ts kept a live
	// interval firing after env teardown - the event-face probe then resolved the
	// FIXED state root (production) and wrote degraded/event-probe.json there
	// (test-setup-guard LEAK, exit 3; the same face once swept production
	// snapshots). session_shutdown stops the interval - production reload and
	// test teardown both go through this event.
	pi.on("session_shutdown", () => {
		if (ticker) {
			clearInterval(ticker);
			ticker = undefined;
		}
	});

	// 活动信号：输入/回合结束即刷新活动时刻（idle 判变注入的空闲窗起点）
	const markActivity = (): void => {
		lastActivityMs = Date.now();
	};

	pi.on("input", async (event, ctx) => {
		markActivity();
		// 新回合起点（补录五十一）：免检尾巴的「每回合只投一次」窗口从此重开。
		// 必须在搭便车投递之前复位——本次 input 本身就是这一回合的起点。
		tailSentThisTurn = false;
		// 真人输入时点（角色修复单②）：interactive = 用户真实输入，是异常态暂停的
		// 恢复判据（错误后用户发话 → 暂停解除）。扩展注入不算——那是任务书/steer。
		if ((event as { source?: string }).source === "interactive") {
			lastUserInputAt = new Date().toISOString();
		}
		// §8 搭便车（2026-11-11 定稿落地）：origin 被真实消息唤醒时判变注入页脚
		//（triggerTurn:false，随当前回合入上下文，不独立起回合）；计数没变零注入。
		// 替代退役的 ticker 周期门铃行——watchdog 恢复唯一主动敲门。
		try {
			// 搭便车线同用角色门禁（board-role-visibility 收严单 2026-11-27：仅 PM可见；
			// 沿革=2026-11-17 用户实证「派遣来源的 PM搭便车看板也被禁」后按钉定角色放行）。
			// 现行：PM 放行，手动窗/工人/无钉定角色老记录一律禁言（tab 侧仍可 /tab-board
			// 手动查询），否决留痕 source=input。异常态不拦搭便车线（用户在场，看板随回合无害）。
			const gate = idleRoleGate(roleGateInputs(ctx.sessionManager.getSessionId()));
			if (process.env.PI_PPS_DEBUG === "1") console.error("[PG]", gate.reason);
			if (gate.allow) {
				// 归属上下文现势化（2026-11-19 缺口单）：与 /tab-board、tab_board 同口径——
				// 渲染前 await refreshOwnershipContext()。此前只读 session_start fire-and-forget
				// 的缓存（有竞态）+ ticker TTL 刷新，窗口刚关闭、缓存未转新时注入看板把已关
				// tab 当活窗渲染（2026-11-19 实证：会话开头注入块含已关窗残影行）。await
				// 同时天然闭合 session_start 竞态：首注入必在刷新完成后。同步刷失败时
				// refreshOwnershipContext 内部落 available=false（保守不误判），行为同旧版。
				await refreshOwnershipContext();
				// evidence passthrough (inject-judge leg 1): the input event may carry
				// watchdog evidence lines; they route through the judge's exempt flag.
				const evLines = (event as { evidence?: string[] }).evidence;
				await pushBoard({ getSessionId: () => ctx.sessionManager.getSessionId(), getEntries: () => ctx.sessionManager.getEntries() }, "input", evLines);
				roleGateVisibility.reset();
				try { (ctx as unknown as { ui?: { setStatus?: (k: string, v?: string) => void } }).ui?.setStatus?.("role-gate-visibility", undefined); } catch { /* 无 UI */ }
			} else {
				await logGateBlocked(`role-gate:${gate.reason}`, "input", ctx.sessionManager);
				// ④ 连续拒绝可见性（信息层）：达阈提示一次（状态栏+debug），永不进告警。
				const v = roleGateVisibility.record();
				if (v.reached) notifyRoleGateVisibility((ctx as unknown as { ui?: unknown }).ui, v.streak);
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

	// 树切换感知（board-tree-ghost 单②）：/tree 切分支后内核重绘屏幕（chatContainer.clear
	 // + renderInitialMessages），但滚动区历史渲染输出残留——旧看板卡越积越多（2026-11-28
	 // 用户拍板「污染当前窗口要修」）。扩展侧可感知：内核 navigateTree 成功后 emit
	 // session_tree {newLeafId, oldLeafId}（core/extensions/types.d.ts:651/:1175）。
	 // Disposition: reset the presentation baseline (lastBoardBaseline=undefined) so the
	 // 搭便车必重投一次现势看板（变化不丢，去重不会静默吞掉切树后的现势态）；
	 // newLeafId===oldLeafId（同节点，内核已有短路但防御式判等）不动作。
	pi.on("session_tree", (event) => {
		if (event.newLeafId === event.oldLeafId) return;
		lastBoardBaseline = undefined; // tree switch: baseline reset — first message after switching re-injects
		postCompactPending = false;
		tailSentThisTurn = false;
		// The next idle tick finds no baseline and anchors on the fresh frame (delivers
		// nothing), so a stale change is never reported as a new one.
		logWakeGate("tree-switch:baseline-reset", undefined, "session_tree");
	});

	// session_compact 看板注入分支已退役（2026-11-26 取数面归一单①）：压缩后
	// 看板基线不再冻结注入，交还 input 搭便车 / idle 唤醒两条活取数线
	//（assembleBoardWithTmux 现刷）按需带出。lastSessionId 登记保留（快照/账面
	// 归属仍需会话 id 现势）。
	pi.on("session_compact", (_event, ctx) => {
		lastSessionId = ctx.sessionManager.getSessionId();
		// inject-judge leg 1 (design §3.2 invalidation point): after compaction the
		// previously delivered card is no longer in context — keep the baseline but
		// set the post-compact flag so the next user message re-injects once.
		postCompactPending = true;
	});

	/* unified 压缩管线（2026-11-13 重构单 A 拆至 unified-compaction.ts）：事件/命令在原位置经 unified.registerUnified(pi) 接线 */
	unified.registerUnified(pi);

	/* 看板卡呈现（board-same-view 单，2026-12-01 用户拍板「用户看到的与 LLM 上下文看到的必须一模一样」）：
	 * 全量渲染（Box+Text 完整 raw）——禁止截断内容本体。board-tree-ghost 单（2026-11-28）
	 * 引入的单行折叠（collapsedCard 只画首行）与上下文层全量内容构成两套呈现，且当回合
	 * 注入卡同样被折叠（用户 14:14-14:16 实证注入位单行卡），已废；「历史卡堆积占屏」
	 * 的原始动机若要治理，走渲染层视觉弱化等另解，不许再截内容。同一 renderer 同时
	 * 服务历史卡回放与当回合注入（pi 内核两路径共用 registerMessageRenderer 注册），
	 * 一致性由 board-same-view 回归锁逐字节断言。
	 */
	const boardCard = (raw: string, theme: { bg(color: string, text: string): string }, outputPad: number) => {
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(raw, 0, 0));
		return box;
	};

	pi.registerMessageRenderer<{ at?: string }>(MSG_BOARD, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : "";
		return boardCard(raw, theme, outputPad);
	});

	// 注入卡渲染器（board-inject-parity 单②取舍记录）：[tab-counts] 标签是协议
	// 标识泄漏（sendMessage 的 customType 是机械路由键，不该进呈现面）。内核
	// registerMessageRenderer 支持 custom message 定制渲染（dist/modes/interactive/
	// components/custom-message.js：customRenderer 在场即整卡交扩展画，缺省才画
	// `[customType]` 头）——注册后呈现只画正文，与 MSG_BOARD 等本扩展其余卡同款
	// 样板（Box + Text）。选 renderer 而非换 customType/改前缀：协议键保持稳定
	//（wake-delivery-form 等测试与留痕按 customType=tab-counts 对账），零兼容面。
	// 渲染器（board-same-view 单）：同 MSG_BOARD——全量 Box+Text，与上下文层同一出口；
	// collapsedCard 单行折叠已废（用户拍板「不许两套呈现」，见上方 board-same-view 注释块）。
	pi.registerMessageRenderer(MSG_COUNTS, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : "";
		return boardCard(raw, theme, outputPad);
	});

	// 渲染器保留（tab-violation-recall）：回顾注入已退役，旧会话回放仍能渲染历史卡。
	pi.registerMessageRenderer<{ at?: string }>(MSG_VIOLATION_RECALL, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : "";
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(raw, 0, 0));
		return box;
	});

	// 纪律提醒卡（纪律提醒通道改造 2026-11-22）：独立系统卡（discipline-notice），
	// 与看板卡同底色样板——回合内警告与回合开头回顾共用此类型
	pi.registerMessageRenderer<{ at?: string }>(MSG_DISCIPLINE_NOTICE, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : "";
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(raw, 0, 0));
		return box;
	});

	const boardCommandHandler = async (args: string, ctx: ExtensionContext) => {
		lastSessionId = ctx.sessionManager.getSessionId();
		// 台账对账 GC（补录十七，触发①看板渲染）：fire-and-forget，不阻塞渲染
		reconcileLedgersFireAndForget(
			debugLogger("[pi-tab-orchestra reconcile]"),
			process.env[BOARD_DIR_ENV_VAR],
		);
		// 归属判定上下文现势化（补录十九）：渲染前刷新，tmux 不可用降级保守
		await refreshOwnershipContext();
		const ui = ctx.ui;
		const flags = args.trim().split(/\s+/);
		const full = flags.includes("--full");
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
				const res = voidStaleDeliveries({ confirm, log: debugLogger("[pi-tab-orchestra void-stale]") });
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
				const res = gcBlobs({ confirm, log: debugLogger("[pi-tab-orchestra gc-blobs]") });
				notifyQuiet(ui, gcBlobsSummary(res));
			} catch (err) {
				notifyQuiet(ui, `gc-blobs 失败：${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		// 视角统一（2026-11-23 追加拍板 #6）：用户命令与本会话 PM 卡同源同过滤——
		// buildBoardText 内部走 prepareBoard 同一条管线（caller 角色判定 + PM 默认域
		// 收窄 + 全局水位行同款文案），拒绝双轨；--scope-global / --full 语义与
		// tab_board 工具 scope="global" / full=true 镜像一致。
		// 丢行根因修复（2026-11-24 三视图归一单）：渲染前现势化 ownership——命令路径
		// 原先用 session_start 的陈旧缓存（缺新开窗 → verdict=none → running 行被判
		// 无主折出视图，16:51 现场实证 self-deliver-fix 行丢失），与 input 搭便车线
		// 同款 await（board/board.ts 注释同口径）。
		// 2026-11-26 归一单②：统一装配出口 assembleBoardWithTmux（现刷归属模型，
		// 时序彩票根除——不再读全局缓存）。
		const { text } = await assembleBoardWithTmux(ctx.sessionManager.getEntries(), lastSessionId ?? "unknown", {
			allHistory: full,
			// P1 1.5 PM 镜头：被派遣会话拉看板自动过滤本项目（复用 board-filter）
			...(dispatchedForm(selfTabRecordBySession(lastSessionId)) ? { project: process.cwd() } : {}),
			...(flags.includes("--scope-global") ? { scopeGlobal: true } : {}),
		});
		notifyQuiet(ui, text);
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


	/* ------------------------------------------------------------ */
	/* tab_ledger 只读工具（任务台账结构化查询 + codemode 管线数据面）  */
	/* ------------------------------------------------------------ */
	// 场地兼容：老测试桩/降级环境可能没有 registerTool —— 有才注册（只读工具，缺了不影响看板）
	if (typeof pi.registerTool === "function")
		pi.registerTool({
			name: "tab_ledger",
		label: "Tab disposition ledger (read-only)",
		description:
			"Read-only structured view of the deterministic tab lifecycle ledger (§7 Phase 7): per-tab status " +
			"(running/reported/exited/closed), report outcome & changes (commit), open items, pending questions, and an event " +
			"timeline (question/answered/report/exited). Zero-LLM; rebuilt from session entries + persisted board ledgers + live snapshots, " +
			"so it survives restarts and context compaction. " +
			"**边界**：本工具 = 投递处置账目的结构化出口（disposition ledger 的查询口）；进程/角色归属查 tab_board。" +
			"默认视图收敛为工作集（在跑 + 欠账/待处置/追问 + 待答），其余历史折一行计数；full=true 展开历史但受 limit " +
			"（默认 50，按 recency 倒序取最新）与 since（ISO 日期）约束，单次封顶 500（超限报错，改用筛选或 grep " +
			"events.jsonl 考古）。Outcome/Changes/Open items 单字段截 ~120 字（全文 tab_history 兜底）。 " +
			"tab=<label> 定点查询：命中即全量展开（含已结 tab）。status/debt 筛选与 tab_board 同名参数对齐。 " +
			"codemode 脚本拿 structuredContent（§1.1 精简 schema：id/kind/state 必备 + label/project/status/role 管线消费字段；" +
			"人读长字段不进 schema，要细节走 tab_history）。",
			// runtime 支持（codemode/execute.js 读 tool.outputSchema），本版 .d.ts 未声明 → 结构兼容断言
			...(LEDGER_OUTPUT_SCHEMA ? { outputSchema: LEDGER_OUTPUT_SCHEMA } : {}),
		parameters: Type.Object({
			tab: Type.Optional(Type.String({ description: "Optional tab label filter (exact or prefix match); matched tabs are shown in full." })),
			full: Type.Optional(Type.Boolean({ description: "Expand settled history (bounded: default limit 50, cap 500, newest first). Default: workset only + one history-count line." })),
			limit: Type.Optional(Type.Number({ description: "Full mode: max settled tabs returned (default 50, cap 500; over cap errors)." })),
			since: Type.Optional(Type.String({ description: "Full mode: only tabs with recency (lastAt/exitedAt/…) >= this ISO date; stacks with limit." })),
			status: Type.Optional(Type.String({ description: 'Filter by status: "running" | "reported" | "exited" | "closed" | "dead-inferred" | "orphan-snapshot".' })),
			debt: Type.Optional(Type.Boolean({ description: "Only tabs with 待处置/有欠账/需追问 deliveries (语义与 tab_board debt=true 对齐)." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				lastSessionId = ctx.sessionManager.getSessionId();
				await refreshOwnershipContext(); // 活窗计数现势化（2026-11-11 拍板：只数真实活跃窗口）
				const entries = ctx.sessionManager.getEntries();
				const { records } = collectRecords(entries, lastSessionId ?? ctx.sessionManager.getSessionId(), cachedOwnershipContext()); // 只读：不落盘台账
				// 副角色标注（ROLE-SINGLE-PM）：与 /tab-board 同口径的渲染层标注
				const filter = params.tab?.trim();
				const selected = filter
					? records.filter((r) => r.label === filter || r.label.startsWith(filter))
					: records;
				// §6 投递→处置时间线（补录十七）：处置账本记录并入时间线
				// board-ledger-single-read 单：tab_ledger 账面也走唯一读点（同参同源）。
				const _ledgerSnap = readBoardLedgerSnapshot(lastSessionId ?? "unknown", { selfProject: process.cwd() });
				const dispositions = Object.values(_ledgerSnap.ledger.deliveries) as DeliveryRecord[];
				// 补录三十一：默认收敛为工作集（full=false）；定点查询（tab=）命中即全量展开；
				// full 展开受 limit（默认 50 封顶 500，超限报错）+ since 约束。验证错误
				// （limit 超封顶/since 非法）由 ledgerView 抛出、catch 统一回报。
				const bounded = filter
					? { full: true } // 定点查询 = 全量展开该 tab（小结果集，不折行）
					: { full: params.full === true, ...(params.limit != null ? { limit: params.limit } : {}), ...(params.since ? { since: params.since } : {}), ...(params.status ? { status: params.status } : {}), ...(params.debt === true ? { debt: true } : {}) };
				// I5 双出口（board-restructure S2 c8，2026-11-30）：结构化出口切
				// boardModelToLedgerView——消费 tick 帧的 model.rows 同一行集（与文本出口
				// 逐字段可对账），行筛选（tab= 前缀）保持工具线语义。
				const tickFrame = await boardState.tick(entries, lastSessionId ?? ctx.sessionManager.getSessionId(), { force: true });
				const view = boardModelToLedgerView(tickFrame.model, { structured: true }, {
					events: extractTabEvents(entries),
					dispositions,
					now: new Date().toISOString(),
					...(bounded as { full?: boolean; limit?: number; since?: string; status?: string; debt?: boolean }),
				});
				// tab= 前缀筛选语义保留：model.rows 全集 → selected 子集再过 ledgerView。
				if (filter) {
					const viewFiltered = ledgerView(selected, extractTabEvents(entries), new Date().toISOString(), dispositions, bounded);
					Object.assign(view, viewFiltered);
				}
				// codemode 管线（CODEMODE-PIPELINE 拍板单）：结构化出口 = ledgerView 裁剪出的管线消费
				// 字段面。deliveries 取数 = 投影待处置（含 manual 标记）∪ 台账非 voided 记录（含终态），
				// 与 applyEventOverlay 同一合流口径；不替脚本做过滤（模板层管）。
				const overlayRecords = Object.values(_ledgerSnap.ledger.deliveries).filter((d: DeliveryRecord) => !d.voided);
				for (const t of view.tabs) {
					const rec = t as LedgerTab & { registryRole?: "pm" | "worker" };
					t.deliveryRecords = overlayRecords.filter((d) => d.tab === t.label);
					// registry 角色（annotateRegistrySource 已并到 records 上，经 selected 传入 view）
					const role = (selected.find((s) => s.label === t.label) as TabRecord & { registryRole?: "pm" | "worker" } | undefined)?.registryRole;
					if (role) rec.registryRole = role;
				}
				if (filter && selected.length === 0) {
					const known = records.map((r) => r.label).join(", ") || "(none)";
					return textResult(`No tab matches "${filter}". Known labels: ${known}`);
				}
				// 补录三十一：考古指引随回报（历史真源不在本工具，全量考古走事件日志/定点回放）
				const guide =
					"考古指引：历史真源 = events.jsonl + 处置台账文件；全量考古 grep 事件日志，定点回放用 tab_history（label/sessionId）。";
				return {
					content: [{ type: "text" as const, text: JSON.stringify(view, null, 2) + "\n" + guide }],
					details: undefined,
					structuredContent: structuredLedgerView(view),
				};
			} catch (err) {
				return textResult(`Error building tab_ledger: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});
}
