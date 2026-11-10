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

import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, generateSummaryWithUsage } from "@earendil-works/pi-coding-agent";
import {
	BOARD_RECENT_ENV_VAR,
	resolveRecentWindowMs,
	BOARD_TICK_ENV_VAR,
	COMPACT_IDLE_ENV_VAR,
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
	countsLine,
	countsKey,
	skeletonInstructions,
	auditSkeleton,
	clampSkeleton,
	emptyLedger,
	type BoardLedger,
	type TabRecord,
	type TabStatus,
} from "./board-core.ts";
import { STATE_ROOT, listSnapshotSessionIds, readSnapshotFile } from "./snapshot.ts";
import { execTmux, parseListWindows, LIST_FORMAT } from "./tabs.ts";
import { registryPath, openRegistry } from "./ownership.ts";
import { snapshotFreshLabels } from "./reconcile.ts";
import {
	applyAutoFollowUp,
	loadMergedDeliveryLedger,
	tabDispositions,
	type DeliveryRecord,
} from "./dispositions.ts";
import { buildNotePatch } from "./reconcile-core.ts";
// BOARD-EVENTS-UNIFY P2：读侧投影（TabView/DebtView 由事件日志 fold；degraded 保守降级）
import { readProjection, unansweredQuestions, debtsOf, type ProjectionResult } from "./projection.ts";
import { annotateSnapshotRunning, type OwnershipContext, type OwnershipSummary } from "./reconcile-core.ts";
import { reconcileLedgersFireAndForget, pruneLegacyLedgers, type PruneLegacyResult } from "./reconcile.ts";
import { gcOrphanSnapshots, maybeAutoGcSnapshots, type GcSnapshotsResult } from "./gc-snapshots.ts";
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
			ownershipCtxCache = { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false };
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
	} catch {
		ownershipCtxCache = { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false };
	}
	return ownershipCtxCache;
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

function saveLedger(sessionId: string, ledger: BoardLedger): void {
	try {
		mkdirSync(ledgerDir(), { recursive: true });
		writeFileSync(ledgerPath(sessionId), JSON.stringify(ledger, null, "\t"));
	} catch {
		/* 台账写不进去不致命：会话内提取照常工作 */
	}
}

/**
 * 台账强同步（2026-11-08 watchdog 校准修复）：origin 收到回执/自退邮件时
 * 立即把相位写进磁盘台账（不等 board ticker 的下一轮提取）——台账 running
 * 滞后是 overdue 误报的根因之一。跨会话合并读取后写入指定 origin 会话的
 * 台账文件。供 index.ts（邮箱轮询）与 tab_close 审计共用。
 */
export function markLedgerTab(
	originSessionId: string,
	label: string,
	patch: Partial<TabRecord> & { status: TabStatus },
	now = new Date().toISOString(),
): void {
	try {
		const ledger = loadLedger(originSessionId);
		const prev = ledger.tabs[label];
		ledger.tabs[label] = {
			...(prev ?? {}),
			label,
			project: patch.project ?? prev?.project ?? "",
			pendingQuestions: patch.pendingQuestions ?? prev?.pendingQuestions,
			...patch,
			lastAt: patch.lastAt ?? prev?.lastAt ?? now,
		};
		ledger.updatedAt = now;
		saveLedger(originSessionId, ledger);
	} catch {
		/* 台账写不进去不致命：回执注入照常工作 */
	}
}

/**
 * tab_note 写入（补录十七 A）：每 tab 一条覆盖写的自由笔记，空串 = 清除。
 * 纯存原文，不加工、不参与机械判断、不影响相位与计数；仅看板 --detail 显示。
 * 跨会话合并读取后写入当前会话台账文件（与 markLedgerTab 同一写路径）。
 * 行不存在时以最小行创建（status 保守取 running，后续回执/自退事件照常覆盖）。
 */
