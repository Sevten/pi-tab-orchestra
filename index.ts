/**
 * pi-project-switcher — manage multiple pi processes (tabs) in one tmux
 * window set: manual create/switch/close, agent dispatch with contracts,
 * and mailbox-based report returns. See DESIGN-v2.md.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, InputEventResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { debugLog, debugLogger } from "./debug.ts";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readFileSync, readdirSync, statSync, realpathSync, writeFileSync } from "node:fs";
import {
	TAB_ABORT_DESCRIPTION,
	TAB_CLOSE_DESCRIPTION,
	TAB_REOPEN_DESCRIPTION,
	TAB_REMODEL_DESCRIPTION,
	TAB_STEER_DESCRIPTION,
	TAB_MESSAGE_DESCRIPTION,
	TAB_HANDOFF_DESCRIPTION,
	handoffMarker,
	buildHandoffBrief,
	buildReceiptHeader,
	ASK_USER_DESCRIPTION,
	LIST_SESSIONS_DESCRIPTION,
	LIST_TABS_DESCRIPTION,
	RETURN_PROJECT_DESCRIPTION,
	TAB_SPAWN_DESCRIPTION,
	SWITCH_PROJECT_DESCRIPTION,
	type SwitchMode,
} from "./templates.ts";
import { checkTargetPath, projectHolder } from "./guards.ts";
import { listSessions, resolveAdoptTarget } from "./discovery.ts";
import { insideTmux, makeTmux, TAB_ENV_VAR, unmanagedPiWindows } from "./tabs.ts";
import { openRegistry } from "./ownership.ts";
import { buildAttachedRecord, matchWindowProbe, resolveAttachTarget, type SocketProbe } from "./attach.ts";
import { MAILBOX_DIR, MAILBOX_DIR_ENV_VAR, MAILBOX_INTERVAL_ENV_VAR, formatReportMessage, startPolling, sweepOrphanDeliveries, wantsWake, type Mail } from "./mailbox.ts";
import { ErrorWatcher, formatErrorMailBody, resolveErrorWatchThreshold, ERROR_WATCH_THRESHOLD_ENV_VAR } from "./error-watcher.ts";
import {
	answerForTab,
	MSG_QUESTION,
	MSG_RELAY,
	MSG_DELIVERY,
	MSG_DOWNLINK,
	MSG_TOMBSTONE,
	questionCardText,
	QuestionBoard,
	receiptText,
	rebuildPending,
	routeInput,
	STATUS_KEY,
	tombstoneCardText,
	deliveryCardText,
	downlinkCardText,
	type DeliveryDetails,
	type DownlinkDetails,
	type PendingQuestion,
	type QuestionDetails,
	type RelayDetails,
	type TombstoneDetails,
} from "./questions.ts";
import { renderHistory, readSessionReading, countActiveTurnsFile } from "./session-reader.ts";
import { CtlServer, callCtl, CTL_PROTOCOL_VERSION } from "./ctl-socket.ts";
import { resolveRegistryModel } from "./remodel-core.ts";
import { backfillSessionNameLines, buildReopenPiArgs, decideReopen, reopenLabel } from "./reopen-core.ts";
import { PolicyEnforcer, validatePolicy, type ToolPolicy } from "./policy.ts";
import {
	OriginBudget,
	ORIGIN_BUDGET_CONFIG_FILE,
	ORIGIN_BUDGET_ENV_VAR,
	resolveOriginBudget,
} from "./origin-budget.ts";
import { POLICY_ENV_VAR, type EntryLike } from "./dispatch.ts";
import type { SignalKind } from "./watchdog-core.ts";
import {
	DISPOSITIONS,
	loadMergedDeliveryLedger,
	applyEventOverlay,
	ackDelivery,
} from "./dispositions.ts";
import { effectiveModel, execListModel, MODEL_ENV_VAR, validateModelSpec } from "./model.ts";
import type { HistoryView } from "./session-reader.ts";
import {
	claimKickoffMail,
	KICKOFF_ENV_VAR,
	parseKickoffEnv,
	watchKickoff,
} from "./kickoff.ts";
import {
	DOWNLINK_ENV_VAR,
	discardDownlink,
	downlinkPending,
	formatDownlinkMessage,
	listDownlinksFor,
	parseDownlinkEnv,
	takeDownlink,
	writeDownlink,
} from "./downlink.ts";
import {
	SnapshotState,
	STATE_ROOT,
	ctlDir,
	ctlSocketPath,
	sessionIdFromSessionFile,
	listSnapshotSessionIds,
	readSnapshotFile,
	removeSnapshotFile,
	summarizeToolArgs,
	writeSnapshotFile,
	type StatusSnapshot,
	EXPECTED_SILENCE_ENV_VAR,
} from "./snapshot.ts";
import { collectRecords, currentSnapshots, noteInboundEvent, ownSessionIdForGate, refreshOwnershipContext } from "./board.ts";
import { annotateSnapshotRunning } from "./reconcile-core.ts";
import { presentedAnomaly, renderBoard, resolveRecentWindowMs } from "./board-core.ts";
import { applyBoardFilter, validateBoardFilter, zeroHitNote } from "./board-filter.ts";
import { resolveHistoryTarget } from "./history-resolve.ts";
import { decideClose, quitTabMechanically } from "./close.ts";
import {
	candidateLines,
	readHandoff,
	resolveHandoffTarget,
	writeHandoff,
	type HandoffCandidate,
	type HandoffFacts,
} from "./handoff.ts";
import { readMergedLedger } from "./board.ts";
import { parseReportMessage, type TabStatus } from "./board-core.ts";
import {
	deliverOnSettle,
	resolveOriginSessionId,
} from "./delivery.ts";
import { deliveryRenderMode, inheritGoal, readProjection, releasedLabels, tabLevelReadNeeded } from "./projection.ts"; // BOARD-EVENTS-UNIFY P2/P3a
import { resolveStateRoot } from "./dispositions.ts"; // 现取 env（STATE_ROOT 常量首载冻结，测试隔离会失真）
import { basename, join } from "node:path";
import {
	IDLE_CONFIG_FILE,
	IDLE_ENV_VAR,
	IDLE_TICK_MS,
	IdleWatchdog,
	resolveIdleConfig,
	tombstoneEventText,
} from "./idle-exit.ts";
import { emitEvent, projectForTab, readEmitFailures, readEvents, resolveEventsRoot } from "./events.ts"; // P1 双写 + 单 1：显式项目解析、失败可观测
import { deliveryReconcileLine, reconcileDeliveryEvents } from "./delivery-reconcile.ts"; // 单 1 必修 3：账实对账
import { mergeAckCandidates, resolveAckTarget, type AckCandidate } from "./ack-target.ts"; // 单 2：离线处置寻址
import { findLastEnter } from "./breadcrumbs.ts";
import {
	dispatchToTab,
	extractGoal,
	parseTabMarker,
	projectName,
	resolveMode,
	writeTabEnterBreadcrumb,
	type DispatchPlan,
} from "./dispatch.ts";
import { migrateSessionFile, validateSwitchInput } from "./inplace.ts";
import {
	annotateByIdsOnDisk,
	annotateEventOnDisk,
	annotatePendingByKindOnDisk,
	loadEvents,
	resolveWatchdogStateRoot,
	startWatchdog,
	type WatchdogHandle,
} from "./watchdog.ts";
import { reconcileLedgersFireAndForget } from "./reconcile.ts";
import {
	formatReport,
	locateSessionFile,
	migrateSessions,
	sessionsRootFor,
	type MigrateOptions,
} from "./migrate.ts";

const MAX_TABS = 8;

/** Uniform tool result: text content + the required empty details field. */
function textResult(text: string): { content: { type: "text"; text: string }[]; details: undefined } {
	return { content: [{ type: "text", text }], details: undefined };
}