export function writeTabNote(
	originSessionId: string,
	label: string,
	note: string,
	author: string,
	now = new Date().toISOString(),
): { ok: boolean; cleared: boolean } {
	try {
		const ledger = loadLedger(originSessionId);
		const prev = ledger.tabs[label];
		const { patch, cleared } = buildNotePatch(prev?.note, note, author, now);
		ledger.tabs[label] = {
			...(prev ?? {}),
			label,
			project: prev?.project ?? "",
			// 最小行创建：无记录时保守取 running（后续回执/自退事件照常覆盖）
			status: prev?.status ?? "running",
			...(prev?.lastAt ? {} : { lastAt: now }),
			...patch,
		};
		ledger.updatedAt = now;
		saveLedger(originSessionId, ledger);
		return { ok: true, cleared };
	} catch {
		return { ok: false, cleared: false };
	}
}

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
	try {
		for (const id of listSnapshotSessionIds(STATE_ROOT)) {
			const s = readSnapshotFile(STATE_ROOT, id);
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
export function collectRecords(entries: unknown[], sessionId: string, ownership?: OwnershipContext): { ledger: BoardLedger; records: TabRecord[]; ownership?: OwnershipSummary; projectionDegraded?: string } {
	const now = new Date();
	const records: TabRecord[] = extractTabRecords(entries);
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
	// §6 处置台账（补录十七）：合并读取处置账本，逐 tab 贴处置统计（处置列/
	// --debt/标红提示取数）；kind 提问待处置超 24h 的自动需追问在内存视图生效
	// （磁盘持久化由 origin 侧周期 tick 与 tab_ack 写入承担）。
	try {
		const dl = loadMergedDeliveryLedger(sessionId || "unknown");
		applyAutoFollowUp(dl, now.getTime());
		const byTab = new Map<string, DeliveryRecord[]>();
		for (const rec of Object.values(dl.deliveries)) {
			const list = byTab.get(rec.tab) ?? [];
			list.push(rec);
			byTab.set(rec.tab, list);
		}
		for (const r of merged) {
			const list = byTab.get(r.label);
			if (list) r.deliveries = tabDispositions(list, now.getTime());
		}
	} catch {
		/* 账本不可读：处置列整列 — */
	}
	// §5 读侧投影（BOARD-EVENTS-UNIFY P2）：事件日志 fold 的 TabView/DebtView
	// 叠加进记录（提问未答 → pendingQuestions；欠账/追问/超 24h 未处置 → 处置
	// 计数取大）。degraded = 事件日志不可用：跳过叠加，读数回退旧台账口径
	// （保守不虚计），降级原因随视图标注。
	let projectionDegraded: string | undefined;
	try {
		const proj: ProjectionResult = readProjection();
		if (proj.degraded) {
			projectionDegraded = proj.reason;
		} else {
			for (const r of merged) {
				const pt = proj.tabs.get(r.label);
				if (!pt) continue;
				const uq = unansweredQuestions(pt);
				if (uq > (r.pendingQuestions ?? 0)) r.pendingQuestions = uq;
				const debts = debtsOf(pt, { now: now.getTime() });
				if (debts.length > 0) {
					const d0 = r.deliveries ?? { pending: 0, debt: 0, followUp: 0, stalePending: 0 };
					const count = (t: string) => debts.filter((x) => x.debtType === t).length;
					r.deliveries = {
						...d0,
						debt: Math.max(d0.debt, count("disposition-debt")),
						followUp: Math.max(d0.followUp, count("disposition-followup")),
						stalePending: Math.max(d0.stalePending, count("receipt-unhandled")),
					};
				}
			}
		}
	} catch (e) {
		projectionDegraded = e instanceof Error ? e.message : String(e);
	}
	return { ledger, records: annotated.records, ownership: annotated.summary, projectionDegraded };
}

/**
 * 渲染单一来源：collectRecords + renderBoard（提取+落盘+渲染）。allHistory=全史
 * （/tab-board --all）；dedupeDebt=活卡去重（补录二：挂账全文归摘要骨架，活卡只保 ⚑ 未答）。
 */
export function buildBoardText(
	entries: unknown[],
	sessionId: string,
	opts?: { allHistory?: boolean; dedupeDebt?: boolean },
): string {
	const now = new Date();
	const { ledger, records: merged, ownership, projectionDegraded } = collectRecords(entries, sessionId, cachedOwnershipContext());
	saveLedger(sessionId || "unknown", ledger);
	// 仪表盘收敛（补录二）：在跑+带挂账/未答者明细行；已结无欠账者折叠计数行。
	// recentWindowMs 只决定计数行「近 N 天」窗宽。
	return renderBoard(merged, {
		now: now.toISOString(),
		nowMs: now.getTime(),
		recentWindowMs: resolveRecentWindowMs(process.env),
		ownership,
		...(projectionDegraded ? { projectionDegraded } : {}),
		...(opts?.dedupeDebt ? { dedupeDebt: true } : {}),
		// /board --all：逐单全量（不折叠），结构化全史查 /portfolio
		...(opts?.allHistory ? { collapse: false } : {}),
	});
}

export default function boardExtension(pi: ExtensionAPI) {
	let lastSessionId: string | undefined;

	/* ------------------------------------------------------------ */
	/* 门铃计数：压缩后冻结全量快照 + 常态贴尾单行计数（补录八拍板）     */
	/* ------------------------------------------------------------ */

	/** 最近一次推送的计数判变键（session 生命周期内；null = 未推过）。 */
	let lastCountsKey: string | null = null;
	/** 弱引用当前会话操作面（ticker 用；stale 全兜底）。 */
	/** 最近活动时刻（活跃期绝不碰前缀）。 */
	let lastActivityMs = Date.now();
	/** 本空闲窗是否已请求过维护压缩。 */
	let compactRequested = false;
	/**
	 * unified 拦截标志：仅扩展自己发起的压缩（/unified、TTL 维护）置位；
	 * session_before_compact 见标志才返回 unified 摘要并清除。原生 /compact
	 * 与自动溢出压缩无标志 → 不拦截，走内置自由摘要（压缩后照旧追加活看板卡）。
	 * 带时间戳：发起后压缩迟迟未发生的边界下，标志过期自动失效，不劫持原生压缩。
	 */
	let unifiedNextCompactAt = 0;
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
	/** 弱引用当前会话操作面（ticker 用；stale 全兜底）。 */
	let sessionRef: {
		getSessionId(): string;
		getEntries(): unknown[];
		compact(options?: unknown): void;
		/** compact 的 promise 形态：catch 内核同步拒绝（维护重试语义依赖）。 */
		compactP(): Promise<unknown>;
	} | null = null;
	let ticker: ReturnType<typeof setInterval> | undefined;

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
			// 快照即基线：计数判变键以快照现势锚定，之后的推送只报增量变化
			const { records } = collectRecords(ctx.sessionManager.getEntries(), lastSessionId ?? "unknown");
			lastCountsKey = countsKey(records);
		} catch {
			return; // stale：放弃注入（新运行时自行接管）
		}
	};

	/**
	 * 门铃计数贴尾推送（补录八第②层）：计数三元组与上次不同才追加一条新的
	 * MSG_COUNTS 条目（追加不原地改——历史条目不动，前缀缓存不破；明细撤出
	 * 模型上下文，由 tab_board/portfolio 按需拉取）。计数没变 = 零注入零改写。
	 */
	const pushCountsIfChanged = (ctx: { getSessionId(): string; getEntries(): unknown[] }): void => {
		const sid = lastSessionId ?? ctx.getSessionId();
		// 先经 buildBoardText 合并+落盘台账（保 ticker 路径的台账持久化语义），再取记录判变
		buildBoardText(ctx.getEntries(), sid);
		const { records } = collectRecords(ctx.getEntries(), sid);
		const key = countsKey(records);
		if (key === lastCountsKey) return; // 计数无变化：什么都不产生
		lastCountsKey = key;
		try {
			pi.sendMessage(
				{ customType: MSG_COUNTS, content: countsLine(records), display: true, details: { at: new Date().toISOString(), key } },
				{ triggerTurn: false },
			);
		} catch {
			/* stale：放弃（下个 tick 重判） */
		}
	};

	/** ticker：检出 tab 状态变化（仅变化才动）+ TTL 对齐维护窗判定。 */
	const tick = (): void => {
		// 自动档无主快照 GC（补录二十）：默认关（env 未设零开销）；1h 节流
		maybeAutoGcSnapshots((m) => console.error(`[pi-project-switcher snapshot-gc] ${m}`));
		const ctx = sessionRef;
		if (!ctx) return;
		try {
			// 门铃计数：三元组变化 → 贴尾追加计数行（零 LLM、不 context_edit）
			pushCountsIfChanged(ctx);
			// TTL 对齐维护：空闲≈阈值时发起一次真压缩（unified 管线），摘要
			// 调用吃缓存尾热；活跃期绝不触发，本空闲窗只触发一次。
			if (maintenanceDue(lastActivityMs, Date.now(), resolveCompactIdleMin(process.env), compactRequested)) {
				compactRequested = true; // 先锁（防在途重复点火）
				requestUnified();
				// 编程式真压缩 → session_before_compact unified 管线。
				// 必须 catch：pi 内核 compact 会同步拒绝（"Already compacted"/
				// "Nothing to compact (session too small)"/无模型/handler 异常），
				// 不接住则冷却锁永不释放，整个空闲窗静默卡死无重试。
				void ctx.compactP().then(() => {
					compactRequested = true;
				}).catch(() => {
					// 失败（内核同步拒绝）：保持冷却锁，重试窗（默认 10min）后
					// 解锁重试——既不静默卡死整窗，也不按 30s tick 连打失败压缩
					setTimeout(() => {
						compactRequested = false;
					}, resolveCompactRetryMs(process.env)).unref?.();
				});
			}
		} catch {
			/* stale / 无 compact 能力：静默 */
		}
	};

	pi.on("session_start", (_event, ctx) => {
		lastSessionId = ctx.sessionManager.getSessionId();
		lastActivityMs = Date.now();
		compactRequested = false;
		unifiedNextCompactAt = 0;
		lastCountsKey = null;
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
		if (!ticker) {
			ticker = setInterval(tick, resolveBoardTickMs(process.env));
			ticker.unref?.();
		}
	});

	// 活动信号：输入/回合结束即刷新活动时刻，并解除本窗维护锁
	const markActivity = (): void => {
		lastActivityMs = Date.now();
		compactRequested = false;
	};

	pi.on("input", (_event, _ctx) => {
		markActivity();
		// 补录十一追加拍板（2026-11-08）：每次输入时渲染的看板投影（input 侧
		// ui.notify 统计行+在跑行）整体撤除——detail-only 通知每次输入都冲刷
		// 状态行，与门铃计数行/拉取式看板（tab_board/portfolio）职责重叠。
		// 仅保留 markActivity（活动信号），不再做任何 TUI 投影。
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
				console.error(`[pi-project-switcher] 骨架审计未过，clamp 原文兑底：${audit.reason}`);
				return { skeleton: clampSkeleton(text), usage };
			}
			for (const v of audit.violations) console.error(`[pi-project-switcher] 分拣违规：${v}`);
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
			(m) => console.error(`[pi-project-switcher reconcile] ${m}`),
			process.env[BOARD_DIR_ENV_VAR],
		);
		// 归属判定上下文现势化（补录十九）：渲染前刷新，tmux 不可用降级保守
		await refreshOwnershipContext();
		const ui = ctx.ui;
		const flags = args.trim().split(/\s+/);
		const all = flags.includes("--all");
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
				const res = voidStaleDeliveries({ confirm, log: (m) => console.error(`[pi-project-switcher void-stale] ${m}`) });
				notifyQuiet(ui, voidStaleSummary(res));
			} catch (err) {
				notifyQuiet(ui, `void-stale 失败：${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		const text = buildBoardText(ctx.sessionManager.getEntries(), lastSessionId ?? "unknown", { allHistory: all });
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
				const entries = ctx.sessionManager.getEntries();
				const { records } = collectRecords(entries, lastSessionId ?? ctx.sessionManager.getSessionId()); // 只读：不落盘台账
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
				return textResult(JSON.stringify(view, null, 2));
			} catch (err) {
				return textResult(`Error building portfolio: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});
}