export default function (pi: ExtensionAPI) {
	const tmux = makeTmux();
	const registry = openRegistry();

	/**
	 * 本进程的邮箱目录与轮询间隔。env 可整体覆盖（场地隔离与集成测试用）；
	 * 被派遣 tab 的 per-dispatch 目录优先走 DOWNLINK env（§2.1 下行队列与
	 * 上行邮箱同址），再退进程级 env / 默认。
	 */
	const mailboxDir =
		parseDownlinkEnv(process.env[DOWNLINK_ENV_VAR])?.mailbox ||
		process.env[MAILBOX_DIR_ENV_VAR] ||
		MAILBOX_DIR;
	const intervalRaw = Number(process.env[MAILBOX_INTERVAL_ENV_VAR] ?? "");
	const mailboxIntervalMs = Number.isFinite(intervalRaw) && intervalRaw > 0 ? intervalRaw : undefined;

	/** This process's session identity, captured on session_start. */
	let mySessionId = "";
	/** §6 自动需追问周期 tick（origin 侧；10min）。 */
	const AUTO_FOLLOW_TICK_MS = 10 * 60 * 1000;
	let autoFollowTimer: ReturnType<typeof setInterval> | undefined;
	let mySessionFile = "";
	/** 本进程所在 tmux 窗口（P10：getState 自报，/attach 据此认窗）。 */
	let myTmuxWindowId: string | undefined;

	/* -------------------------------------------------------------- */
	/* Idle self-exit (tab side, DESIGN-final §3.3.3 ④)                */
	/* -------------------------------------------------------------- */

	/** 空闲自退看门狗：只在被派遣的 tab 里存；装表 ≠ 启动，return_project 才 arm。 */
	let idleWatchdog: IdleWatchdog | null = null;
	let idleTimer: ReturnType<typeof setInterval> | undefined;
	const IDLE_STATUS_KEY = "tab-idle";

	const refreshIdleStatus = () => {
		try {
			const left = idleWatchdog?.remainingMinutes ?? null;
			lastCtx?.ui?.setStatus?.(
				IDLE_STATUS_KEY,
				left == null ? undefined : `⏾ 空闲 ${left} 分钟后自退（任何输入重置）`,
			);
		} catch {
			/* 无 UI 模式：不影响计时 */
		}
	};

	/**
	 * 到期自退：先留痕再退（/quit 之后就没机会写文件了）。留痕 = 看板事件
	 * （BOARD-EVENTS-UNIFY §8 §15 定稿：exit + system(subtype=tombstone) 双事件，
	 * 不寄信封零唤醒；origin 下次拉看板自然看到）。
	 */
	const selfExitTab = (ctx: ExtensionContext, idleMinutes: number) => {
		const meta = parseTabMarker(process.env[TAB_ENV_VAR]);
		const label = meta?.label ?? basename(process.cwd());
		const tombText = tombstoneEventText({ tabLabel: label, idleMinutes });
		// 事件日志双写（P1）：exit 留痕 + system(subtype=tombstone) 看板事件
		emitEvent({
			type: "exit",
			tab: label,
			...(mySessionId ? { sessionId: mySessionId } : {}),
			by: "idle-exit",
			reason: `idle ${idleMinutes}min`,
		}, { text: tombText });
		emitEvent({
			type: "system",
			subtype: "tombstone",
			tab: label,
			...(mySessionId ? { sessionId: mySessionId } : {}),
			by: "idle-exit",
		}, { text: tombText });
		const pane = process.env.TMUX_PANE;
		if (!pane) {
			// 不在 tmux 里（接管/调试场景）：不杀自己，只如实说
			try {
				notifyQuiet(ctx, 
					`idle timeout reached but this tab is not inside a tmux pane; staying alive (tombstone event written)`,
					"warning",
				);
			} catch {
				/* 无 UI：留痕已落，就这样 */
			}
			return;
		}
		void tmux.sendText(pane, "/quit");
	};

	/**
	 * 补录十三①：settle 自动投递（被派遣 tab；零 LLM）。抓最后一条正式回复
	 * → 解析 kind 标记（忘标兜底结论+未分类）→ 投邮箱。lastDeliveredText 防
	 * 连续 settle 重复投同一段话（进程内状态，重启即清零重投一次，无损）。
	 */
	let lastDeliveredText: string | undefined;
	const settleDelivery = async (): Promise<void> => {
		const ctx = lastCtx;
		if (!ctx) return;
		const marker = parseTabMarker(process.env[TAB_ENV_VAR]);
		const outcome = await deliverOnSettle({
			originSessionId: resolveOriginSessionId(
				() => ctx.sessionManager.getEntries() as never[],
				marker,
			),
			tabSessionId: mySessionId,
			tabCwd: process.cwd(),
			...(marker?.label ? { label: marker.label } : {}),
			mailboxDir: marker?.mailbox ?? mailboxDir,
			sessionFile: ctx.sessionManager.getSessionFile() ?? "",
			skipSameAs: lastDeliveredText,
		});
		if (outcome.delivered && outcome.text) lastDeliveredText = outcome.text;
	};

	/* -------------------------------------------------------------- */
	/* Q&A channel: tab → user → tab, zero tokens on the steward side  */
	/* -------------------------------------------------------------- */

	/** 挂起问题看板（本会话的状；重启由会话卡片重建，问题不过期）。 */
	const board = new QuestionBoard();
	/**
	 * 最近一次事件上下文。mailbox 轮询跑在定时器里，拿不到 handler 的 ctx，
	 * 但呈现卡片/状态栏需要 UI——session_start 与 input 都会刷新它（会话
	 * 切换也会重发 session_start，不会拿着旧会话的 ctx 不放）。
	 */
	let lastCtx: ExtensionContext | undefined;

	const refreshQuestionStatus = () => {
		try {
			lastCtx?.ui?.setStatus?.(STATUS_KEY, board.statusText());
		} catch {
			/* 无 UI 模式（json/print）：状态栏不存在，不影响路由 */
		}
	};

	/* 卡片渲染：问题卡与送达回执。content 同时是 LLM 上下文里的文本（自带
	 * 一行抬头），渲染时把抬头换成带样式的表头，不重复展示。 */
	const cardBody = (content: string, header: string): string =>
		content.startsWith(header) ? content.slice(header.length).replace(/^\n+/, "") : content;

	pi.registerMessageRenderer<QuestionDetails>(MSG_QUESTION, (message, { outputPad }, theme) => {
		const d = message.details;
		const raw = typeof message.content === "string" ? message.content : "";
		const head = theme.fg(
			"warning",
			`🙋 tab 提问 @${d?.n ?? "?"} · ${d?.tabLabel ?? "?"} (${d?.tabProject ?? "?"})`,
		);
		const body = d ? cardBody(raw, `[tab 提问 @${d.n} · ${d.tabLabel} (${d.tabProject})]`) : raw;
		const hint = theme.fg(
			"dim",
			`↳ @${d?.n ?? "N"} <答复> 直回 tab · 直接输入=回管家（默认 origin）`,
		);
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}\n${body}\n${hint}`, 0, 0));
		return box;
	});

	/** 补录十三②③：settle 投递渲染器。BOARD-EVENTS-UNIFY §8 P2 拉模式：只有
	 *  提问/系统通知走一行唤起（details.text 为空即不渲染正文）；渲染路径
	 *  永不读 blob 正文（§11-2 红线）。 */
	pi.registerMessageRenderer<DeliveryDetails>(MSG_DELIVERY, (message, { outputPad }, theme) => {
		const d = message.details;
		const kindColor = d?.kind === "提问" ? "warning" : d?.kind === "结论" ? "success" : "dim";
		const id = d?.kind === "提问" ? `@${d.n}` : `#${d?.n ?? "?"}`;
		const head = theme.fg(
			kindColor as "warning" | "success" | "dim",
			`📮 tab 邮件 ${id} · ${d?.tabLabel ?? "?"} (${d?.tabProject ?? "?"}) · kind:${d?.kind ?? "?"}${d?.unclassified ? " · 未分类" : ""}`,
		);
		const hint = theme.fg(
			"dim",
			d?.kind === "提问"
				? `↳ @N <答复> 直回 tab · 直接输入=回管家 · 拉模式：正文不进对话（/tab-board / tab_history）`
				: "↳ 一行唤起（拉模式）：明细 /tab-board",
		);
		const body = d?.text ? `\n${d.text}` : "";
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}${body}\n${hint}`, 0, 0));
		return box;
	});

	/** 补录十五（COMM-ARCH-V2 §8-9）：origin→tab 消息也渲染给用户；原文进
	 *  details，进上下文的正文仅信封头一行。 */
	pi.registerMessageRenderer<DownlinkDetails>(MSG_DOWNLINK, (message, { outputPad }, theme) => {
		const d = message.details;
		const raw = typeof message.content === "string" ? message.content : "";
		const head = theme.fg(
			"success",
			`→ tab ${d?.tabLabel ?? "?"}${d?.tabProject ? ` (${d.tabProject})` : ""} · ${d?.task ? "任务书" : "下行消息"}${d?.windowId ? ` · ${d.windowId}` : ""}`,
		);
		const hint = theme.fg("dim", "↳ 用户可见回显；原文未入管家上下文");
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}\n${d ? d.text : raw.replace(/^\[[^\]]*\]\s*/, "")}\n${hint}`, 0, 0));
		return box;
	});

	pi.registerMessageRenderer<RelayDetails>(MSG_RELAY, (message, { outputPad }, theme) => {
		const d = message.details;
		const raw = typeof message.content === "string" ? message.content : "";
		const head = d?.delivered
			? theme.fg("success", `✓ 已送达 @${d.n}（${d.tabLabel}）`)
			: theme.fg("error", `✗ 送达失败 @${d?.n ?? "?"}（${d?.tabLabel ?? "?"}）：${d?.error ?? "未知错误"}`);
		const body = d
			? cardBody(
				raw,
				`${d.delivered ? "已送达" : "送达失败"} @${d.n}（${d.tabLabel}）${d.delivered ? "" : `：${d.error ?? "未知错误"}`}`,
			)
			: raw;
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}\n${body}`, 0, 0));
		return box;
	});

	pi.registerMessageRenderer<TombstoneDetails>(MSG_TOMBSTONE, (message, { outputPad }, theme) => {
		const d = message.details;
		const head = theme.fg(
			"muted",
			`⚰ tab 自退 ${d?.tabLabel ?? "?"} (${d?.tabProject ?? "?"}) · 空闲 ${d?.idleMinutes ?? "?"}min 无追问 @ ${d?.exitedAt ?? "?"}`,
		);
		const note =
			d && d.droppedQuestions > 0
				? theme.fg("dim", `↳ 带走 ${d.droppedQuestions} 条未答问题`)
				: theme.fg("dim", "↳ 窗口已关；要继续就在原项目重开一个会话");
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}\n${note}`, 0, 0));
		return box;
	});

	/**
	 * 收信（origin 侧）：把 tab 的问题呈现为卡片 + 状态栏挂起提示。
	 * triggerTurn:false 是硬要求——管家正在跑回合时，sendMessage 默认会把卡片
	 * steer 进那个回合（白送 token 还干扰推理）；显式 false 后 pi 会把它
	 * 攒到回合末尾再落盘，既不扰民也不丢。
	 */
	const receiveQuestion = (mail: Mail) => {
		const payload = mail.question;
		if (!payload) return;
		const q = board.add({
			mailId: mail.id,
			tabSessionId: payload.tabSessionId,
			tabLabel: mail.from.label,
			tabProject: mail.from.project,
			text: payload.text,
			at: mail.at,
		});
		const details: QuestionDetails = {
			n: q.n,
			mailId: q.mailId,
			tabSessionId: q.tabSessionId,
			tabLabel: q.tabLabel,
			tabProject: q.tabProject,
			text: q.text,
			at: q.at,
		};
		piSend(() =>
			pi.sendMessage(
				{ customType: MSG_QUESTION, content: questionCardText(q), display: true, details },
				{ triggerTurn: false },
			),
		);
		refreshQuestionStatus();
		notifyQuiet(
			lastCtx,
			`tab ${q.tabLabel} 有问题待答（@${q.n}）：${q.text.replace(/\s+/g, " ").slice(0, 100)}`,
			"warning",
		);
	};

	/** 回程：经 ctl steer 把答案送进提问的 tab（保持 [steer from dispatcher] 语义）。 */	const deliverAnswer = async (
		q: PendingQuestion,
		answer: string,
	): Promise<{ ok: boolean; error?: string }> => {
		const message = answerForTab(q, answer, projectName(process.cwd()));
		try {
			const resp = await callCtl(ctlSocketPath(q.tabSessionId), { type: "steer", message }, 4000);
			if (!resp.success) return { ok: false, error: resp.error?.message ?? "unknown" };
			return { ok: true };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	};

	/**
	 * 补录十三②：settle 投递收信。BOARD-EVENTS-UNIFY §8（§15 定稿收敛）：
	 * kind 结论/中间叙述/提问 只落事件+看板计数（提问零信封——⚑进计数 +
	 * watchdog 提问超时兜底；@N 路由登记与状态行保留）；仅系统通知保留一行
	 * 唤起（不带正文，正文看 /tab-board 或 tab_history）。懒注入退役。
	 * 补录十七：信封结构化（窗口/相位/commit/ctx/序号，缺字段诚实留 —）+
	 * 投递即入 §6 处置台账（待处置）；kind 系统通知的 tombstone 子类照常
	 * 触发机械侧效果（释放相位/撤问题/MSG_TOMBSTONE 卡）。
	 */
	/** 直接对话过的 tab：懒注入已退役，标记保留为空（P3 删除）。 */
	const directTalkTabs = new Set<string>();
	let deliverySeq = 0;
	/** 补录十七：信封序号（本会话第 N 封投递，与路由编号 @n 分开计数）。 */
	let envelopeSeq = 0;

	const receiveDelivery = (mail: Mail) => {
		const p = mail.delivery;
		if (!p) return;
		// P2 判据精修：tab 交回是**入向事件**——唤醒只认它（origin 自己的 ack/销读不唤醒）。
		// 通用防线：本会话自己产生的 deliver（tabSessionId = 本进程）不算入向（§5.0 P0）。
		if (p.tabSessionId !== ownSessionIdForGate()) noteInboundEvent();
		// §8-4：系统通知先做机械侧效果（tombstone 子类），再走统一渲染/懒注入。
		if (p.kind === "系统通知" && p.system?.type === "tombstone") {
			receiveTombstoneFacts(mail, p.system, p.text);
		}
		// kind 提问：入问答看板拿 @n（与旧 question 邮件同一路由编号空间）。
		// 系统通知不是提问：不进看板、不参与「待答」统计（§8-4 拍板）。
		let q: PendingQuestion | undefined;
		if (p.kind === "提问") {
			q = board.add({
				mailId: mail.id,
				tabSessionId: p.tabSessionId,
				tabLabel: mail.from.label,
				tabProject: mail.from.project,
				text: p.text,
				at: mail.at,
			});
		}
		// 补录十七：结构化信封字段（registry/快照机械取；缺 = 诚实留 —）。
		const regTab = registry.load().find(
			(t) => t.sessionFile && sessionIdFromSessionFile(t.sessionFile) === p.tabSessionId,
		) ?? registry.load().find((t) => t.label === mail.from.label);
		const snap = currentSnapshots().find((s) => s.label === mail.from.label);
		const d: DeliveryDetails = {
			n: q?.n ?? ++deliverySeq,
			mailId: mail.id,
			kind: p.kind,
			unclassified: p.unclassified ?? false,
			text: p.text,
			tabSessionId: p.tabSessionId,
			tabLabel: mail.from.label,
			tabProject: mail.from.project,
			at: mail.at,
			...(p.turn != null ? { turn: p.turn } : {}),
			...(p.system ? { system: p.system } : {}),
			...(regTab?.windowId ? { windowId: regTab.windowId } : {}),
			...(snap?.phase ? { phase: snap.phase } : {}),
			...(snap?.ctxPercent != null ? { ctxPercent: snap.ctxPercent } : {}),
			...(snap?.model ? { model: snap.model } : {}),
			...(mail.evidence?.head ? { commit: mail.evidence.head } : {}),
			seq: ++envelopeSeq,
			totalLines: p.text.split("\n").length,
		};
		// §6 处置台账（P3a 退役）：投递即入账不再写旧格式账本文件——deliver 事件
		// 即账目（事件 fold 为权威态；旧账本文件只读回放补 P1 前历史）。
		// kind 提问超 24h 未答的自动需追问由 applyAutoFollowUp 在读侧
		// （collectRecords）机械套用，仅内存视图生效。
		try {
			// 事件日志（P1 起单一事实来源）：上行投递（question 已并入 deliver，
			// kind 区分；系统通知 subtype 入 system 事件）。正文外置 blob。
			emitEvent(
				{
					type: p.system ? "system" : "deliver",
					tab: mail.from.label,
					...(p.tabSessionId ? { sessionId: p.tabSessionId } : {}),
					...(p.system ? { subtype: p.system.type } : {}),
					by: "tab",
					deliveryId: mail.id,
					kind: p.kind,
					// 机械摘要（2026-11-11 未读层/待处置条目）：正文首非空行截断 ~40 字，零 LLM
					...(mechanicalSummary(p.text) ? { summary: mechanicalSummary(p.text) } : {}),
					...(mail.evidence?.head ? { commit: mail.evidence.head } : {}),
					settledAt: mail.at,
				},
				{ text: p.text },
			);
		} catch {
			/* 账本写不进不致命：卡片照常渲染 */
		}
		// 单 1 必修 6：发方声明了唤醒意图（结构化字段，不看正文子串），而 v2 投递
		// 一律不唤回合——落 wake-suppressed 事件，「到了但没醒」可归因（kind）。
		if (wantsWake(mail)) {
			emitEvent({
				type: "wake-suppressed",
				tab: mail.from.label,
				project: mail.from.project,
				...(p.tabSessionId ? { sessionId: p.tabSessionId } : {}),
				deliveryId: mail.id,
				reason: "kind",
				kind: p.kind,
				...(p.system ? { subtype: p.system.type } : {}),
				by: "origin",
			});
		}
		// 看板推送口径 v2（2026-11-11 拍板）：**推送的内容物是看板，不是 tab 的回复
		// 正文。** kind:结论/中间叙述/提问的正文不得注入 origin 对话、不得作为唤醒
		// 触发器——kind 只影响看板字段（待处置 N / 未读 M / ⚑ / 异常标记）+ 机械摘要；
		// 正文由 origin 按需 tab_history 拉取。唤醒由看板管线负责（空闲+看板变化），
		// 投递本身不唤醒。watchdog 催办（S5）同样以看板+证据行为内容物。
		const mode = deliveryRenderMode(d.kind, Boolean(p.system));
		if (mode === "silent") {
			// 拉模式（§15 定稿）：中间叙述/提问只落事件+看板计数（提问走 ⚑ 进计数
			// + @N 路由登记）；E1 结论仅在本 wake 预算超限时走此懒注入降级路径。
			if (q) refreshQuestionStatus();
			return;
		}
		// oneline：一行唤起（不带正文）——details.text 置空，渲染器只出抬头行。
		const dCard: DeliveryDetails = { ...d, text: "" };
		// 注：不清 directTalkTabs——用户↔tab 直接对话后，tab 的后续投递仍属
		// 这场对话（懒注入已退役，标记仅保留语义）。
		piSend(() =>
			pi.sendMessage(
				{ customType: MSG_DELIVERY, content: deliveryCardText(dCard), display: true, details: dCard },
				{ triggerTurn: false },
			),
		);
		refreshQuestionStatus();
		notifyQuiet(
			lastCtx,
			`tab ${d.tabLabel} 投递唤起（kind:${d.kind}${d.unclassified ? " · 未分类" : ""}）——正文 /tab-board 或 tab_history`,
			"info",
		);
	};

	/**
	 * 懒注入已退役（BOARD-EVENTS-UNIFY §8 P2 拍板：拉模式，普通回执不再
	 * 进 origin 对话）。保留空函数兼容旧调用点。
	 */
	const injectPendingDeliveries = (): void => {
		/* retired: deliveryQueue 已删，投递只落事件+计数 */
	};

	/**
	 * 真人输入路由（仅 interactive 来路；扩展自己注入的消息绝不拦截，否则自投
	 * 自收死循环）。返回 undefined = 放行给管家 LLM 正常处理。
	 */
	const routeInteractiveInput = async (
		text: string,
		ctx: ExtensionContext,
	): Promise<InputEventResult | undefined> => {
		const r = routeInput(text, board);
		switch (r.kind) {
			case "passthrough":
				// 补录十三②：默认回 origin——懒注入先随行（未消化的投递原文/对账摘要）。
				injectPendingDeliveries();
				return undefined;
			case "notice":
				notifyQuiet(ctx, r.message, "warning");
				return { action: "handled" };
			case "select":
				board.setDefault(r.target.n);
				refreshQuestionStatus();
				notifyQuiet(ctx, `默认目标 → @${r.target.n}（${r.target.tabLabel}）；@N <答复> 直回`, "info");
				return { action: "handled" };
			case "mine":
				// 剥前缀后正常起回合（与直接输入同义）；懒注入同样先随行
				injectPendingDeliveries();
				return { action: "transform", text: r.text };
			case "answer": {
				const res = await deliverAnswer(r.target, r.text);
				const details: RelayDetails = {
					n: r.target.n,
					tabSessionId: r.target.tabSessionId,
					tabLabel: r.target.tabLabel,
					answer: r.text,
					at: new Date().toISOString(),
					delivered: res.ok,
					...(res.error ? { error: res.error } : {}),
				};
				piSend(() =>
					pi.sendMessage(
						{ customType: MSG_RELAY, content: receiptText(details), display: true, details },
						{ triggerTurn: false },
					),
				);
				if (res.ok) {
					board.remove(r.target.n);
					// 补录十三②：直接对话开始——该 tab 下次懒注入改用对账摘要。
					directTalkTabs.add(r.target.tabSessionId);
					refreshQuestionStatus();
				} else {
					// 送达失败不吞答案：问题仍挂起，用户可直接重发同一句
					notifyQuiet(ctx, 
						`@${r.target.n} 送达失败：${res.error}（问题仍挂起，可重发这句）`,
						"error",
					);
				}
				return { action: "handled" };
			}
		}
	};

	/* -------------------------------------------------------------- */
	/* Status snapshot: every session self-publishes (P2)               */
	/* -------------------------------------------------------------- */

	let snapState: SnapshotState | null = null;
	let snapTimer: ReturnType<typeof setTimeout> | undefined;
	/** 补录四②：tab 侧错误风暴监视器（session_start 装配；达阈值即投 mailbox）。 */
	let errorWatcher: ErrorWatcher | null = null;

	const flushSnapshot = () => {
		if (snapTimer) {
			clearTimeout(snapTimer);
			snapTimer = undefined;
		}
		if (snapState?.isDirty() && mySessionId) {
			writeSnapshotFile(resolveStateRoot(), snapState.render());
		}
	};
	const scheduleSnapshot = () => {
		if (!snapTimer) snapTimer = setTimeout(flushSnapshot, 750);
	};

	const snap = () => {
		if (!snapState && mySessionId) {
			const marker = parseTabMarker(process.env[TAB_ENV_VAR]);
			snapState = new SnapshotState({
				sessionId: mySessionId,
				label: marker?.label ?? basename(process.cwd()),
				project: process.cwd(),
				dispatched: Boolean(marker),
				...(policyEnforcer ? { policy: policyEnforcer.summary } : {}),
				now: () => new Date().toISOString(),
			});
			// P3（▲已决④）：turnCount = 文件历史基座 + 本进程增量 = 全会话累计轮次
			if (mySessionFile) snapState.setBaseTurns(countActiveTurnsFile(mySessionFile));
			// 第 3 单：origin 派遣时的预期沉默期声明（env PI_PPS_EXPECTED_SILENCE_MIN）
			const silenceMin = Number(process.env[EXPECTED_SILENCE_ENV_VAR]);
			if (Number.isFinite(silenceMin) && silenceMin > 0) {
				snapState.declareExpectedSilence(silenceMin, new Date().toISOString());
			}
		}
		return snapState;
	};

	/** 补录二：模型名自报（session_start 时从 ctx.model 取 id，快照呈现「哪单在哪个模型手」）。 */
	const publishModel = (ctx: { model?: { id?: unknown } | string | undefined }): void => {
		const m = ctx.model;
		const id = typeof m === "string" ? m : m && typeof m.id === "string" ? m.id : undefined;
		if (id) snapState?.setModel(id);
	};

	/* -------------------------------------------------------------- */
	/* Tab-side startup: enter breadcrumb from the env marker          */
	/* -------------------------------------------------------------- */

	let ctlServer: { stop(): void } | null = null;
	let policyEnforcer: PolicyEnforcer | null = null;
	/** origin 回合预算（§7 Backlog）：反向约束 origin 自身的长动作回合，场地开关启用才存在 */
	let originBudget: OriginBudget | null = null;
	/** P9 watchdog（扩展常驻，origin 侧）：与邮箱轮询同级的 setInterval。 */
	let watchdogHandle: WatchdogHandle | null = null;

	/** P6: policy 与面包屑同存 session（custom entry），/resume 后仍生效 */
	const POLICY_ENTRY = "PI_TAB_POLICY";
	const findPolicyIn = (entries: EntryLike[]): ToolPolicy | null => {
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i];
			if (e.type === "custom" && e.customType === POLICY_ENTRY) return (e.data as ToolPolicy) ?? null;
		}
		return null;
	};
	const installPolicy = (policy: ToolPolicy, ctx2: { appendEntry(t: string, d?: unknown): void; sessionManager: { getEntries(): unknown[] } }) => {
		if (validatePolicy(policy)) return; // 非法策略如实弃用（派遣侧已验，双保险）
		const existing = findPolicyIn(ctx2.sessionManager.getEntries() as EntryLike[]);
		if (JSON.stringify(existing) !== JSON.stringify(policy)) {
			ctx2.appendEntry(POLICY_ENTRY, policy);
		}
		policyEnforcer = new PolicyEnforcer(policy);
	};

	pi.on("session_start", async (event, ctx) => {
		mySessionId = ctx.sessionManager.getSessionId();
		mySessionFile = ctx.sessionManager.getSessionFile() ?? "";
		lastCtx = ctx;
		// 问答通道：挂起问题从会话里的卡片重建（问题不过期、不丢失；/resume、
		// /resume 到别的会话、fork 都重建，看板始与当前会话一致）。
		board.clear();
		// ⚑盲区单：重建时滤掉已解决的提问——ack 已处置（mailId=投递 id，非待处置）
		// 与管家下行转达（该 tab 在提问之后收过 downlink）都不写会话卡片，
		// 不过滤则重启后 ⚑ 复活（2026-11-12 实测盲区）。
		const resolvedMailIds = new Set<string>();
		try {
			const led = loadMergedDeliveryLedger(mySessionId ?? "unknown");
			for (const d of Object.values(led.deliveries)) {
				if (d.kind === "提问" && d.disposition !== "待处置") resolvedMailIds.add(d.id);
			}
		} catch {
			/* 账本不可用：退化为只按会话内回执重建（保守不误删） */
		}
		const downlinks: { sessionId: string; at: string }[] = [];
		try {
			for (const e of readEvents(resolveEventsRoot())) {
				if (e.type === "downlink" && typeof e.sessionId === "string" && typeof e.at === "string") {
					downlinks.push({ sessionId: e.sessionId, at: e.at });
				}
			}
		} catch {
			/* 事件不可用：同上 */
		}
		for (const q of rebuildPending(ctx.sessionManager.getEntries() as unknown[], {
			...(resolvedMailIds.size ? { mailIds: resolvedMailIds } : {}),
			...(downlinks.length ? { downlinks } : {}),
		})) board.seed(q);
		refreshQuestionStatus();
		// P4: ctl socket——本会话的控制面（startup/resume/new 皆重开，路径随 sessionId）
		ctlServer?.stop();
		if (mySessionId) {
			myTmuxWindowId = await tmux.currentWindowId();
			ctlServer = new CtlServer(ctlSocketPath(mySessionId), {
				getState: () => ({
					v: CTL_PROTOCOL_VERSION,
					isIdle: ctx.isIdle(),
					// P10 /attach 认窗判据：本会话自报所在窗口（旧版无此字段）
					...(myTmuxWindowId ? { windowId: myTmuxWindowId } : {}),
					...(snap()?.render() ?? { sessionId: mySessionId }),
				}),
				steer: (message) => {
					piSend(() => void pi.sendUserMessage(message, { deliverAs: "steer" }));
				},
				abort: () => ctx.abort(),
				// 补录五 tab_remodel：ctl 直通换当前会话模型（pi 扩展 API 现成入口，
				// 不改新会话默认值）；目录解析失败 / provider 未配认证如实 reject。
				remodel: async (model) => {
					const found = resolveRegistryModel(ctx.modelRegistry.getAll(), model, ctx.model?.provider);
					if (!found.ok) throw new Error(found.error);
					const applied = await pi.setModel(found.model);
					if (!applied) throw new Error(`provider "${found.model.provider}" has no configured auth for ${found.model.id}`);
					if (found.thinkingLevel) pi.setThinkingLevel(found.thinkingLevel);
					snapState?.setModel(found.model.id); // 快照自报模型随之更新（看板可见）
					if (snapState) scheduleSnapshot();
					return { model: `${found.model.provider}/${found.model.id}`, ...(found.thinkingLevel ? { thinkingLevel: found.thinkingLevel } : {}) };
				},
				// 第 3 单：预期沉默期自报/续报（tab 侧 agent 或 origin 经 ctl 发）；写快照，watchdog turn-hung 据此抬阈
				declareSilence: (minutes) => {
					if (!snapState) return;
					snapState.declareExpectedSilence(minutes, new Date().toISOString());
					scheduleSnapshot();
				},
			});
			ctlServer.start();
		}
		// origin 回合预算：场地开关——项目级 .pi/origin-budget.json 为正本，env 整体覆盖。
		// 场地属性不绑会话：startup/resume/switch 都重读（/resume 后仍生效）。
		// 被派遣的 tab 不启用（tab 受 P6 toolPolicy 约束，预算管的是 origin 自己）。
		if (!parseTabMarker(process.env[TAB_ENV_VAR])) {
			let fileRaw: string | undefined;
			try {
				fileRaw = readFileSync(ORIGIN_BUDGET_CONFIG_FILE, "utf8");
			} catch {
				/* 无配置文件 = 场地未启用，正常 */
			}
			const budget = resolveOriginBudget({
				envRaw: process.env[ORIGIN_BUDGET_ENV_VAR],
				fileRaw,
			});
			for (const w of budget.warnings) debugLog("[pi-project-switcher]", w);
			originBudget = budget.config ? new OriginBudget(budget.config) : null;
		} else {
			originBudget = null;
		}
		// P9 watchdog（▲已决 2026-11-08：扩展常驻形态）：非派遣会话（origin 侧）
		// 常驻扫描台账+快照，异常信号经既有邮箱管道唤醒。被派遣 tab 不参与
		// （被观察对象；多 origin 共享磁盘冷却状态去重）。
		watchdogHandle?.stop();
		watchdogHandle = null;
		if (!parseTabMarker(process.env[TAB_ENV_VAR])) {
			watchdogHandle = startWatchdog({
				mailboxDir,
				log: debugLogger("[pi-project-switcher watchdog]"),
				// 单 4：磁盘代码比本进程新（pi 未重载）→ watchdog 自停 + 明确告知用户。
				// 旧版进程继续发告警是实测过的坑（重载后仍收到已退役 silent-idle 旧格式信）。
				onVersionDrift: (loaded, onDisk) => {
					const msg =
						`pi-project-switcher 提交版本已更新（本进程加载 ${loaded}，磁盘 ${onDisk}；按提交 SHA 判定，工作树 dirty 不算漂移）：` +
						`watchdog 已自停以免发出旧口径告警。重载 pi 以启用新代码。`;
					try {
						pi.sendMessage(
							{ customType: "tab-counts", content: msg, display: true, details: { version: onDisk, source: "version-drift" } },
							{ triggerTurn: false },
						);
					} catch {
						/* 通知失败不阻断（debug 里仍有记录） */
					}
				},
			});
			// 台账对账 GC（补录十七，触发②session_start）：tmux 存活集合对账，
			// running 行窗口消亡 →「已消亡(推断)」；顺带清过期快照缓存。fire-and-forget。
			reconcileLedgersFireAndForget(debugLogger("[pi-project-switcher reconcile]"));
			// §6 处置台账（P3a 退役）：origin 侧周期联动写盘退役——提问超时自动
			// 需追问在读侧（collectRecords）内存视图机械套用；标红提示由渲染端
			// 判 isStalePending（不自动处置）。
		}
		// 空闲计时自杀（§3.3.3 ④）：只在被派遣的 tab 里装表；场地属性不绑会话，
		// startup/resume 都重读。装表 ≠ 启动：return_project 才 arm。
		idleWatchdog?.stop();
		if (idleTimer) {
			clearInterval(idleTimer);
			idleTimer = undefined;
		}
		idleWatchdog = null;
		if (parseTabMarker(process.env[TAB_ENV_VAR])) {
			let idleFileRaw: string | undefined;
			try {
				idleFileRaw = readFileSync(join(process.cwd(), IDLE_CONFIG_FILE), "utf8");
			} catch {
				/* 无配置文件 = 用默认 5min（§10 §15 定稿），正常 */
			}
			const idleCfg = resolveIdleConfig({ envRaw: process.env[IDLE_ENV_VAR], fileRaw: idleFileRaw });
			for (const w of idleCfg.warnings) debugLog("[pi-project-switcher]", w);
			if (idleCfg.minutes > 0) {
				idleWatchdog = new IdleWatchdog({
					minutes: idleCfg.minutes,
					onExpire: () => selfExitTab(ctx, idleCfg.minutes),
				});
				idleTimer = setInterval(() => {
					if (!idleWatchdog?.isArmed) return;
					// check() 自己判忙闲：正在跑回合的 tab 不会被杀
					if (idleWatchdog.check(ctx.isIdle())) return;
					refreshIdleStatus();
				}, IDLE_TICK_MS);
				idleTimer.unref?.();
			}
		}
		if (event.reason !== "startup") return;

		// P6: toolPolicy——env 优先（新派遣），无 env 则从 session 恢复（/resume）
		const policyRaw = process.env[POLICY_ENV_VAR];
		if (policyRaw) {
			try {
				const parsed = JSON.parse(policyRaw) as ToolPolicy;
				if (!validatePolicy(parsed)) installPolicy(parsed, ctx);
				else debugLog("[pi-project-switcher]", "invalid toolPolicy in env, ignored");
			} catch {
				debugLog("[pi-project-switcher]", "unparseable toolPolicy in env, ignored");
			}
		} else {
			const fromSession = findPolicyIn(ctx.sessionManager.getEntries() as EntryLike[]);
			if (fromSession && !validatePolicy(fromSession)) policyEnforcer = new PolicyEnforcer(fromSession);
		}

		// §2.1 downlink claim: messages addressed to THIS session as a tab
		// (task book from tab_spawn, appended tasks from tab_message). Claimed
		// exactly once at session_start; the poll loop below covers arrivals
		// after startup. The mailbox location comes from the per-dispatch env,
		// the parent marker, or the process-level default.
		const dlEnv = parseDownlinkEnv(process.env[DOWNLINK_ENV_VAR]);
		const dlDir =
			dlEnv?.mailbox ??
			parseTabMarker(process.env[TAB_ENV_VAR])?.mailbox ??
			process.env[MAILBOX_DIR_ENV_VAR] ??
			MAILBOX_DIR;
		if (mySessionId) {
			for (const dl of listDownlinksFor(dlDir, mySessionId)) {
				const taken = takeDownlink(dlDir, dl.id);
				if (taken) {
					piSend(() => pi.sendUserMessage(formatDownlinkMessage(taken), { deliverAs: "followUp" }));
				}
			}
		}

		// Legacy kick claim (pre-§2.1 origin builds may still mail kick-<nonce>.json).
		const kickoffEnv = parseKickoffEnv(process.env[KICKOFF_ENV_VAR]);
		if (kickoffEnv) {
			const kickoffMessage = claimKickoffMail(kickoffEnv.mailbox, kickoffEnv.nonce);
			if (kickoffMessage) {
				piSend(() => pi.sendUserMessage(kickoffMessage, { deliverAs: "followUp" }));
			}
		}

		// P2: publish our first status snapshot (idle board) — every session
		// does this, dispatched or not.
		publishModel(ctx);
		flushSnapshot();
		snap();
		publishModel(ctx);
		flushSnapshot();

		const marker = parseTabMarker(process.env[TAB_ENV_VAR]);
		// 补录四②：被派遣 tab 装配错误风暴监视器（origin 地址取面包屑/env 标记）。
		errorWatcher = null;
		if (marker) {
			const originSessionId =
				findLastEnter(ctx.sessionManager.getEntries() as never[])?.from.sessionId ?? marker.origin.sessionId;
			errorWatcher = new ErrorWatcher({
				originSessionId,
				...(marker.mailbox ? { mailboxDir: marker.mailbox } : {}),
				tabLabel: marker.label,
				tabProject: projectName(process.cwd()),
				threshold: resolveErrorWatchThreshold(process.env[ERROR_WATCH_THRESHOLD_ENV_VAR]),
			});
		}
		if (!marker) return;
		writeTabEnterBreadcrumb(
			{ appendEntry: (t, d) => pi.appendEntry(t, d) },
			marker,
			() => ctx.sessionManager.getEntries() as never[],
		);
	});

	pi.on("input", async (event, ctx) => {
		lastCtx = ctx;
		// 问答通道：有挂起问题时，真人输入默认是“答案”而不是给管家的提示。
		// 扩展注入的消息（source=extension）绝不拦截——那是报告/kickoff/steer 的通道。
		if (event.source === "interactive") {
			const routed = await routeInteractiveInput(event.text, ctx);
			if (routed) return routed;
		}
		// 任何来路的消息（人打/注入）都算活动：自退计时重置
		idleWatchdog?.touch();
		refreshIdleStatus();
		// P6 回合归属制：interactive=人开车（不受限），extension/rpc=派遣指令（受限）
		policyEnforcer?.onTurnSource(event.source);
		// origin 回合预算：回合边界同 P6（input = 新回合起点），计数清零
		originBudget?.onInput();
	});
	pi.on("tool_call", (event) => {
		if (policyEnforcer) {
			const d = policyEnforcer.onToolCall(event.toolName, (event as { input?: unknown }).input);
			if (d?.block) return { block: true, reason: `${d.reason} [origin instruction turn]`, ...(d.terminate ? { terminate: true } : {}) };
		}
		if (originBudget) {
			const b = originBudget.onToolCall(event.toolName, {
				nested: Boolean((event as { parentToolCallId?: unknown }).parentToolCallId),
			});
			if (b?.kind === "block") return { block: true, reason: `${b.reason} [origin turn budget]` };
		}
	});
	pi.on("tool_result", (event) => {
		// origin 回合预算软提醒：追加到该次工具结果尾部（不拦截，只提醒）
		if (!originBudget) return;
		const note = originBudget.onToolResult(event.toolName);
		if (!note) return;
		return {
			content: [...event.content, { type: "text" as const, text: note }],
			// 保留 structuredContent（本地类型版本可能未声明该字段，故取而转之）
			...((event as { structuredContent?: unknown }).structuredContent !== undefined
				? { structuredContent: (event as { structuredContent?: unknown }).structuredContent }
				: {}),
		};
	});
	pi.on("turn_start", () => snap()?.onTurnStart());
	pi.on("agent_start", () => snap()?.onAgentStart());
	pi.on("agent_end", () => {
		snap()?.onAgentEnd();
		flushSnapshot(); // turn boundary: always flush
	});
	pi.on("agent_settled", () => {
		// 刚跑完一回合 = 刚干完活，自退计时重新起算（“验收后无追问才关”）。
		// 补录九（2026-11-08）：被派遣 tab 每回合收尾即重臂空闲表——旧语义只在
		// return_project 后 arm，“忘调 return”的单永不自退、tombstone 永不来，
		// origin 侧机械收割链路断头。现在不调 return 的单也会到点自退留痕，
		// 由 origin 侧收割最后一条正式回复。手动开窗无表不受影响。
		idleWatchdog?.touch();
		idleWatchdog?.arm();
		refreshIdleStatus();
		snap()?.onSettled();
		flushSnapshot();
		// 补录十三①/COMM-ARCH-V2 §2：邮箱 = 唯一通信总线——每回合收尾，扩展
		// 零 LLM 打包最后一条正式回复为信封（kind: 结论/提问/中间叙述，忘标兜底
		// 结论+未分类）投邮箱。投递是扩展的机械职责。
		// 方向语义（§2）：不判角色/身份——有父链接（面包屑或派遣 env 标记）即
		// 构成「上行」方向；无父链接时 deliverOnSettle 首行即诚实返回。
		void settleDelivery();
	});
	pi.on("tool_execution_start", (event) => {
		// P-watchdog：当前在跑命令入快照（watchdog ③“单命令超长”信号源）
		snap()?.onToolStart(event.toolName, summarizeToolArgs(event.toolName, event.args));
		scheduleSnapshot();
	});
	pi.on("tool_execution_end", (event) => {
		snap()?.onToolEnd(event.toolName, summarizeToolArgs(event.toolName, event.args), event.isError);
		scheduleSnapshot();
	});
	// tool call 块形态：{ type: "toolCall", name }（pi assistant content 数组）；
	// 容错：非数组/无 name 块忽略。畸形工具连发遥测（§15.4 #8）用。
	const assistantToolNames = (m: { content?: unknown }): string[] => {
		if (!Array.isArray(m.content)) return [];
		const names: string[] = [];
		for (const b of m.content) {
			const blk = b as { type?: unknown; name?: unknown };
			if (blk && (blk.type === "toolCall" || blk.type === "tool_use") && typeof blk.name === "string") names.push(blk.name);
		}
		return names;
	};
	pi.on("message_end", (event, ctx) => {
		const m = event.message as { role?: string; usage?: { input?: number; output?: number; cacheRead?: number; cost?: number }; stopReason?: string; errorMessage?: string };
		if (m?.role !== "assistant") return;
		// 补录四①②：模型调用错误自报快照（lastError/apiFailStreak）+ 源头即时带话
		// （ErrorWatcher 达阈值即投 mailbox，携带错误原文；每 episode 仅一封）。
		if (snapState) {
			// §15.4 #8 畸形工具连发遥测：先结算上一批宣布未执行的 tool call，再登记本批
			snapState.onAssistantToolCalls(assistantToolNames(m as { content?: unknown }));
			const errored = snapState.onModelResult(m.stopReason, m.errorMessage, new Date().toISOString());
			const st = snapState.render();
			if (errored && errorWatcher && st.lastError) {
				if (errorWatcher.observe(st.apiFailStreak, st.lastError.message, st.lastError.at)) {
					snapState.markErrorMailed(new Date().toISOString()); // 补录四③：watchdog 后备据此跳过
				}
				scheduleSnapshot();
			} else if (!errored) {
				errorWatcher?.reset();
				flushSnapshot(); // 风暴自愈：错误栏清零即刻落盘（回合边界语义）
			}
		}
		if (!m.usage) return;
		const pct = ctx.getContextUsage()?.percent ?? null;
		snap()?.onUsage(m.usage, pct);
		scheduleSnapshot();
	});

	pi.on("session_shutdown", () => {
		ctlServer?.stop();
		ctlServer = null;
		watchdogHandle?.stop();
		watchdogHandle = null;
		if (idleTimer) {
			clearInterval(idleTimer);
			idleTimer = undefined;
		}
		idleWatchdog?.stop();
		if (snapState) {
			snapState.onSettled();
			flushSnapshot();
		}
	});

	/** tab 自退留痕（origin 侧）：零 token 卡片 + 抹掉它带不走的挂起问题。 */
	const receiveTombstone = (mail: Mail) => {
		const t = mail.tombstone;
		if (!t) return;
		// 补录十七（§8-4）：旧式 tombstone 邮件解析保留一版兼容回放；新式
		// （delivery 信封 system.type=tombstone）经 receiveTombstoneFacts 同一管线。
		receiveTombstoneFacts(mail, t, `[tab 自退 ${mail.from.label}] 空闲 ${t.idleMinutes} 分钟无追问，于 ${t.exitedAt} 自行退出。`);
	};

	/**
	 * 自退事实的消费管线（补录十七：新旧信封共用）：释放相位 + 撤问题 +
	 * MSG_TOMBSTONE 卡 + 懒注入随车（系统通知计入账）。
	 */
	const receiveTombstoneFacts = (
		mail: Mail,
		t: { sessionId: string; exitedAt: string; idleMinutes: number },
		noticeText: string,
	) => {
		// 强同步（2026-11-08）：自退即释放持有 + 台账相位 exited
		// P3a：tombstone 不再写台账/registry——tab 侧已发 exit 事件（释放判定
		// 由投影 fold）；此处只保留卡面/撤问题等机器侧效果。
		const dropped = board.removeByTabSession(t.sessionId);
		const details: TombstoneDetails = {
			sessionId: t.sessionId,
			tabLabel: mail.from.label,
			tabProject: mail.from.project,
			exitedAt: t.exitedAt,
			idleMinutes: t.idleMinutes,
			droppedQuestions: dropped,
		};
		piSend(() =>
			pi.sendMessage(
				{ customType: MSG_TOMBSTONE, content: tombstoneCardText(details), display: true, details },
				{ triggerTurn: false },
			),
		);
		refreshQuestionStatus();
		notifyQuiet(
			lastCtx ?? {},
			`tab ${mail.from.label} 空闲 ${t.idleMinutes} 分钟已自退${dropped ? `（带走 ${dropped} 条未答问题）` : ""}`,
			"info",
		);
	};

	/* -------------------------------------------------------------- */
	/* 回执/自退强同步（护栏 20 相位 + watchdog 校准，2026-11-08）      */
	/* -------------------------------------------------------------- */

	/**
	 * 已交付（回执/自退）→ 释放一切“在跑/在写”相位（P3a 退役版）：
	 * 不再写 registry.releasedAt 与磁盘台账——护栏 20 / watchdog 的释放判定
	 * 由事件投影 releasedLabels 承担（读时叠加）。这里只补 legacy 报文缺失的
	 * 事件留痕：delivery 信封自带 deliver 事件、tab 自退自带 exit 事件，
	 * 仅旧式 report 邮件需要 reconcile 事件补账。
	 */
	const releaseTabPhase = (label: string, patch: { status?: string; outcome?: string; changes?: string; openItems?: string }) => {
		if (patch.status === "reported") {
			emitEvent({
				type: "reconcile",
				tab: label,
				inferredPhase: "reported",
				evidence: { outcome: patch.outcome, changes: patch.changes, openItems: patch.openItems },
				by: "origin:legacy-report",
			});
		}
		// exited（tombstone）：tab 侧 idle-exit 已发 exit 事件，不重发
	};

	/* -------------------------------------------------------------- */
	/* Origin-side: mailbox polling                                    */
	/* -------------------------------------------------------------- */

	startPolling({
		dir: mailboxDir,
		...(mailboxIntervalMs ? { intervalMs: mailboxIntervalMs } : {}),
		getSessionId: () => mySessionId || undefined,
		// 单 1 必修 4：孤儿投递（来信方不在注册表也非本会话）立即转死信 + void 事件，
		// 不再粘在邮箱里冒充"待处置"。只清 kind=delivery，不碰 downlink/报告。
		onTick(sessionId) {
			try {
				const known = new Set<string>([sessionId]);
				for (const t of openRegistry().load()) if (t.originSessionId) known.add(t.originSessionId);
				for (const t of openRegistry().load()) if (t.sessionId) known.add(t.sessionId);
				sweepOrphanDeliveries(mailboxDir, known, (mail) => {
					emitEvent(
						{
							type: "void",
							tab: mail.from.label,
							project: mail.from.project,
							...(mail.delivery?.tabSessionId ? { sessionId: mail.delivery.tabSessionId } : {}),
							deliveryId: mail.id,
							reason: "unknown-origin",
							kind: mail.delivery?.kind,
							by: "mailbox-sweep",
						},
						{ stateRoot: resolveStateRoot() },
					);
					debugLog("[pi-project-switcher mailbox]", `voided orphan delivery ${mail.id} (${mail.from.label})`);
				});
			} catch (err) {
				debugLog("[pi-project-switcher mailbox]", `orphan sweep failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
		onMail(mail) {
			// 问答通道（旧式 question 邮件）退役（2026-11-11 拍板）：ask_user 已退役
			// 无生产者；提问走 kind:提问 投递同管线（⚑进计数 + @N 路由保留）。
			if (mail.kind === "question") {
				notifyQuiet(lastCtx, `[mailbox] 旧式 question 邮件已退役（补录十三），丢弃 ${mail.id}（${mail.from.label}）`, "warning");
				return;
			}
			// 补录十三②：settle 投递直通用户——卡片渲染（零上下文占用）+ 懒注入队列。
			if (mail.kind === "delivery") {
				receiveDelivery(mail);
				return;
			}
			// tab 空闲自退留痕：生产者已退役（13d228a ⑤ 自退留痕=看板事件），
			// 旧邮件兜底丢弃；机械侧效果走 delivery 信封 tombstone 子类。
			if (mail.kind === "tombstone") {
				notifyQuiet(lastCtx, `[mailbox] 旧式 tombstone 邮件已退役（13d228a ⑤），丢弃 ${mail.id}（${mail.from.label}）`, "warning");
				return;
			}
			// P9 watchdog 告警：正文自带 [watchdog] 抬头与 event id，直接注入
			// （不走 [report from tab] 前缀，避免被台账误认为 tab 回执）。
			if (mail.kind === "watchdog") {
				piSend(() => pi.sendUserMessage(mail.report ?? "", { deliverAs: "followUp" }));
				return;
			}
			// 补录四②：tab 侧源头错误邮件（携带错误原文），同样直接注入不起前置加工。
			if (mail.kind === "tab-error" && mail.error) {
				piSend(() =>
					pi.sendUserMessage(formatErrorMailBody(mail.from.label, mail.from.project, mail.error!), { deliverAs: "followUp" }),
				);
				return;
			}
			// 旧式报告邮件（PRODUCT/return_project 邮箱叙事）退役（2026-11-11 拍板）：
			// 回执投递已机械化（kind:delivery settle 信封），报告邮件无生产者，丢弃。
			notifyQuiet(lastCtx, `[mailbox] 旧式报告邮件已退役（补录十三），丢弃 ${mail.id}（${mail.from.label}）`, "warning");
		},
		// §2.1/§8-9：本会话作为 tab 收到的下行消息（任务书/追加任务）
		// 立即注入为用户回合；上行投递仍在 onMail。
		onDownlink(dl) {
			piSend(() => pi.sendUserMessage(formatDownlinkMessage(dl), { deliverAs: "followUp" }));
		},
	});

	/* -------------------------------------------------------------- */
	/* Shared helpers                                                  */
	/* -------------------------------------------------------------- */

	type CommandCtx = Parameters<
		Parameters<typeof pi.registerCommand>[1]["handler"]
	>[1];

	// stale-ctx 防护（回归：会话替换/重载后旧运行时已失效，捕获的 pi/ctx 的
	// 任何访问都抛 "This extension ctx is stale..."）：
	// - piSend：pi 写路径（sendMessage/sendUserMessage/appendEntry）统一兜底，
	//   失效即静默放弃（新运行时自行接管）；
	// - notifyQuiet：命令/事件出口的 ui.notify 兜底，同语义。
	const piSend = (fn: () => void): void => {
		try {
			fn();
		} catch {
			/* ctx stale after session replacement/reload：静默放弃 */
		}
	};

	// 机械摘要（2026-11-11 未读层）：正文首非空行截断 ~40 字，零 LLM。
	const mechanicalSummary = (text: string): string => {
		const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
		return line.length > 40 ? `${line.slice(0, 40)}…` : line;
	};
	// 销读（未读层）：拉取工具实际返回了投递内容才发 read 事件——summary 只销
	// 最新一条、full/messages 全销；portfolio --detail 同 tab 级全销。零 LLM。
	const emitReadEvents = (label: string, view: "summary" | "full"): void => {
		try {
			const proj = readProjection();
			if (proj.degraded) return;
			const t = proj.tabs.get(label);
			if (!t) return;
			const sid = t.sessionId;
			const unread = [...t.unacked.values()].filter((u) => !(t.readDeliveryIds?.has(u.id)));
			// tab 级查看标记（审计必修 3 + 复审：无变化不写）：只有确实有「非投递类未读」
			// 需要销（异常未读/退场未读）或存在未读投递时才发；无 deliveryId 的 read 推进
			// lastReadAt，清异常/退场未读。已全部看过 → 零写入（不刷无意义事件）。
			// 无未读内容 → 零写入（复审附带：不刷无意义 read 事件）
			const presentedAtByLabel = new Map<string, string>();
			for (const fp of presentedAnomaly.keys()) {
				const labelOf = fp.slice(fp.lastIndexOf(":") + 1);
				const at = presentedAnomaly.get(fp);
				if (at) presentedAtByLabel.set(labelOf, at);
			}
			const projSlug = projectForTab(label);
			// 单 6：台账独有待处置（事件侧缺失的旧写侧产物）不在投影 unacked 里，但看板按
			// 「宁可多显」把它们算成未读。它们只能靠 **tab 级** read 销——判据 = 该记录
			// settledAt 晚于最近一次 tab 级查看。否则又是一条拉取也销不掉的幽灵未读。
			let ledgerOnlyUnreadAt: string | undefined;
			try {
				const led = loadMergedDeliveryLedger(mySessionId || "unknown", resolveStateRoot());
				applyEventOverlay(led, proj);
				for (const r of Object.values(led.deliveries)) {
					if (r.tab !== label || r.voided || r.disposition !== "待处置") continue;
					if (t.unacked.has(r.id)) continue; // 投影已覆盖：走逐 id 精确销读
					if (!ledgerOnlyUnreadAt || r.settledAt > ledgerOnlyUnreadAt) ledgerOnlyUnreadAt = r.settledAt;
				}
			} catch {
				/* 台账不可读：只走投影判据 */
			}
			const ledgerOnlyUnread = Boolean(
				ledgerOnlyUnreadAt && (!t.lastReadAt || ledgerOnlyUnreadAt > t.lastReadAt),
			);
			if (tabLevelReadNeeded(t, presentedAtByLabel) || ledgerOnlyUnread) {
				emitEvent({ type: "read", tab: label, ...(sid ? { sessionId: sid } : {}), ...(projSlug ? { project: projSlug } : {}), by: "origin" }, {});
			}
			if (unread.length === 0) return;
			const sorted = [...unread].sort((a, b) => (a.settledAt < b.settledAt ? -1 : 1));
			const ids = view === "summary" ? [sorted[sorted.length - 1]!.id] : sorted.map((u) => u.id);
			for (const id of ids) {
				emitEvent({ type: "read", tab: label, ...(sid ? { sessionId: sid } : {}), ...(projSlug ? { project: projSlug } : {}), deliveryId: id, by: "origin" }, {});
			}
		} catch {
			/* 销读失败不致命：未读保持，下次拉取再销 */
		}
	};

	const notifyQuiet = (ctx: unknown, text: string, level?: string): void => {
		try {
			(ctx as { ui?: { notify?: (t: string, l?: string) => void } }).ui?.notify?.(text, level);
		} catch {
			/* ctx stale：静默放弃 */
		}
	};

	function requireDirInfo(path: string): {
		existsAsDir: boolean;
		dirEntries: string[];
	} {
		try {
			const st = statSync(path);
			if (!st.isDirectory()) return { existsAsDir: false, dirEntries: [] };
			return { existsAsDir: true, dirEntries: readdirSync(path) };
		} catch {
			return { existsAsDir: false, dirEntries: [] };
		}
	}

	function tmuxUnavailableMessage(): string {
		return "pi must run inside tmux for tab features; start pi from a tmux session (e.g. `tmux new-session pi`)";
	}

	/** Validated dispatch common to the tool and the manual command. */
	async function runDispatch(
		plan: DispatchPlan,
		origin: { cwd: string; sessionId: string; file?: string },
		opts?: { manual?: boolean },
	): Promise<{ ok: boolean; message: string; windowId?: string }> {
		if (!insideTmux()) return { ok: false, message: tmuxUnavailableMessage() };
		const alive = await tmux.listWindows();
		const tabs = registry.reconcile(alive);
		// P3a：registry.releasedAt 退役——「已交付不再计持有」由事件投影判定，
		// 读时叠加进护栏 20 的 tab 集（旧记录里已有的 releasedAt 继续生效）。
		try {
			const proj = readProjection();
			if (!proj.degraded) {
				const released = releasedLabels(proj);
				for (const t of tabs) if (!t.releasedAt && released.has(t.label)) t.releasedAt = new Date().toISOString();
			}
		} catch {
			/* 投影不可用：退化为 registry 字段口径（保守） */
		}
		const res = await dispatchToTab(
			{
				tmux,
				registry,
				tabs,
				origin,
				maxTabs: MAX_TABS,
				...(opts?.manual ? { manual: true } : {}),
				// B1: the watcher runs in the extension's event loop; its only
				// turn-cost is a followUp when something needs attention.
				onKickoff: (info) => {
					void watchKickoff({
						...info,
						pending: () => downlinkPending(info.mailboxDir, info.nonce),
						discard: () => discardDownlink(info.mailboxDir, info.nonce),
						windowAlive: () => tmux.windowAlive(info.windowId),
						probeScreen: () => tmux.probeScreenState(info.windowId),
						paste: (text) => tmux.sendText(info.windowId, text),
						notify: (text) => piSend(() => pi.sendUserMessage(text, { deliverAs: "followUp" })),
					});
				},
			},
			plan,
		);
		if (res.ok) {
			// P3b 承诺清单：goal 持久化——clean 从任务书目标机械提取；adopt/carry
			// 从原会话继承（读事件日志该 sessionId 最新非空 goal）；提取/继承失败
			// 留空（展示层回退 tab 名，不猜）。goal 落盘后不可原地改写（fold 取首个非空）。
			const goal = plan.mode === "clean"
				? extractGoal(plan.briefing)
				: inheritGoal(res.sessionId ?? "");
			// 事件日志双写（P1）：spawn（adopt/carry 复用既有会话也记 spawn，mode 区分）
			emitEvent(
				{
					type: "spawn",
					tab: plan.name ?? plan.targetCwd.split("/").filter(Boolean).pop() ?? "tab",
					// 单 1 必修 2：显式项目（上行事件不得靠 cwd 推断）
					project: plan.targetCwd,
					...(res.sessionId ? { sessionId: res.sessionId } : {}),
					mode: plan.mode,
					...(goal ? { goal } : {}),
					...(plan.branch ? { branch: plan.branch } : {}),
					...(plan.model ? { model: plan.model } : {}),
					by: opts?.manual ? "user" : "agent",
				},
				{ text: plan.kickoff ?? plan.briefing },
			);
		}
		return res;
	}

	/* -------------------------------------------------------------- */
	/* Tools                                                           */
	/* -------------------------------------------------------------- */

	pi.registerTool({
		name: "list_sessions",
		label: "List project sessions",
		description: LIST_SESSIONS_DESCRIPTION,
		parameters: Type.Object({
			path: Type.String({ description: "Absolute project directory path." }),
		}),
		async execute(_id, params) {
			const sessions = await listSessions(params.path);
			return textResult(
				sessions.length === 0
					? `No persisted sessions under ${params.path}.`
					: JSON.stringify(sessions, null, 2),
			);
		},
	});

	pi.registerTool({
		name: "list_tabs",
		label: "List background tabs",
		description: LIST_TABS_DESCRIPTION,
		parameters: Type.Object({}),
		async execute() {
			if (!insideTmux()) {
				return textResult(`Error: ${tmuxUnavailableMessage()}`);
			}
			const alive = await makeTmux().listWindows();
			const tabs = openRegistry().reconcile(alive);
			const unmanaged = unmanagedPiWindows(alive, tabs.map((t) => t.windowId));
			if (tabs.length === 0 && unmanaged.length === 0) {
				return textResult("No live tabs.");
			}
			const lines = tabs.map((t) => ({
				windowId: t.windowId,
				label: t.label,
				project: t.project,
				sessionFile: t.sessionFile,
				manual: Boolean(t.manual),
				reportContract: Boolean(t.originSessionId),
				createdAt: t.createdAt,
			}));
			// Manual pi windows are visible for situational awareness (focus via /tabs),
			// but they are not dispatch targets: no record, no contract, no ownership.
			const unmanagedNote = unmanaged.length
				? `\n(+${unmanaged.length} unmanaged pi window(s): ${unmanaged.map((w) => `${w.windowId} ${w.name}`).join(", ")} — visible in /tabs, focus-only; the user can authorize control with /attach <windowId>)`
				: "";
			return textResult(
				(lines.length ? JSON.stringify(lines, null, 2) : "No managed tabs.") + unmanagedNote,
			);
		},
	});

	pi.registerTool({
		name: "tab_history",
		label: "Tab history replay",
		description:
			"Read a managed tab's session history from its append-only session file (pull-only, zero " +
			"cooperation needed). Works even when tmux/the tab's ctl socket is unreachable (pi-web " +
			"continuation, non-tmux origin) or the tab already exited: pass label or sessionId and the " +
			"session file is located read-only on disk; windowId works as before when tmux is up. " +
			"Identify the tab by ONE of windowId (tmux window id, from tab_board), sessionId " +
			"(from list_sessions), or label (exact or prefix; exited tabs resolved via the event log). " +
			"A turn = one user message plus everything until the next user message " +
			"(the injected kickoff/steer counts as a turn start). Views: 'summary' (last assistant reply — " +
			"also how you pull an exited tab's final report), " +
			"'messages' (user/assistant dialogue), 'full' (also tool calls and results), 'tree' (list all " +
			"/tree branches with turn counts and last-message snippets). Content search: pass 'q' with " +
			"messages/full to keep only turns mentioning it (e.g. q='Error' to locate a failure). " +
			"Range via fromTurn/toTurn (inclusive, 1-based, machine coordinates from the result footer — " +
			"the footer always reports totalRounds and the incremental cursor: next fromTurn + branchLeaf; " +
			"copy those, don't guess numbers). tail keeps the newest N turns of the selection (default 20). " +
			"Default branch = active path; branchLeaf selects another branch from the tree view.",
		parameters: Type.Object({
			windowId: Type.Optional(Type.String({ description: "tmux window id of the tab (from tab_board). Requires tmux; for tmux-less origins or exited tabs use label or sessionId." })),
			label: Type.Optional(Type.String({ description: "Tab label, exact or prefix (from tab_board). Resolves via registry, then the event log — works for exited/closed tabs. A prefix matching several tabs is an explicit error." })),
			sessionId: Type.Optional(Type.String({ description: "Session id of the tab (from list_sessions or tab_history footer). Locates the session file read-only." })),
			view: Type.Optional(
				Type.String({ description: '"summary" | "messages" | "full" | "tree". Default "summary".' }),
			),
			fromTurn: Type.Optional(Type.Number({ description: "First turn to include (inclusive, 1-based)." })),
			toTurn: Type.Optional(Type.Number({ description: "Last turn to include (inclusive)." })),
			tail: Type.Optional(Type.Number({ description: "Keep only the newest N turns of the selection (default 20)." })),
			branchLeaf: Type.Optional(
				Type.String({ description: "Entry id of a branch leaf (from tree view) to replay that branch." }),
			),
			q: Type.Optional(
				Type.String({
					description: "Content filter for messages/full: keep only turns mentioning this text (case-insensitive).",
				}),
			),
			from: Type.Optional(
				Type.String({
					description: 'Author filter for messages/full: "user" keeps only turns containing a direct user reply (messages prefixed "[reply from user …]"), paired with the tab reply that follows.',
				}),
			),
		}),
		async execute(_id, params) {
			const readAndRender = (sessionFile: string, display: string) => {
				const view: HistoryView =
					params.view === "messages" || params.view === "full" || params.view === "tree"
						? params.view
						: "summary";
				if (params.q && view !== "messages" && view !== "full") {
					return textResult('Error: "q" content filter only applies to view "messages" or "full".');
				}
				if (params.from && params.from !== "user") {
					return textResult('Error: "from" only accepts "user" (direct user\u2194tab replies).');
				}
				if (params.from && view !== "messages" && view !== "full") {
					return textResult('Error: "from" filter only applies to view "messages" or "full".');
				}
				try {
					const reading = readSessionReading(sessionFile, params.branchLeaf);
					const tail = params.tail ?? (view === "summary" || view === "tree" ? undefined : 20);
					const out = renderHistory(reading, {
						view,
						...(params.fromTurn != null ? { fromTurn: params.fromTurn } : {}),
						...(params.toTurn != null ? { toTurn: params.toTurn } : {}),
						...(tail != null ? { tail } : {}),
						...(params.q ? { q: params.q } : {}),
						...(params.from === "user" ? { from: "user" as const } : {}),
					});
					// 未读层销读：summary 拉取只销最新一条，full/messages 全销（机械，零 LLM）
					emitReadEvents(display, view === "summary" ? "summary" : "full");
					return textResult(out.text);
				} catch (err) {
					return textResult(
						`Error reading session file for tab ${display}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			};
			if (params.windowId && insideTmux()) {
				// 补录二十二④不回归：原 tmux 路径（权威名单 + registry 对账）原样保留。
				const registry = openRegistry();
				const alive = await makeTmux().listWindows();
				const tabs = registry.reconcile(alive);
				const tab = tabs.find((t) => t.windowId === params.windowId);
				if (!tab) {
					return textResult(
						`Error: window ${params.windowId} is not a managed tab (unknown or gone). ` +
							"tab_history reads managed tabs' session files; unmanaged windows have no session record here.",
						);
				}
				if (!tab.sessionFile) {
					return textResult(`Error: tab ${tab.label ?? tab.windowId} has no session file recorded.`);
				}
				return readAndRender(tab.sessionFile, tab.label ?? tab.windowId);
			}
			// 补录二十二①③：文件回退路径——tmux 不可达，或按 label/sessionId 定位
			// （含已自退/已回执 tab：registry 已被 reconcile 清掉时走事件日志）。只读，不写目标会话。
			const resolved = resolveHistoryTarget(
				{ windowId: params.windowId, label: params.label, sessionId: params.sessionId },
				{ registryTabs: openRegistry().load() },
			);
			if ("error" in resolved) {
				const tmuxNote = insideTmux() ? "" : " (tmux unavailable — resolved read-only from disk instead)";
				return textResult(`Error: ${resolved.error}${tmuxNote}`);
			}
			return readAndRender(
				resolved.sessionFile,
				resolved.label ?? resolved.sessionId ?? params.windowId ?? resolved.sessionFile,
			);
		},
	});

	/** 管理闸门（工具层）：受管 tab + 会话可寻（sessionFile 派生，或 P10
	 *  attached 记录直接记 sessionId）才放行 steer/abort —— “看免费，管凭身份” */
	const resolveManagedSocket = (
		tabs: { windowId: string; label?: string; sessionFile?: string; sessionId?: string }[],
		windowId: string,
	) => {
		const tab = tabs.find((t) => t.windowId === windowId);
		if (!tab)
			return {
				error:
					`Error: window ${windowId} is not a managed tab (unknown or gone). Steering/aborting a manually-opened window requires the user's explicit authorization first — ask them to run /attach ${windowId} in the origin window.` as const,
			};
		const sessionId = tab.sessionFile ? sessionIdFromSessionFile(tab.sessionFile) : tab.sessionId;
		if (!sessionId)
			return { error: `Error: tab ${tab.label ?? windowId} has no session file recorded.` } as const;
		return { sessionId, label: tab.label ?? windowId } as const;
	};

	const unreachableHint = (label: string, what: string) =>
		`Error: ${label}'s control plane is unreachable (no ctl socket / not answering). It may be a dead process or not a pi-project-switcher tab. Report this honestly; ${what} requires the tab to be alive.`;

	pi.registerTool({
		name: "tab_steer",
		label: "Steer tab mid-run",
		description: TAB_STEER_DESCRIPTION,
		parameters: Type.Object({
			windowId: Type.String({ description: "tmux window id of the managed tab (from tab_board)." }),
			message: Type.String({ description: "The steering message; delivered into the tab's current turn." }),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const registry = openRegistry();
			const tabs = registry.reconcile(await makeTmux().listWindows());
			const resolved = resolveManagedSocket(tabs, params.windowId);
			if ("error" in resolved) return textResult(resolved.error);
			const prefixed = `[steer from dispatcher ${basename(process.cwd())}] ${params.message}`;
			try {
				const resp = await callCtl(ctlSocketPath(resolved.sessionId), { type: "steer", message: prefixed });
			if (!resp.success) return textResult(`Error: steer rejected by ${resolved.label}: ${resp.error?.message ?? "unknown"}`);
			// 催办解除证据（复审尾巴）：干预也是「人已经动过了」——落 intervene 事件，
			// 投影 lastInterventionAt 由此推进（此前全仓无生产者，解除催办形同虚设）。
			emitEvent({ type: "intervene", tab: resolved.label, ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}), ...(projectForTab(resolved.label) ? { project: projectForTab(resolved.label) } : {}), action: "steer", by: "origin" }, {});
			// §8-9：origin→tab 消息也渲染给用户（原文只进 details，上下文留信封头）。
			const echo: DownlinkDetails = {
				tabLabel: resolved.label,
				...(tabs.find((t) => t.windowId === params.windowId)?.project
					? { tabProject: tabs.find((t) => t.windowId === params.windowId)!.project }
					: {}),
				windowId: params.windowId,
				text: params.message,
				at: new Date().toISOString(),
			};
			piSend(() =>
				pi.sendMessage(
					{ customType: MSG_DOWNLINK, content: downlinkCardText(echo), display: true, details: echo },
					{ triggerTurn: false },
				),
			);
			return textResult(`Steered ${resolved.label}: message delivered into its current turn (it will see the [steer from dispatcher] marker).`);
		} catch (err) {
			return textResult(unreachableHint(resolved.label, "steering") + ` (${err instanceof Error ? err.message : String(err)})`);
		}
		},
	});

	// §2.1 独立投递面：给已存在的 tab 追加下行消息（不重派，不打断当前回合）。
	pi.registerTool({
		name: "tab_message",
		label: "Send downlink message to tab",
		description: TAB_MESSAGE_DESCRIPTION,
		parameters: Type.Object({
			windowId: Type.String({ description: "tmux window id of the managed tab (from tab_board)." }),
			message: Type.String({ description: "Downlink message body (task instruction / follow-up)." }),
			task: Type.Optional(
				Type.Boolean({
					description:
						"true = inject verbatim as a task book (same shape tab_spawn uses); false/default = appended task, prefixed with [downlink from dispatcher <project>].",
				}),
			),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const registry = openRegistry();
			const tabs = registry.reconcile(await makeTmux().listWindows());
			const resolved = resolveManagedSocket(tabs, params.windowId);
			if ("error" in resolved) return textResult(resolved.error);
			try {
				const dl = writeDownlink(mailboxDir, {
					targetSessionId: resolved.sessionId,
					sender: {
						label: projectName(process.cwd()),
						project: process.cwd(),
						...(mySessionId ? { sessionId: mySessionId } : {}),
					},
					text: params.message,
					...(params.task ? { task: true } : {}),
					at: new Date().toISOString(),
				});
				// ⚑盲区单：下行即接管——该 tab 的挂起提问随下行清除（状态行走 refreshQuestionStatus）。
				// 理由见 §P17：管家下行是「问题有人管了」的最强机械信号；过时 ⚑ 招揽重复答案的代价
				// 大于罕见误清（误清后用户答案落到管家，再转达即可）。
				const pendQs = board.list().filter((qb) => qb.tabSessionId === resolved.sessionId);
				for (const qb of pendQs) board.remove(qb.n);
				if (pendQs.length) refreshQuestionStatus();
				// §8-9：同一条消息也回显给用户。
				const echo: DownlinkDetails = {
					tabLabel: resolved.label,
					...(tabs.find((t) => t.windowId === params.windowId)?.project
						? { tabProject: tabs.find((t) => t.windowId === params.windowId)!.project }
						: {}),
					windowId: params.windowId,
					text: params.message,
					...(params.task ? { task: true } : {}),
					at: new Date().toISOString(),
				};
				piSend(() =>
					pi.sendMessage(
						{ customType: MSG_DOWNLINK, content: downlinkCardText(echo), display: true, details: echo },
						{ triggerTurn: false },
					),
				);
				return textResult(
					`Queued downlink ${dl.id} to ${resolved.label} (${params.windowId}) in ${mailboxDir}; ` +
						"the tab's extension claims it at session_start or within ~3s via polling and injects it as a user message " +
						(params.task ? "verbatim (task book)." : "with a [downlink from dispatcher] prefix.") +
						" The message was also rendered to you as a card (§8-9). No re-dispatch happened; the tab keeps its session.",
				);
			} catch (err) {
				return textResult(
					`Error: could not queue downlink to ${resolved.label}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		},
	});

	pi.registerTool({
		name: "tab_abort",
		label: "Abort tab's current run",
		description: TAB_ABORT_DESCRIPTION,
		parameters: Type.Object({
			windowId: Type.String({ description: "tmux window id of the managed tab (from tab_board)." }),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const registry = openRegistry();
			const tabs = registry.reconcile(await makeTmux().listWindows());
			const resolved = resolveManagedSocket(tabs, params.windowId);
			if ("error" in resolved) return textResult(resolved.error);
			try {
				const resp = await callCtl(ctlSocketPath(resolved.sessionId), { type: "abort" });
				if (!resp.success) return textResult(`Error: abort rejected by ${resolved.label}: ${resp.error?.message ?? "unknown"}`);
			emitEvent({ type: "intervene", tab: resolved.label, ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}), ...(projectForTab(resolved.label) ? { project: projectForTab(resolved.label) } : {}), action: "abort", by: "origin" }, {});
			return textResult(`Aborted ${resolved.label}'s current run. Process and window are alive; the user can still switch to it (/tabs) and continue.`);
			} catch (err) {
				return textResult(unreachableHint(resolved.label, "aborting") + ` (${err instanceof Error ? err.message : String(err)})`);
			}
		},
	});

	pi.registerTool({
		name: "tab_remodel",
		label: "Switch tab's model at runtime",
		description: TAB_REMODEL_DESCRIPTION,
		parameters: Type.Object({
			windowId: Type.String({ description: "tmux window id of the managed tab (from tab_board)." }),
			model: Type.String({ description: "Target model: \"id\", \"provider/id\", or \"name:thinking-level\" (resolved by the tab against its own catalog)." }),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const registry = openRegistry();
			const tabs = registry.reconcile(await makeTmux().listWindows());
			const resolved = resolveManagedSocket(tabs, params.windowId);
			if ("error" in resolved) return textResult(String(resolved.error));
			try {
				const resp = await callCtl(ctlSocketPath(resolved.sessionId), { type: "remodel", model: params.model });
				if (!resp.success) return textResult(`Error: remodel rejected by ${resolved.label}: ${resp.error?.message ?? "unknown"}`);
				const applied = resp.data?.model ? String(resp.data.model) : "?";
				const level = resp.data?.thinkingLevel ? ` (thinking:${String(resp.data.thinkingLevel)})` : "";
				return textResult(`Remodeled ${resolved.label} → ${applied}${level}. Session history untouched; only the model backing subsequent turns changed.`);
			} catch (err) {
				return textResult(unreachableHint(resolved.label, "remodeling") + ` (${err instanceof Error ? err.message : String(err)})`);
			}
		},
	});

	/* -------------------------------------------------------------- */
	/* Phase 8 /handoff：前台切换与交接（§2.6；纯逻辑在 handoff.ts）    */
	/* -------------------------------------------------------------- */

	type ManagedTab = ReturnType<ReturnType<typeof openRegistry>["reconcile"]>[number];

	/** 交接简报的机械事实：registry 行 + board 台账行 + 最后回复摘要。 */
	const handoffFactsFor = (tab: ManagedTab): HandoffFacts | { error: string } => {
		if (!mySessionId) return { error: "session id not captured yet (session not started)" };
		const facts: HandoffFacts = {
			originProject: projectName(process.cwd()),
			label: tab.label,
			project: tab.project,
			...(tab.branch ? { branch: tab.branch } : {}),
		};
		try {
			const rec = readMergedLedger(mySessionId).tabs[tab.label];
			if (rec) {
				facts.board = {
					status: rec.status,
					...(rec.outcome ? { outcome: rec.outcome } : {}),
					...(rec.openItems ? { openItems: rec.openItems } : {}),
					...(rec.lastAt ? { lastAt: rec.lastAt } : {}),
				};
		}
		} catch {
			/* 无台账记录：简报照发，骨架自降级 */
		}
		if (tab.sessionFile) {
			try {
				facts.lastReply = renderHistory(readSessionReading(tab.sessionFile), { view: "summary" }).text;
			} catch {
				/* 文件不可读：不带最后回复 */
			}
		}
		return facts;
	};

	/** 交接本体：注入简报（[handoff from dispatcher] 标注）→ 记 sinceTurn 检查点 → swap。 */
	const performHandoff = async (
		tab: ManagedTab,
		userNotes?: string,
	): Promise<{ ok: true; message: string } | { ok: false; error: string }> => {
		if (!mySessionId) return { ok: false, error: "session id not captured yet (session not started)" };
		const resolved = resolveManagedSocket(
			(await openRegistry().reconcile(await tmux.listWindows())),
			tab.windowId,
		);
		if ("error" in resolved) return { ok: false, error: resolved.error ?? "tab not resolvable" };
		const facts = handoffFactsFor(tab);
		if ("error" in facts) return { ok: false, error: facts.error };
		const brief = buildHandoffBrief({ ...facts, ...(userNotes ? { userNotes } : {}) });
		try {
			const resp = await callCtl(ctlSocketPath(resolved.sessionId), {
				type: "steer",
				message: `${handoffMarker(facts.originProject)} ${brief}`,
			});
			if (!resp.success)
				return { ok: false, error: `brief rejected by ${resolved.label}: ${resp.error?.message ?? "unknown"}` };
		} catch (err) {
			return {
				ok: false,
				error: unreachableHint(resolved.label, "handoff") + ` (${err instanceof Error ? err.message : String(err)})`,
			};
		}
		const sinceTurn = tab.sessionFile ? countActiveTurnsFile(tab.sessionFile) : 0;
		writeHandoff(resolveStateRoot(), mySessionId, {
			windowId: tab.windowId,
			label: tab.label,
			project: tab.project,
			sinceTurn,
			at: new Date().toISOString(),
		});
		const selfId = await tmux.currentWindowId();
		if (!selfId) return { ok: false, error: "cannot find the current window for swap (brief was delivered)" };
		const swapped = await tmux.swapTabs(selfId, tab.windowId);
		return {
			ok: true,
			message: swapped
				? `handed off to ${tab.label}: brief delivered ([handoff from dispatcher] marker), checkpoint saved, slots swapped — you are now facing the tab. Come back with /handoff back.`
				: `brief delivered and checkpoint saved, but tmux swap-window failed — focus the tab manually (/tabs)`,
		};
	};

	/** 切回回执：机械生成，自 sinceTurn+1 增量压缩，不依赖 tab 自述。 */
	const handoffReceipt = (
		tabs: ManagedTab[],
	): { ok: true; text: string } | { ok: false; error: string } => {
		const record = readHandoff(resolveStateRoot(), mySessionId);
		if (!record) return { ok: false, error: "no open handoff record in this session" };
		if (record.receiptAt) return { ok: false, error: "the last handoff already has its receipt" };
		const tab = tabs.find((t) => t.windowId === record.windowId);
		if (!tab?.sessionFile)
			return {
					ok: false,
					error: `tab ${record.label} (${record.windowId}) is no longer a managed tab — its window is gone or unmanaged; read the project's session history directly if needed`,
				};
		let reading;
		try {
			reading = readSessionReading(tab.sessionFile);
		} catch (err) {
			return { ok: false, error: `cannot read ${tab.label}'s session file: ${err instanceof Error ? err.message : String(err)}` };
		}
		const turns = Math.max(0, reading.totalRounds - record.sinceTurn);
		const body = renderHistory(reading, { view: "messages", fromTurn: record.sinceTurn + 1, tail: 20 });
		writeHandoff(resolveStateRoot(), mySessionId, { ...record, receiptAt: new Date().toISOString() });
		return {
			ok: true,
			text: `${buildReceiptHeader({ ...record, turns })}\n\n${body.text}`,
		};
	};

	pi.registerTool({
		name: "tab_handoff",
		label: "Hand off to tab (brief + swap)",
		description: TAB_HANDOFF_DESCRIPTION,
		promptSnippet: "tab_handoff: switch the foreground to a tab with a handoff brief; /handoff back returns with a mechanical receipt.",
		parameters: Type.Object({
			windowId: Type.String({ description: "tmux window id of the managed tab (from tab_board or /tabs)." }),
			userNotes: Type.Optional(
				Type.String({
					description: "Recent user preferences/constraints relevant to this task that the tab lacks (minimal; merged into the brief's User notes section).",
				}),
			),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const tabs = registry.reconcile(await tmux.listWindows());
			const tab = tabs.find((t) => t.windowId === params.windowId);
			if (!tab) return textResult(`Error: window ${params.windowId} is not a managed tab (unknown or gone).`);
			const outcome = await performHandoff(tab, params.userNotes);
			return outcome.ok ? textResult(outcome.message) : textResult(`Error: ${outcome.error}`);
		},
	});

	pi.registerTool({
		name: "tab_close",
		label: "Close a managed tab's window",
		description: TAB_CLOSE_DESCRIPTION,
		parameters: Type.Object({
			windowId: Type.String({ description: "tmux window id of the managed tab (from tab_board)." }),
			reason: Type.String({ description: "Why this tab is being closed (audited into the ledger: who, why, when)." }),
			force: Type.Optional(
				Type.Boolean({ description: "Kill the window even mid-run (append-only session files keep everything written). Default false." }),
			),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const reason = params.reason?.trim();
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			const tab = tabs.find((t) => t.windowId === params.windowId);
			// 台账相位（reported/exited/closed = 已交付）
			const ledger = mySessionId ? readMergedLedger(mySessionId) : null;
			const ledgerStatusRaw = ledger?.tabs[tab?.label ?? ""]?.status;
			// orphan-snapshot 仅渲染层视图，不参与 close 决策口径（保守按运行中）
			const ledgerStatus = ledgerStatusRaw === "orphan-snapshot" ? ("running" as const) : ledgerStatusRaw;
			// 控制面 idle 探测（不可达 = null）
			let isIdle: boolean | null = null;
			if (tab?.sessionFile) {
				const sessionId = sessionIdFromSessionFile(tab.sessionFile);
				try {
					const resp = await callCtl(ctlSocketPath(sessionId), { type: "getState" }, 750);
					if (resp.success) isIdle = Boolean((resp.data as { isIdle?: boolean } | undefined)?.isIdle);
				} catch {
					isIdle = null;
				}
			}
			const [foregroundWindowId, ownWindowId] = await Promise.all([
				tmux.currentWindowId(),
				Promise.resolve(process.env.TMUX_PANE ? tmux.currentWindowId() : undefined),
			]);
			const decision = decideClose({
				tab,
				foregroundWindowId,
				ownWindowId,
				isIdle,
				ledgerStatus,
				force: params.force === true,
				reason,
			});
			if (!decision.ok) return textResult(`Error: ${decision.error}`);
			const label = tab!.label;

			// 执行关闭
			let closedBy: "graceful-quit" | "kill-window";
			if (decision.mode === "graceful") {
				// 机械退出：Esc 清场 → /quit → 不死即 kill 兜底（退出指令绝不进模型回合）
				const quit = await quitTabMechanically(tmux, tab!.windowId);
				if (!quit.ok) return textResult(`Error: failed to close ${label} (both /quit and kill-window failed).`);
				closedBy = quit.closedBy;
			} else {
				const killed = await tmux.killTab(tab!.windowId);
				if (!killed) return textResult(`Error: failed to kill window ${tab!.windowId} (${label}).`);
				closedBy = "kill-window";
			}
			if (closedBy === "kill-window") {
				registry.remove(tab!.windowId);
				if (tab!.sessionFile) removeSnapshotFile(resolveStateRoot(), sessionIdFromSessionFile(tab!.sessionFile));
			}

			// 审计（谁/为何/何时）：P3a 起只落 close 事件（不再写磁盘台账）；
			// 未竟任务转挂账提示 = close 事件 openItem 字段（投影/挂账视图消费）
			const at = new Date().toISOString();
			const closedByWhom = `${projectName(process.cwd())} origin`;
			emitEvent({
				type: "close",
				tab: label,
				...(tab?.project ? { project: tab.project } : {}),
				...(tab!.sessionFile ? { sessionId: sessionIdFromSessionFile(tab!.sessionFile) } : {}),
				reason,
				closedBy,
				forced: closedBy === "kill-window",
				by: closedByWhom,
				...(decision.unfinished
					? { openItem: `未竟任务：tab 被 origin 强制关闭（${reason}），待重派` }
					: {}),
			});
			const unfinishedNote = decision.unfinished
				? ` The tab had unfinished work — it is recorded as an open item in the ledger (portfolio shows it); re-dispatch when appropriate.`
				: "";
			// §6 软提醒（补录十七）：该 tab 还有未处置投递 → 提示但不硬拒（放行）。
			// 单 2 S3：提醒升级为**可直接执行的 tab_ack 清单**（离线处置可用，不再需要活窗）。
			// 取数 = 台账 ∪ 事件投影（两侧各可能缺一半），按 id 去重。
			let ackReminder = "";
			try {
				if (mySessionId) {
					const dl = loadMergedDeliveryLedger(mySessionId);
					try {
						const p = readProjection();
						if (!p.degraded) applyEventOverlay(dl, p);
					} catch {
						/* 投影不可用：按台账口径提醒 */
					}
					const undisposed = Object.values(dl.deliveries)
						.filter((d) => d.tab === label && !d.voided && d.disposition === "待处置")
						.sort((a, b) => (a.settledAt < b.settledAt ? -1 : 1));
					if (undisposed.length > 0) {
						const list = undisposed
							.slice(0, 5)
							.map((d) => `  tab_ack { deliveryId: "${d.id}", outcome: "已交付" }  // kind:${d.kind}${d.summary ? ` · ${d.summary}` : ""}`)
							.join("\n");
						ackReminder = `
提醒：该 tab 有 ${undisposed.length} 封未处置投递——处置不必等活窗（离线可 ack），可执行清单：
${list}${undisposed.length > 5 ? `\n  …共 ${undisposed.length} 条（完整清单 tab_board --detail）` : ""}
（仅提醒，已放行关闭；不处置则看板继续以「已退 · 待处置 N」挂着。）`;
					}
				}
			} catch {
				/* 账本读不到：跳过软提醒 */
			}
			return textResult(
				`Closed ${label} (${tab!.windowId}) via ${closedBy}; reason: "${reason}"${unfinishedNote}${ackReminder}`,
				);
		},
	});

	// §6 处置台账（补录十七）：origin 标记处置——只写台账、零 LLM、零判断、
	// 不回 tab；默认作用于该 tab 最新「待处置」投递；幂等且留变更历史。
	pi.registerTool({
		name: "tab_ack",
		label: "Acknowledge a tab delivery in the §6 disposition ledger",
		description:
			"Mark the disposition of a tab delivery (§6): only writes the disposition record — zero LLM, no judgment, " +
			"nothing is sent back to the tab. Works offline too: a closed/exited tab's deliveries remain disposable " +
			"(identity resolution no longer requires a live window). Identify the target with ONE of: deliveryId " +
			"(preferred, one at a time — no batch), windowId (live tab), label, sessionId. A label/sessionId matching " +
			"several pending deliveries is an explicit error listing the candidate ids. Dispositions: 待处置 (default, " +
			"every delivery is recorded on arrival) / 已交付 / 有欠账 (auto-creates an open item whose description is the " +
			"note verbatim; cleared by re-acking to 已交付/已放弃) / 需追问 / 已放弃. Idempotent (same outcome + same note " +
			"= no-op); every real change is kept in the record's history. The note is stored verbatim as the origin wrote " +
			"it — missing notes get a programmatic fallback, never generated content.",
		parameters: Type.Object({
			windowId: Type.Optional(
				Type.String({ description: "tmux window id of a LIVE tab (from tab_board). Legacy path: acts on that tab's newest pending delivery." }),
			),
			deliveryId: Type.Optional(
				Type.String({ description: "Delivery id (from tab_board --detail / portfolio). Preferred identifier; works for closed/exited tabs. One at a time." }),
			),
			label: Type.Optional(
				Type.String({ description: "Tab label (works offline). Errors out if several pending deliveries match — pass deliveryId instead." }),
			),
			sessionId: Type.Optional(
				Type.String({ description: "Tab session id (works offline). Errors out if several pending deliveries match." }),
			),
			outcome: Type.String({
				description: "Disposition: 待处置 | 已交付 | 有欠账 | 需追问 | 已放弃",
				enum: [...DISPOSITIONS],
			}),
			note: Type.Optional(Type.String({ description: "Origin's own note, stored verbatim. Missing → programmatic fallback." })),
		}),
		async execute(_id, params) {
			const outcome = params.outcome as (typeof DISPOSITIONS)[number];
			if (!DISPOSITIONS.includes(outcome)) {
				return textResult(`Error: outcome must be one of ${DISPOSITIONS.join(" / ")}.`);
			}
			if (!mySessionId) return textResult("Error: no session id; the disposition ledger is per-origin-session.");
			// 单 2（方案 D）：身份解析与活性解耦——不再一上来就要求 insideTmux + 活窗。
			// 活窗路径（windowId）保持旧行为与旧文案；离线路径按 deliveryId/label/sessionId 解析。
			let liveLabel: string | undefined;
			let liveProject: string | undefined;
			let liveSessionId: string | undefined;
			if (params.windowId) {
				if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
				const tabs = registry.reconcile(await tmux.listWindows());
				const tab = tabs.find((t) => t.windowId === params.windowId);
				if (!tab) return textResult(`Error: window ${params.windowId} is not a managed tab (unknown or gone).`);
				liveLabel = tab.label;
				liveProject = tab.project;
				liveSessionId = tab.sessionFile ? sessionIdFromSessionFile(tab.sessionFile) : undefined;
			}
			const ledger = loadMergedDeliveryLedger(mySessionId);
			// P3a：事件投影叠加（ack 目标解析与幂等判断以事件 fold 权威态为准）。
			// 叠加也会把「仅事件存在」的投递合成台账记录（离线路径必需）。
			let proj: ReturnType<typeof readProjection> | undefined;
			try {
				proj = readProjection();
				if (!proj.degraded) applyEventOverlay(ledger, proj);
			} catch {
				/* 投影不可用：按旧账本回放口径 ack（保守不丢目标） */
			}
			// 候选并集（台账 ∪ 事件投影；同 id 合并）。label/sessionId 缺省时只按 deliveryId 找。
			const labelScope = liveLabel ?? params.label;
			const wideLedgerRecords = Object.values(ledger.deliveries).filter((d) =>
				params.deliveryId
					? d.id === params.deliveryId
					: labelScope
						? d.tab === labelScope
						: params.sessionId
							? d.sessionId === params.sessionId
							: false,
			);
			const ledgerRecords = wideLedgerRecords;
			const eventRecords = labelScope && proj && !proj.degraded
				? [...(proj.tabs.get(labelScope)?.unacked.values() ?? [])]
				: [];
			const candidates: AckCandidate[] = labelScope
				? mergeAckCandidates(labelScope, liveSessionId ?? params.sessionId, wideLedgerRecords, eventRecords)
				: wideLedgerRecords.map((d) => ({
						id: d.id,
						tab: d.tab,
						...(d.sessionId ? { sessionId: d.sessionId } : {}),
						...(d.kind ? { kind: d.kind } : {}),
						...(d.settledAt ? { settledAt: d.settledAt } : {}),
						...(d.disposition ? { disposition: d.disposition } : {}),
						...(d.voided ? { voided: true } : {}),
						source: "ledger" as const,
					}));
			const resolved = resolveAckTarget(
				{
					...(params.deliveryId ? { deliveryId: params.deliveryId } : {}),
					...(params.label ? { label: params.label } : {}),
					...(params.sessionId ? { sessionId: params.sessionId } : {}),
					...(liveLabel ? { liveLabel } : {}),
				},
				candidates,
			);
			if (!resolved.ok) return textResult(`Error: ${resolved.error}`);
			const target = resolved.target;
			const res = ackDelivery(ledger, {
				deliveryId: target.id,
				tab: target.tab,
				outcome,
				...(params.note ? { note: params.note } : {}),
				by: `${projectName(process.cwd())} origin`,
				now: new Date().toISOString(),
			});
			if (!res.ok) return textResult(`Error: ${res.error}`);
			// P3a：不再写旧格式账本文件——ack 事件即处置账目（单一事实来源）
			// 事件日志：ack 蕴含 consume（处置即已读，§3.3 拍板）
			const projectOfTarget = liveProject ?? projectForTab(target.tab);
			emitEvent({
				type: "ack",
				tab: target.tab,
				...(projectOfTarget ? { project: projectOfTarget } : {}),
				...((target.sessionId ?? liveSessionId) ? { sessionId: target.sessionId ?? liveSessionId } : {}),
				deliveryId: res.record.id,
				disposition: res.record.disposition,
				note: res.record.note,
				by: `${projectName(process.cwd())} origin`,
				// 离线处置留痕：无活窗（或投递来自已退 tab）时标 offline，审计可辨
				offline: !liveLabel,
				...(target.summary ? { summary: target.summary } : {}),
			});
			// ack 蕴含 consume（BOARD-EVENTS-UNIFY §3.3）：kind:提问 处置即已读，
			// 待答路由同步撤卡（不需再 @N 回答）。
			if (res.record.kind === "提问") {
				for (const q of board.list()) {
					if (q.mailId === res.record.id) board.remove(q.n);
				}
				refreshQuestionStatus();
			}
			const r = res.record;
			return textResult(
				(res.changed ? `Recorded: ` : `No-op (idempotent): `) +
					`delivery ${r.id} (tab ${r.tab}, kind:${r.kind}) → ${r.disposition}` +
					(r.openItem ? `; open item created: ${r.openItem}` : r.disposition === "已交付" || r.disposition === "已放弃" ? "; any open item cleared" : "") +
					`. Note: ${r.note}`,
			);
		},
	});

	pi.registerTool({
		name: "tab_reopen",
		label: "Reopen a session in a new tab (zero messages)",
		description: TAB_REOPEN_DESCRIPTION,
		promptSnippet:
			"tab_reopen: stage a persisted session back in a new background tab with no injected message — for browsing/deferred continuation, not task resumption (use tab_spawn adopt for that).",
		parameters: Type.Object({
			sessionId: Type.String({
				description:
					"Session id from list_sessions (or an absolute .jsonl session file path).",
			}),
			path: Type.String({ description: "Absolute project directory path the session belongs to." }),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const resolved = await resolveAdoptTarget(params.path, params.sessionId);
			if (!resolved.ok) return textResult(`Error: ${resolved.error}`);
			// 会话名（label 用）；拿不到（如直接传路径）则退化为 id 前缀。
			let sessionName: string | undefined;
			try {
				sessionName = (await listSessions(params.path)).find((s) => s.file === resolved.file)?.name;
			} catch {
				/* name 是尽力而为 */
			}
			const tabs = registry.reconcile(await tmux.listWindows());
			const holder = tabs.find((t) => t.sessionFile === resolved.file);
			const label = reopenLabel(sessionName, basename(resolved.file, ".jsonl"));
			const decision = decideReopen({
				holderLabel: holder?.label,
				labelClash: tabs.some((t) => t.label === label),
			});
			if (!decision.ok) return textResult(`Error: ${decision.error}`);
			// 纳管标签回填会话名（收敛任务 ③）：无会话名才补（人设的不覆盖），
			// spawn 前写入——彼时目标 pi 进程尚未启动，本侧是唯一写者。
			let nameBackfilled = false;
			try {
				const raw = readFileSync(resolved.file, "utf8");
				const bf = backfillSessionNameLines(raw.split("\n"), label);
				if (bf.changed) {
					writeFileSync(resolved.file, bf.lines.join("\n"));
					nameBackfilled = true;
				}
			} catch {
				/* 读不到/写不进：回填尽力而为，不阻塞摆窗 */
			}
			const spawn = await tmux.spawnTab({
				cwd: params.path,
				label,
				piArgs: buildReopenPiArgs(resolved.file),
			});
			if (!spawn.ok || !spawn.windowId) return textResult(`Error: ${spawn.message}`);
			// 默认纳管（manual 语义：可见可监督，无 origin/回执契约）；env 可关。
			const managed = process.env.PI_PPS_REOPEN_MANAGED !== "0";
			if (managed) {
				registry.upsert({
					windowId: spawn.windowId,
					label,
					project: params.path,
					sessionFile: resolved.file,
					manual: true,
					createdAt: new Date().toISOString(),
				});
			}
			// 事件日志双写（P1）：reopen（复用既有会话）
			// P3b 承诺清单：goal 从原会话继承（读事件日志最新非空；失败留空回退 tab 名）。
			const reopenGoal = inheritGoal(sessionIdFromSessionFile(resolved.file));
			emitEvent({
				type: "reopen",
				tab: label,
				sessionId: sessionIdFromSessionFile(resolved.file),
				sourceSession: resolved.file,
				managed,
				...(reopenGoal ? { goal: reopenGoal } : {}),
				by: "origin",
			});
			return textResult(
				`Reopened ${label} in window ${spawn.windowId} (${params.path}) with zero messages — ` +
					`the agent waits at the initial prompt for the user. ` +
					(managed ? "Registered as manual-managed (visible in /tabs, no report contract)." : "Not registered (PI_PPS_REOPEN_MANAGED=0).") +
					(nameBackfilled ? " Session name backfilled to the tab label." : ""),
				);
		},
	});

	pi.registerTool({
		name: "ask_user",
		label: "Ask the user via the steward session",
		description: ASK_USER_DESCRIPTION,
		parameters: Type.Object({
			question: Type.String({
				description: "The question for the user. One decision per call; state the options and the trade-off.",
			}),
		}),
		async execute() {
			// 补录十三④：ask_user 退役（schema 兼容期保留）。提问与结论同管线：
			// 把问题写成最终消息（末行 kind: 提问），回合结束扩展自动投递，
			// 用户答复经 [steer from dispatcher] 回来。
			return textResult(
				"ask_user is retired (补录十三 通信架构 v2). Delivery is mechanical now: " +
					'end your turn with the question as your final message and mark it with a final line "kind: 提问" ' +
					"(unmarked finals are delivered as 结论). The user sees it directly as a card, and their answer " +
					"comes back as a [steer from dispatcher] message. Nothing was mailed by this call.",
			);
		},
	});

pi.registerTool({
		name: "tab_note",
		label: "Tab free-form note (overwrite)",
			description:
			"Set one free-form note per tab (overwrite semantics; empty string = clear). Stored verbatim; the extension " +
			"never processes it or uses it in any mechanical judgment — it does not affect phase or counts. " +
			"Shown only in tab_board --detail (greyed hint when older than 7 days).",
		parameters: Type.Object({
			windowId: Type.String({ description: "tmux window id of the tab (from tab_board or /tabs)." }),
			note: Type.String({ description: "Note text; empty string clears the note." }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const sid = ctx.sessionManager.getSessionId();
				if (!sid) return textResult("Error: no session id; cannot address the ledger.");
				const tab = openRegistry().load().find((t) => t.windowId === params.windowId);
				if (!tab) {
					return textResult(`Error: window ${params.windowId} is not in the registry (unknown or already reconciled away).`);
				}
				// P3a：note 只落事件（不再写台账文件）；投影 fold 取最新，看板叠加消费
				emitEvent({
					type: "note",
					tab: tab.label,
					project: tab.project,
					...(tab.sessionFile ? { sessionId: sessionIdFromSessionFile(tab.sessionFile) } : {}),
					text: params.note,
					by: "origin",
				});
				return textResult(params.note ? `Note saved for ${tab.label} (overwrite; only shown in tab_board --detail).` : `Note cleared for ${tab.label}.`);
			} catch (err) {
				return textResult(`Error writing tab note: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	pi.registerTool({
		name: "tab_board",
		label: "Tab lifecycle board (read-only)",
			description:
			"Read-only view of the deterministic tab lifecycle board — the same single source and renderer as /tab-board and the live board card. " +
			"Each line = one tab: label (project) · phase (running/reported/exited/closed) · turns · age · ctx%, plus " +
			"report outcome, changes and open items where present, and counts written in plain Chinese: 待处置 N (deliveries the tab handed " +
			"back that you have not yet accepted; ⚑ = pending questions among them), 未读 N (you have not looked), ⚠异常 (needs checking). " +
			"A header legend explains the markers. 出 N (origin→tab unforeseen downlinks) appears only with full=true. " +
			"Default shows running tabs plus tabs with open debts plus unread rows, then a single counter line for settled history; " +
			"full=true unfolds full history (no collapse) — this is the one history switch; all=true is a deprecated alias of full; " +
			"detail=true prints each tab's full Outcome/Changes/Open items untruncated; debt=true filters to tabs with " +
			"待处置/有欠账/需追问 deliveries (§6 disposition ledger, 补录十七). Zero-LLM; never disturbs a tab.",
		parameters: Type.Object({
			full: Type.Optional(Type.Boolean({ description: "Full history: unfold every settled historical tab (no collapse). The one history switch." })),
			all: Type.Optional(Type.Boolean({ description: "(deprecated alias of full — use full=true) Full history: do not collapse settled tabs into a counter line." })),
			detail: Type.Optional(Type.Boolean({ description: "Per-tab full report fields (Outcome/Changes/Open items) on continuation lines." })),
			debt: Type.Optional(Type.Boolean({ description: "Only tabs with 待处置/有欠账/需追问 deliveries (§6 处置台账)." })),
			label: Type.Optional(Type.String({ description: 'Filter by tab label prefix (e.g. "api-" matches api-1a2b3c4d). Empty result says so explicitly.' })),
			status: Type.Optional(Type.String({ description: 'Filter by board five-state: "在跑" | "已结束" | "待答" | "异常" | "挂账".' })),
			q: Type.Optional(Type.String({ description: "Fuzzy filter over label/project/outcome/changes/open items/note/last action (case-insensitive substring)." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const sid = ctx.sessionManager.getSessionId();
				// 台账对账 GC（补录十七，触发①看板渲染）：fire-and-forget，不阻塞渲染
				reconcileLedgersFireAndForget(debugLogger("[pi-project-switcher reconcile]"));
				const entries = ctx.sessionManager.getEntries();
				// 归属判定上下文现势化（补录十九）：tmux 不可用时降级保守
				const ownership = await refreshOwnershipContext();
				const { records, ownership: summary, unlocatableDeliveries } = collectRecords(entries, sid, ownership); // 与 /tab-board、活卡同一取数管线
				// 自发会话兜底：近窗内有快照但台账无记录的（手工/reopen 的 pi 会话）
				// 也以在跑行呈现——tab_status 的可见性职责由看板口径继承。
				const known = new Set(records.map((r) => r.label));
				const nowMs = Date.now();
				for (const snap of currentSnapshots()) {
					if (known.has(snap.label)) continue;
					const at = Date.parse(snap.lastEventAt ?? "");
					if (!Number.isFinite(at) || nowMs - at > resolveRecentWindowMs(process.env)) continue;
					records.push({
						label: snap.label,
						project: snap.project,
						status: "running",
						lastAt: snap.lastEventAt ?? "",
						live: {
							phase: snap.phase,
							...(typeof snap.turns === "number" ? { turns: snap.turns } : {}),
							...(snap.startedAt ? { startedAt: snap.startedAt } : {}),
							...(snap.ctxPercent != null ? { ctxPercent: snap.ctxPercent } : {}),
							...(snap.lastAction ? { lastAction: snap.lastAction } : {}),
							...(snap.model ? { model: snap.model } : {}),
							...(snap.errStreak ? { errStreak: snap.errStreak } : {}),
							...(snap.lastError ? { lastError: snap.lastError } : {}),
						},
					});
				}
				// 自发会话兼快照行（补录十九）：与主管线同口径的归属判定
				const snapOrigin = new Set(currentSnapshots().map((s) => s.label).filter((l) => !known.has(l)));
				const annotated = annotateSnapshotRunning(records, snapOrigin, ownership);
				// 补录二十二②：行级筛选（label 前缀 / 五态 / q 模糊），AND 组合；
				// 零命中一句明示。默认无参 = 现状不过滤。渲染核心不动（@114 域）。
				const f = { label: params.label, status: params.status, q: params.q };
				const filterErr = validateBoardFilter(f);
				if (filterErr) return textResult(`Error: ${filterErr}`);
				const filtered = applyBoardFilter(annotated.records, f);
				if (filtered.active && filtered.rows.length === 0) {
					return textResult(zeroHitNote(f, filtered.total));
				}
				const full = params.full === true || params.all === true; // all = 废弃别名（等价 full）
				const detail = params.detail === true;
				const text = renderBoard(filtered.rows, {
					now: new Date().toISOString(),
					nowMs,
					recentWindowMs: resolveRecentWindowMs(process.env),
					ownership: summary,
					...(full || detail ? { collapse: false } : {}),
					...(detail ? { detail: true } : {}),
					...(params.debt === true ? { debtOnly: true } : {}),
				});
				// 单 1 必修 3：账实对账（账本有投递、事件里没有）——缺口计数直接随
				// 看板回报，不漏在日志里；无缺口不刷行。
				const reconcile = reconcileDeliveryEvents({ stateRoot: resolveStateRoot() });
				const reconcileLine = deliveryReconcileLine(reconcile);
				const emitFails = readEmitFailures(resolveStateRoot(), 3).filter((f) => f.eventType === "deliver" || f.eventType === "system");
				const failLine = emitFails.length > 0
					? `事件写入失败（最近 ${emitFails.length} 条）：${emitFails[emitFails.length - 1]!.at.slice(11, 16)} ${emitFails[emitFails.length - 1]!.eventType}→${emitFails[emitFails.length - 1]!.targetSlug} · ${emitFails[emitFails.length - 1]!.reason}`
					: undefined;
				// 单 6：不可定位投递（无会话归属）——不计未读/不成行/不唤醒，但必须可发现、
				// 可清理；--full/--detail 才列 id，默认只报计数（避免又成一条"看不见的账"）。
				const unloc = unlocatableDeliveries ?? [];
				const unlocLine =
					unloc.length > 0
						? `不可定位投递 ${unloc.length} 笔（无会话归属，不计未读/不唤醒${full || detail ? `：${unloc.slice(0, 5).map((d) => `${d.tab}/${d.id.slice(-8)}`).join(" · ")}` : ""}；可 --void-stale 清理）`
						: undefined;
				const tail = [reconcileLine, failLine, unlocLine].filter(Boolean).join("\n");
				return textResult(tail ? `${text}\n${tail}` : text);
			} catch (err) {
				return textResult(`Error building tab board: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	// 命名决策（DESIGN-final 补录十四）：v2 收窄后该工具只派生新子 tab，不再"切换"，
	// 与 tab_reopen/tab_close 命名族对齐 → `tab_spawn` 为正名；`switch_project`
	// 保留一个版本为废弃别名（同 handler、同 schema，仿 /board 先例）。
	const spawnParams = Type.Object({
			path: Type.String({
				description:
					'Absolute path of the target project directory. Must already exist and look like a project (e.g. contains .git, AGENTS.md/CLAUDE.md, package.json, or .pi).',
			}),
			mode: Type.Optional(
				Type.String({ description: '"auto" | "adopt" | "clean" | "carry". Default "auto".' }),
			),
			sessionId: Type.Optional(
				Type.String({ description: "Required for adopt. Pick from list_sessions output." }),
			),
			briefing: Type.Optional(
				Type.String({
					description: "Required for clean. Self-contained task brief for the new session.",
				}),
			),
			kickoff: Type.Optional(
				Type.String({
					description:
						"Required for adopt. First message injected into the target session: relayed instruction plus context from this conversation.",
				}),
			),
			name: Type.Optional(
				Type.String({ description: "Optional display name for the tab and its session." }),
			),
			reason: Type.Optional(
				Type.String({ description: "Optional one-line justification, recorded in the audit trail." }),
			),
			branch: Type.Optional(
				Type.String({
					description:
					"Explicit branch/worktree isolation declaration, required only when another live tab already holds the same repo (guard 20): state the branch or worktree this tab will work in; recorded in the registry.",
				}),
			),
			model: Type.Optional(
				Type.String({
					description:
					'Model for the tab process, passed as `pi --model <spec>` (id, "provider/id", glob, optional ":thinking"). Overrides PI_PROJECT_SWITCHER_MODEL; invalid names reject the dispatch.',
				}),
			),
			toolPolicy: Type.Optional(
				Type.Object({
					readonly: Type.Optional(Type.Boolean({ description: "Read-only dispatch: only read/grep/find/ls plus reporting tools; no bash." })),
					allow: Type.Optional(Type.Array(Type.String(), { description: "Explicit tool whitelist." })),
					denyRules: Type.Optional(
						Type.Array(
							Type.Object({
								tool: Type.String({ description: '"bash" or "powershell"' }),
								pattern: Type.String({ description: "Substring that blocks the command (case-sensitive)." }),
							}),
						),
					),
				}, { description: "Machine-enforced task boundary for the tab. Combination: denyRules veto unconditionally; if allow is present only whitelisted tools run; else readonly applies." }),
			),
			expectedSilenceMin: Type.Optional(
				Type.Number({
					description:
						"Expected quiet period in minutes for this task (e.g. long unattended observation): raises the watchdog turn-hung threshold for this tab (capped). Renew mid-run via the tab's ctl expected-silence command.",
				}),
			),
	});

	const spawnTool: ToolDefinition<typeof spawnParams> = {
		name: "tab_spawn",
		label: "Spawn project tab",
		description: TAB_SPAWN_DESCRIPTION,
		parameters: spawnParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!ctx.sessionManager.getSessionId()) {
				return textResult("Error: current session has no id; cannot dispatch.");
			}

			// Guards (DESIGN-v2 §7).
			const dirInfo = requireDirInfo(params.path);
			const check = checkTargetPath({
				path: params.path,
				existsAsDir: dirInfo.existsAsDir,
				dirEntries: dirInfo.dirEntries,
				currentCwd: ctx.cwd,
			});
			if (!check.ok) return textResult(`Error: ${check.error}`);

			const concreteMode = resolveMode(params.mode as SwitchMode | undefined, Boolean(params.sessionId));

			if (concreteMode === "adopt" && !params.sessionId) {
				return textResult("Error: adopt mode requires sessionId (from list_sessions).");
			}
			if (concreteMode === "clean" && !params.briefing) {
				return textResult("Error: clean mode requires a self-contained briefing.");
			}
			if (concreteMode === "adopt" && !params.kickoff) {
				return textResult("Error: adopt mode requires a kickoff message.");
			}

			let adoptFile: string | undefined;
			if (concreteMode === "adopt" && params.sessionId) {
				const resolved = await resolveAdoptTarget(params.path, params.sessionId);
				if (!resolved.ok) {
					return textResult(`Error: ${resolved.error}`);
				}
				adoptFile = resolved.file;
			}

			const model = effectiveModel(params.model as string | undefined, process.env[MODEL_ENV_VAR]);
			if (model) {
				const v = await validateModelSpec(execListModel, model);
				if (!v.ok) return textResult(`Error: ${v.error}`);
			}

			let toolPolicy: ToolPolicy | undefined;
			if (params.toolPolicy) {
				const invalid = validatePolicy(params.toolPolicy as ToolPolicy);
				if (invalid) return textResult(`Error: invalid toolPolicy — ${invalid}`);
				toolPolicy = params.toolPolicy as ToolPolicy;
			}

			const plan: DispatchPlan = {
				mode: concreteMode,
				targetCwd: params.path,
				...(adoptFile ? { adoptFile } : {}),
				...(params.kickoff ? { kickoff: params.kickoff } : {}),
				...(params.briefing ? { briefing: params.briefing } : {}),
				...(params.name ? { name: params.name } : {}),
				...(params.reason ? { reason: params.reason } : {}),
				...(params.branch ? { branch: params.branch } : {}),
				...(typeof params.expectedSilenceMin === "number" && params.expectedSilenceMin > 0
					? { expectedSilenceMin: params.expectedSilenceMin }
					: {}),
				...(model ? { model } : {}),

				...(toolPolicy ? { toolPolicy } : {}),
			};

			const outcome = await runDispatch(plan, {
				cwd: ctx.cwd,
				sessionId: ctx.sessionManager.getSessionId(),
				file: ctx.sessionManager.getSessionFile(),
			});

			const contractNote = outcome.ok
				? `\nThe dispatch contract was appended to the injected message. You may continue your work here; use /tabs to switch focus.`
				: "";
			return textResult(outcome.message + contractNote);
		},
	};

	// 同一 tool 对象注册两次：正名 + 废弃别名（同 handler、同 schema）。
	pi.registerTool(spawnTool);
	pi.registerTool({
		...spawnTool,
		name: "switch_project",
		label: "Spawn project tab (deprecated alias)",
		description: SWITCH_PROJECT_DESCRIPTION,
	});

	pi.registerTool({
		name: "return_project",
		label: "Mail report to dispatching session",
		description: RETURN_PROJECT_DESCRIPTION,
		parameters: Type.Object({
			report: Type.String({ description: "Report following the [RETURN REPORT | ...] skeleton." }),
		}),
		async execute() {
			// 补录十三④：return_project 退役（schema 兼容期保留）。投递是扩展的
			// 机械职责：回合结束（agent_settled）自动打包最后一条正文投邮箱。
			return textResult(
				"return_project is retired (补录十三 通信架构 v2). Delivery is mechanical now: " +
					"ending your turn IS the delivery — the extension automatically mails your final reply to the " +
					'dispatching session. Optionally mark the kind with a final line "kind: 结论|提问|中间叙述" ' +
					"(unmarked = 结论). Nothing was mailed by this call.",
			);
		},
	});

	/* -------------------------------------------------------------- */
	/* Session migration (batch, non-live files)                        */
	/* -------------------------------------------------------------- */

	function runMigrate(opts: Omit<MigrateOptions, "sessionsRoot">): string {
		try {
			const report = migrateSessions({ ...opts, sessionsRoot: sessionsRootFor(mySessionFile) });
			return formatReport(report);
		} catch (err) {
			return `Error: ${err instanceof Error ? err.message : String(err)}`;
		}
	}

	pi.registerTool({
		name: "migrate_sessions",
		label: "Migrate session history to another project",
		description:
			"Move session history files from one or more legacy session directories into the target project's session directory, rewriting header cwd and parentSession links. Accepts a project path or an encoded dir name (--…--); sources may be a list for projects with renamed/legacy dirs. With sessionId, migrates just that one session (no source needed). The live session file is never moved: if it is in a source dir it is left for /switch-here; if it already lives in the target dir its header is fixed in place. Idempotent — files already in the target dir are only header-fixed. Use dryRun for a preflight report. This only re-homes history files; to move THIS conversation's process to another project, use switch_here.",
		promptSnippet:
			"migrate_sessions: move session history files (all or one) into another project's session dir, fixing headers and fork links.",
		parameters: Type.Object({
			target: Type.String({
				description: "Absolute path of the target project directory. Must already exist.",
			}),
			source: Type.Optional(
				Type.Union([Type.String(), Type.Array(Type.String())], {
					description: "Source project path(s) or encoded session dir name(s) (--…--). Omit when migrating a single session by id.",
				}),
			),
			sessionId: Type.Optional(
				Type.String({
					description: "Single-session mode: migrate only this session id (from list_sessions).",
				}),
			),
			dryRun: Type.Optional(
				Type.Boolean({
					description: "Preflight only: report what would move, fork-link warnings, and the live-file plan without touching anything.",
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, _ctx) {
			if (!params.target || !params.target.startsWith("/")) {
				return textResult("Error: target must be an absolute project path.");
			}
			try {
				realpathSync(params.target);
			} catch {
				return textResult(`Error: target directory does not exist: ${params.target}`);
			}
			if (!params.sessionId && (!params.source || (Array.isArray(params.source) && params.source.length === 0))) {
				return textResult("Error: give source project path(s)/dir name(s), or a sessionId for single-session mode.");
			}
			let onlyFile: string | undefined;
			if (params.sessionId) {
				const hit = locateSessionFile(params.sessionId, sessionsRootFor(mySessionFile));
				if (!hit) return textResult(`Error: no session file found for id ${params.sessionId}.`);
				onlyFile = hit.split("/").pop();
			}
			const sources = params.source
				? Array.isArray(params.source)
					? params.source
					: [params.source]
				: [];
			return textResult(
				runMigrate({
					targetProject: params.target,
					sources,
					activeSessionFile: mySessionFile || undefined,
					onlyFile,
					dryRun: params.dryRun,
				}),
			);
		},
	});

	pi.registerTool({
		name: "watchdog_events",
		label: "Watchdog alert feedback",
		description:
			"List recent watchdog alert events and annotate each as a real problem or a false alarm. " +
			"Every [watchdog] wake-up mail cites event ids like {event wd-...}: after handling them, " +
			"annotate each with verdict 'real' or 'false-alarm'. This feedback log (watchdog-events.json) " +
			"is the data source for calibrating watchdog thresholds; unannotated events are noise candidates.",
		parameters: Type.Object({
			tail: Type.Optional(Type.Number({ description: "List only the newest N events (default 20)." })),
			annotateId: Type.Optional(
				Type.String({ description: "Event id to annotate (from a [watchdog] mail or a previous listing)." }),
			),
			annotateIds: Type.Optional(
				Type.Array(Type.String(), {
					description: "Batch: explicit event id list to annotate (per-item result echoed).",
				}),
			),
			annotateKind: Type.Optional(
				Type.String({
					description:
						"Batch: annotate all PENDING (unannotated) events of this kind (e.g. err-burst). " +
						"Only touches unannotated events — never overrides existing verdicts.",
				}),
			),
			verdict: Type.Optional(
				Type.String({ description: '"real" (true problem) or "false-alarm". Required with annotateId/Ids/Kind.' }),
			),
		}),
		async execute(_id, params) {
			const root = resolveWatchdogStateRoot();
			const annotateTarget = params.annotateId || params.annotateIds?.length || params.annotateKind;
			let note = "";
			if (annotateTarget) {
				if (params.verdict !== "real" && params.verdict !== "false-alarm") {
					return textResult('Error: verdict must be "real" or "false-alarm".');
				}
				if (params.annotateKind) {
					const annotated = annotatePendingByKindOnDisk(root, params.annotateKind as SignalKind, params.verdict);
					note += annotated.length
						? `\nBatch by kind ${params.annotateKind}: annotated ${annotated.length} pending event(s) as ${params.verdict}: ${annotated.join(", ")}`
						: `\nBatch by kind ${params.annotateKind}: no pending events matched (nothing changed).`;
				}
				if (params.annotateIds?.length) {
					const results = annotateByIdsOnDisk(root, params.annotateIds, params.verdict);
					note +=
						"\nBatch by ids:\n" +
						results.map((r) => `- ${r.id}: ${r.status}`).join("\n");
				}
				if (params.annotateId) {
					const changed = annotateEventOnDisk(root, params.annotateId, params.verdict);
					note += changed
						? `\nAnnotated ${params.annotateId} as ${params.verdict}.`
						: `\nNo change: ${params.annotateId} not found or already annotated.`;
				}
			}
			const events = loadEvents(root).slice(-(params.tail ?? 20)).reverse();
			const lines = events.map(
				(e) =>
					`${e.verdict ? `[${e.verdict}]` : "[pending]"} ${e.id} ${e.kind} ${e.tabLabel} (${e.tabProject}) @${e.at} — ${e.detail}`,
			);
			return textResult(
				(lines.length ? lines.join("\n") : "No watchdog events recorded yet.") + note,
			);
		},
	});

	/* -------------------------------------------------------------- */
	/* Commands (manual, bare operations — nothing is injected)         */
	/* -------------------------------------------------------------- */

	pi.registerTool({
		name: "switch_here",
		label: "Switch this session to another project (in place)",
		description:
			"Move the CURRENT session to another project and switch to it in place: same pi process, same tmux pane, no new tab. The switch executes right after the current turn ends (queued as a follow-up command). Only for moving the current conversation; to spawn a separate task in another project, use tab_spawn instead.",
		promptSnippet:
			"switch_here: move the current session+conversation to another project directory and continue there in place (no new tab).",
		parameters: Type.Object({
			path: Type.String({
				description:
					"Absolute path of the target project directory. Must already exist and look like a project (e.g. contains .git, AGENTS.md/CLAUDE.md, package.json, or .pi).",
			}),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const target = params.path;
			if (!target || !target.startsWith("/")) {
				return textResult("Error: path must be absolute.");
			}
			try {
				realpathSync(target);
			} catch {
				return textResult(`Error: target directory does not exist: ${target}`);
			}
			if (target === ctx.cwd) {
				return textResult("Already in that project; nothing to do.");
			}
			piSend(() =>
				pi.sendUserMessage(`/switch-here ${target}`, {
					expandPromptTemplates: true,
					deliverAs: "followUp",
				}),
			);
			return textResult(
				`Switch queued: after this turn ends, the session will move to ${target} and continue there in place (same process, same tmux pane). Do not start new work in the old project afterwards.`,
			);
		},
	});

	pi.registerCommand("tabs", {
		description: "Manage background pi tabs: switch focus, swap, close, or open a new one",
		handler: async (_args, ctx) => {
			if (!insideTmux()) {
				notifyQuiet(ctx, tmuxUnavailableMessage(), "error");
				return;
			}
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			if (!ctx.hasUI) {
				const selfId = await tmux.currentWindowId();
				const unmanaged = unmanagedPiWindows(alive, tabs.map((t) => t.windowId), selfId);
				const self = selfId ? alive.find((w) => w.windowId === selfId) : undefined;
				const lines = [
					...(self ? [`${self.windowId}  ${self.name}  ${self.currentPath}  (this window)`] : []),
					...tabs.map((t) => `${t.windowId}  ${t.label}  ${t.project}`),
					...unmanaged.map((w) => `${w.windowId}  ${w.name}  ${w.currentPath}  (unmanaged)`),
				];
				notifyQuiet(ctx, lines.length ? lines.join("\n") : "No live tabs.", "info");
				return;
			}

			const age = (iso: string) => {
				const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
				return mins < 60 ? `${mins}m` : `${Math.round(mins / 60)}h`;
			};
			// The origin window (this pi) is resolved via $TMUX_PANE, never guessed
			// from process names — nested-tmux / wrapper-launch layouts stay covered.
			const selfId = await tmux.currentWindowId();
			const self = selfId ? alive.find((w) => w.windowId === selfId && !w.dead) : undefined;
			const unmanaged = unmanagedPiWindows(alive, tabs.map((t) => t.windowId), selfId);
			type Entry = { windowId: string; label: string; isTab: boolean };
			const entries: Entry[] = [];
			if (self) {
				entries.push({
					windowId: self.windowId,
					label: `${self.name || "this window"} — ${self.currentPath} · this window`,
					isTab: false,
				});
			}
			for (const t of tabs) {
				entries.push({
					windowId: t.windowId,
					label: `${t.label} — ${projectName(t.project)} · ${age(t.createdAt)} ago${
						t.windowId === selfId ? " · this window" : ""
					}${t.manual ? " · manual" : ""}${t.type === "attached" ? " · attached" : ""}`,
					isTab: true,
				});
			}
			for (const w of unmanaged) {
				entries.push({
					windowId: w.windowId,
					label: `${w.name} — ${w.currentPath} · unmanaged (started outside the dispatcher)`,
					isTab: false,
				});
			}
			const options = [
				...entries.map((e) => e.label),
				"new — open another project in a new tab",
				"cancel",
			];
			const picked = await ctx.ui.select("Tabs", options);
			if (!picked || picked === "cancel") return;

			if (picked.startsWith("new")) {
				const path = await ctx.ui.input("Absolute path of the target project");
				if (path === undefined || path.trim() === "") return;
				await manualOpen(ctx, path.trim());
				return;
			}

			const entry = entries[options.indexOf(picked)];
			if (!entry) return;

			// The origin window and unmanaged windows are read-only: focus only.
			if (!entry.isTab) {
				const ok = await tmux.focusTab(entry.windowId);
				notifyQuiet(ctx, ok ? `switched` : "tmux select-window failed", ok ? "info" : "error");
				return;
			}
			const tab = tabs.find((t) => t.windowId === entry.windowId)!;

			// P10：attached 窗口只授权干预（steer/abort 走 tab_steer/tab_abort），
			// 不授权搬动/处置（swap/close 仍是用户领地，走 /tabs 之外的手动操作）。
			if (tab.type === "attached") {
				const a = await ctx.ui.select(`Tab ${tab.label} (attached)`, [
					"focus — switch this window to it",
					"detach — drop the attach record (window keeps running, steer/abort revoked)",
					"back",
				]);
				if (!a || a === "back") return;
				if (a.startsWith("focus")) {
					const ok = await tmux.focusTab(tab.windowId);
					notifyQuiet(ctx, ok ? `switched to ${tab.label}` : "tmux select-window failed", ok ? "info" : "error");
				} else if (a.startsWith("detach")) {
					registry.remove(tab.windowId);
					notifyQuiet(ctx, `detached ${tab.label} — it is unmanaged again (focus still works)`, "info");
				}
				return;
			}

			const action = await ctx.ui.select(`Tab ${tab.label}`, [
				"focus — switch this window to it",
				"swap — trade places with it (current work keeps running)",
				"close — /quit the tab, then remove the window",
				"back",
			]);
			if (!action || action === "back") return;

						if (action.startsWith("focus")) {
				const ok = await tmux.focusTab(tab.windowId);
				notifyQuiet(ctx, ok ? `switched to ${tab.label}` : "tmux select-window failed", ok ? "info" : "error");
			} else if (action.startsWith("swap")) {
				const self =
					(selfId ? alive.find((w) => w.windowId === selfId) : undefined) ??
					alive.find((w) => w.active);
				if (!self) {
					notifyQuiet(ctx, "cannot find the current window for swap", "error");
					return;
				}
				const ok = await tmux.swapTabs(self.windowId, tab.windowId);
				notifyQuiet(ctx, ok ? `swapped with ${tab.label}` : "tmux swap-window failed", ok ? "info" : "error");
			} else if (action.startsWith("close")) {
				// Graceful: ask pi to quit itself; fall back to kill-window.
				// Registry cleanup happens on the next reconcile (dead window drop).
				const sent = await tmux.sendText(tab.windowId, "/quit");
				if (sent) {
					notifyQuiet(ctx, `asked ${tab.label} to quit`, "info");
				} else {
					const killed = await tmux.killTab(tab.windowId);
					if (killed) registry.remove(tab.windowId);
					notifyQuiet(ctx, killed ? `closed ${tab.label}` : "failed to close tab", killed ? "info" : "error");
				}
			}
		},
	});

	// P10 /attach：用户显式授权把 unmanaged 窗口纳入控制面（DESIGN-final §7 Phase 10）。
	// 只注册为用户命令——agent 无权 attach（默认只读原则，防 steer 他人会话越权）。
	pi.registerCommand("attach", {
		description: "Authorize steer/abort control of a manually-opened (unmanaged) pi window: /attach <windowId>; no argument lists attachable windows",
		handler: async (args, ctx) => {
			if (!insideTmux()) {
				notifyQuiet(ctx, tmuxUnavailableMessage(), "error");
				return;
			}
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			const selfId = await tmux.currentWindowId();
			const attachable = unmanagedPiWindows(alive, tabs.map((t) => t.windowId), selfId);
			const raw = (args ?? "").trim();
			if (!raw) {
				notifyQuiet(
					ctx,
					attachable.length
						? `Attachable unmanaged pi windows: ${attachable
								.map((w) => `${w.windowId} ${w.name} (${w.currentPath})`)
								.join(";  ")} — run /attach <windowId>`
						: "No attachable unmanaged pi windows (every pi window is already managed).",
					"info",
				);
				return;
			}
			const windowId = raw.startsWith("@") ? raw : `@${raw}`;
			const target = resolveAttachTarget(alive, tabs.map((t) => t.windowId), selfId, windowId);
			if (!target.ok) {
				notifyQuiet(ctx, target.error, "error");
				return;
			}
			// 认窗：探测 ctl/ 下全部 socket 的 getState 自报 windowId（P10 协议新增字段）。
			// 旧版扩展的会话不自报 windowId → 探测不中，如实报错。
			const socketIds = (() => {
				try {
					return readdirSync(ctlDir(resolveStateRoot()))
						.filter((f) => f.endsWith(".sock"))
						.map((f) => f.replace(/\.sock$/, ""))
						.filter((id) => id !== mySessionId);
			} catch {
					return [];
			}
			})();
			const probes = await Promise.all(
				socketIds.map(async (id): Promise<SocketProbe> => {
					try {
						const resp = await callCtl(ctlSocketPath(id), { type: "getState" }, 400);
						const w = resp.success ? String(resp.data?.windowId ?? "") : "";
						return { sessionId: id, live: resp.success, ...(w ? { windowId: w } : {}) };
					} catch {
						return { sessionId: id, live: false };
				}
				}),
			);
			const sessionId = matchWindowProbe(probes, windowId);
			if (!sessionId) {
				notifyQuiet(
					ctx,
					`no live pi control plane claims window ${windowId}: the session there is either not running pi, running an older extension (restart it to get /attach support), or not answering. Nothing was attached.`,
					"error",
			);
				return;
			}
			// sessionFile 尽力定位（供 tab_history；定位不到也能 steer/abort）
			let sessionFile: string | undefined;
			try {
				sessionFile = locateSessionFile(sessionId, sessionsRootFor("")) ?? undefined;
			} catch {
				sessionFile = undefined;
			}
			const record = buildAttachedRecord(target.window, sessionId, sessionFile, new Date().toISOString());
			registry.upsert(record);
			notifyQuiet(
					ctx,
				`attached ${record.label} (${windowId}, session ${sessionId.slice(0, 8)}) — tab_steer/tab_abort/tab_history now work on it; swap/close stay manual (/tabs: focus or detach).`,
				"info",
			);
		},
	});

	pi.registerCommand("handoff", {
		description:
			"Foreground switch with a handoff brief: /handoff <label|project|windowId>; /handoff back — mechanical receipt after returning",
		handler: async (args, ctx) => {
			if (!insideTmux()) {
				notifyQuiet(ctx, tmuxUnavailableMessage(), "error");
				return;
			}
			if (!mySessionId) {
				notifyQuiet(ctx, "session not started yet; retry in a moment", "error");
				return;
			}
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			const raw = (args ?? "").trim();

			if (raw === "" || raw === "back") {
				const receipt = handoffReceipt(tabs);
				if (receipt.ok) notifyQuiet(ctx, receipt.text, "info");
				else notifyQuiet(ctx, `no receipt: ${receipt.error}`, "warning");
				return;
			}

			const cands: HandoffCandidate[] = tabs.map((t) => ({
				windowId: t.windowId,
				label: t.label,
				project: t.project,
				...(t.manual ? { manual: true } : {}),
				...(t.type ? { type: t.type } : {}),
			}));
			const res = resolveHandoffTarget(cands, raw);
			let chosen: HandoffCandidate;
			if (res.ok) {
				chosen = res.tab;
			} else {
				if (!ctx.hasUI || res.candidates.length === 0) {
					notifyQuiet(
						ctx,
					`${res.error}. Tabs: ${candidateLines(res.candidates.length ? res.candidates : cands).join(";  ") || "none"}`,
					"error",
					);
					return;
				}
				const opts = [...candidateLines(res.candidates), "cancel"];
				const pick = await ctx.ui.select(`Handoff — ${res.error}; pick the tab:`, opts);
				if (!pick || pick === "cancel") return;
				const idx = opts.indexOf(pick);
				chosen = res.candidates[idx];
				if (!chosen) return;
			}
			const tab = tabs.find((t) => t.windowId === chosen.windowId)!;

			const facts = handoffFactsFor(tab);
			if ("error" in facts) {
				notifyQuiet(ctx, facts.error, "error");
				return;
			}
			let userNotes: string | undefined;
			if (ctx.hasUI) {
				// 最小必要：预览机械骨架，用户确认或先补一段偏好/约束再发。
				const preview = buildHandoffBrief(facts);
				notifyQuiet(ctx, `Handoff brief preview for ${tab.label}:\n\n${preview}`, "info");
				const act = await ctx.ui.select(`Hand off to ${tab.label}?`, [
					"send & swap — deliver this brief and trade window slots",
					"add user notes first — one input, then send & swap",
					"cancel",
				]);
				if (!act || act === "cancel") return;
				if (act.startsWith("add")) {
					const notes = await ctx.ui.input("User notes (recent preferences/constraints for this task)");
					if (notes === undefined) return;
					userNotes = notes.trim() || undefined;
				}
			}
			const outcome = await performHandoff(tab, userNotes);
			notifyQuiet(ctx, outcome.ok ? outcome.message : `Error: ${outcome.error}`, outcome.ok ? "info" : "error");
		},
	});

	pi.registerCommand("switch-project", {
		description:
			"Open a project (or another session of this project) in a new background tab — bare: nothing is injected (interactive picker when no argument)",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const target = parts[0];

			if (!target) {
				if (!ctx.hasUI) {
					notifyQuiet(ctx, 
						"Usage: /switch-project <absolute-path> [name] (a picker is available in interactive mode)",
						"warning",
					);
					return;
				}
				const sessions = await listSessions(ctx.cwd);
				const adoptable = sessions.slice(0, 8);
				const options = [
					...adoptable.map(
						(s) => `adopt — ${s.name ?? "(unnamed)"}: ${(s.firstMessage ?? "").slice(0, 60)}`,
					),
					"clean — new tab in another project",
					"cancel",
				];
				const picked = await ctx.ui.select("Open in a new tab…", options);
				if (!picked || picked === "cancel") return;
				if (picked.startsWith("adopt")) {
					const pickedFile = adoptable[options.indexOf(picked)]?.file;
					if (!pickedFile) return;
					await manualOpen(ctx, ctx.cwd, pickedFile, parts[1]);
				} else {
					const path = await ctx.ui.input("Absolute path of the target project");
					if (path === undefined || path.trim() === "") return;
					await manualOpen(ctx, path.trim());
				}
				return;
			}

			await manualOpen(ctx, target, undefined, parts[1]);
		},
	});

	/** Shared in-place switch: migrate session, then switchSession (command ctx only). */
	async function doSwitchHere(ctx: ExtensionCommandContext, target: string): Promise<void> {
		if (target === ctx.cwd) {
			notifyQuiet(ctx, "Already in that project", "info");
			return;
		}
		try {
			realpathSync(target);
		} catch {
			notifyQuiet(ctx, `Target directory does not exist: ${target}`, "error");
			return;
		}
		const sessionFile =
			ctx.sessionManager.getSessionFile() ?? mySessionFile ?? undefined;
		const invalid = validateSwitchInput(target, sessionFile);
		if (invalid) {
			notifyQuiet(ctx, invalid.error, "error");
			return;
		}
		await ctx.waitForIdle();
		const migrated = migrateSessionFile(sessionFile as string, target);
		if (!migrated.ok) {
			notifyQuiet(ctx, `Migration failed: ${migrated.error}`, "error");
			return;
		}
		const result = await ctx.switchSession(migrated.newPath, {
			withSession: async (replacementCtx) => {
				replacementCtx.ui.notify?.(
					`Session moved to ${target}; switched in place`,
					"info",
				);
			},
		});
		if (result.cancelled) {
			notifyQuiet(ctx, "Switch cancelled by an extension", "warning");
		}
	}

	pi.registerCommand("migrate-sessions", {
		description:
			"Move session history files into a target project's session dir (fixes headers + fork links). Usage: /migrate-sessions <target> [source...] [--session <id>] [--dry-run]",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const flags: string[] = [];
			const rest: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				if (tokens[i] === "--dry-run") flags.push("--dry-run");
				else if (tokens[i] === "--session") flags.push(`--session ${tokens[++i] ?? ""}`);
				else rest.push(tokens[i]);
			}
			const [target, ...sources] = rest;
			if (!target) {
				notifyQuiet(ctx, 
					"Usage: /migrate-sessions <target> [source...] [--session <id>] [--dry-run]",
					"warning",
				);
				return;
			}
			let onlyFile: string | undefined;
			const sessionFlag = flags.find((f) => f.startsWith("--session"));
			if (sessionFlag) {
				const sid = sessionFlag.split(" ")[1] ?? "";
				const hit = locateSessionFile(sid, sessionsRootFor(mySessionFile));
				if (!hit) {
					notifyQuiet(ctx, `No session file found for id ${sid}`, "error");
					return;
				}
				onlyFile = hit.split("/").pop();
			}
			const out = runMigrate({
				targetProject: target,
				sources,
				activeSessionFile: mySessionFile || undefined,
				onlyFile,
				dryRun: flags.includes("--dry-run"),
			});
			notifyQuiet(ctx, out, "info");
		},
	});

	pi.registerCommand("switch-here", {
		description:
			"Move the current session to another project and switch to it in place (same process, same tmux pane — layout-preserving)",
		handler: async (args, ctx) => {
			const target = args.trim().split(/\s+/)[0];
			if (!target) {
				notifyQuiet(ctx, "Usage: /switch-here <absolute-project-path>", "warning");
				return;
			}
			await doSwitchHere(ctx, target);
		},
	});

	/**
	 * Manual open: validate + spawn a bare tab (clean or adopt). No briefing,
	 * no contract, no breadcrumbs — the user is present and types the task
	 * after switching focus.
	 */
	async function manualOpen(
		ctx: CommandCtx,
		target: string,
		adoptFile?: string,
		name?: string,
	) {
		const dirInfo = requireDirInfo(target);
		const check = checkTargetPath({
			path: target,
			existsAsDir: dirInfo.existsAsDir,
			dirEntries: dirInfo.dirEntries,
			currentCwd: ctx.cwd,
		});
		if (!check.ok) {
			notifyQuiet(ctx, check.error, "error");
			return;
		}

		const plan: DispatchPlan = {
			mode: adoptFile ? "adopt" : "clean",
			targetCwd: target,
			...(adoptFile ? { adoptFile } : {}),
			...(name ? { name } : {}),
		};

		const outcome = await runDispatch(
			plan,
			{
				cwd: ctx.cwd,
				sessionId: ctx.sessionManager.getSessionId(),
				file: ctx.sessionManager.getSessionFile(),
			},
			{ manual: true },
		);
		if (outcome.ok) {
			notifyQuiet(ctx, `${outcome.message} — use /tabs to switch to it`, "info");
		} else {
			notifyQuiet(ctx, `open failed: ${outcome.message}`, "error");
		}
	}

	pi.registerCommand("return-project", {
		description: "Retired (补录十三: delivery is automatic at turn end). Only --close (self-quit) still works",
		handler: async (args, ctx) => {
			const close = args.trim().split(/\s+/).includes("--close");
			// 补录十三④：手动回报退役——投递是扩展的机械职责（settle 自动投递），
			// 本命令只留 --close 的显式退出通道。输入框也不再打扰用户。
			notifyQuiet(
				ctx,
				'return-project is retired: ending your turn is the delivery (optionally with a final line "kind: 结论|提问|中间叙述"). Nothing was mailed here.',
				"info",
			);
			if (close) {
				// Graceful self-shutdown: /quit via our own pane.
				const pane = process.env.TMUX_PANE;
			if (!pane) {
					notifyQuiet(ctx, "not inside a tmux pane; close the window manually", "warning");
					return;
				}
				const sent = await tmux.sendText(pane, "/quit");
				if (!sent) notifyQuiet(ctx, "could not send /quit to this pane; close the window manually", "warning");
			}
		},
	});

	pi.registerCommand("sessions", {
		description: "List persisted sessions of a project directory",
		handler: async (args, ctx) => {
			const target = args.trim() || ctx.cwd;
			const sessions = await listSessions(target);
			if (sessions.length === 0) {
				notifyQuiet(ctx, `No sessions under ${target}`, "info");
				return;
			}
			for (const s of sessions) {
				notifyQuiet(ctx, 
					`${s.name ? `${s.name} — ` : ""}${s.firstMessage} (${s.messageCount} msgs, ${s.modified})`,
					"info",
				);
			}
		},
	});
}
