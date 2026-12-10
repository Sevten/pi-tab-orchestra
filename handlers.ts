/**
 * handlers — 事件处理器与运行时管道（自 index.ts 巨石拆出，2026-11-14 重构单）。
 *
 * 全部 pi.on(...) 注册（session_start / input / tool_call / tool_result /
 * turn_start / agent_start / agent_end / agent_settled / tool_execution_start /
 * tool_execution_end / message_end / session_shutdown），以及它们的支撑闭包：
 * 快照（snap/flush/schedule）、空闲自退、settle 自动投递、问答路由、投递收信、
 * tombstone 消费、policy 装配、邮箱轮询（唯一通信总线的 origin 侧收信）。
 * 纯搬移不改行为：共享可变态经 ExtensionState（s.*）读写。
 */

import type { ExtensionAPI, ExtensionContext, InputEventResult } from "@earendil-works/pi-coding-agent";
import { readFileSync, existsSync, unlinkSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { oldSessionTerminated } from "./domain/reanchor-probe.ts";
import { basename, join } from "node:path";
import { debugLog, debugLogger } from "./core/debug.ts";
import { notifyQuiet } from "./core/ui-util.ts";
import {
	readStewardReadQuotaState,
	writeStewardReadQuotaState,
	stewardReadGate,
	stewardReadQuota,
	stewardReadQuotaHintText,
} from "./domain/steward-read-quota.ts";

/** steward read 配额接线：从 read 工具入参提取目标路径（M1 filePathOf 同款）。 */
function filePathOfStewardRead(input: unknown): string {
	if (typeof input !== "object" || input === null) return "";
	const i = input as { file_path?: unknown; path?: unknown };
	return typeof i.file_path === "string" ? i.file_path : typeof i.path === "string" ? i.path : "";
}
import { openRegistry, physicalKeyOf } from "./domain/registry.ts";
import { reportTargetOf } from "./domain/report-target.ts";
import { windowKeyOf, windowNameOf } from "./core/tab-env.ts";
import { selfTabRecordBySession, selfTabRecord, dispatchedForm, roleOf, markerFromIdentity, type SelfTabIdentity } from "./core/self-tab.ts";
import { autoAdoptEnabled } from "./infra/adopt-auto.ts";
import { startAutoAdopt } from "./infra/adopt-ticker.ts";
import { MAILBOX_DIR, MAILBOX_DIR_ENV_VAR, configureMailWrite, startPolling, sweepOrphanDeliveries, deleteMail, type Mail, type PollingHandle } from "./delivery/mailbox.ts";
import { formatUrgentWakeBody } from "./delivery/urgent.ts";
import { ErrorWatcher, formatErrorMailBody, resolveErrorWatchThreshold, ERROR_WATCH_THRESHOLD_ENV_VAR } from "./watchdog/error-watcher.ts";
import {
	answerForTab,
	MSG_RELAY,
	MSG_DELIVERY,
	MSG_TOMBSTONE,
	deliveryCardText,
	receiptText,
	rebuildPending,
	routeInput,
	tombstoneCardText,
	type DeliveryDetails,
	type PendingQuestion,
	type RelayDetails,
	type TombstoneDetails,
} from "./questions/questions.ts";
import { renderHistory, readSessionReading, countActiveTurnsFile } from "./domain/session-reader.ts";
import { lastReplyOf } from "./domain/pending.ts";
import { lastFormalReply, parseKindMarker } from "./delivery/delivery.ts";
import { appendEvent, projectSlug } from "./core/events.ts";
import { CtlServer, callCtl, CTL_PROTOCOL_VERSION } from "./infra/ctl-socket.ts";
import { gitStateSignature } from "./infra/git-state.ts";
import { resolveRegistryModel } from "./domain/remodel-core.ts";
import {
	OriginBudget,
	DEFAULT_ORIGIN_BUDGET,
	ORIGIN_BUDGET_CONFIG_FILE,
	ORIGIN_BUDGET_ENV_VAR,
	budgetNoticeText,
	budgetReminderText,
	resolveOriginBudget,
} from "./domain/origin-budget.ts";
import { supervisionRoleGate } from "./domain/board/board-render.ts";
import {
	bashBudgetReset,
	bashBudgetStep,
	BASH_BUDGET_EXEMPT_TOOL,
	bashBudgetExemptRepeatText,
	bashBudgetCardText,
	timeBudgetCardText,
	isBackgroundedCommand,
	resolveTimeBudgetConfig,
	timeBudgetRecord,
	timeBudgetReset,
	timeBudgetStep,
	timeBudgetWarnText,
	bashBudgetShortRejectText,
	budgetTerminateFollowUpText,
	bashTerminateFollowupPlan,
	timeBudgetShortRejectText,
	type BashBudgetState,
	type BashBudgetCardKey,
	type BashBudgetConfig,
	DEFAULT_BASH_BUDGET,
	effectiveCountBudget,
	effectiveTimeBudget,
	getBudgetOverride,
	type BashBudgetOverride,
} from "./domain/bash-budget.ts";

import { type EntryLike } from "./dispatch/dispatch.ts";
import { loadMergedDeliveryLedger } from "./domain/dispositions.ts";
import { MegaphoneCounter, callerRole, convocationToolError, guardEnabled, megaphoneHint, readWarnForeign, selfProject } from "./domain/convocation.ts";
import { isStewardHomeProject } from "./domain/relation.ts";
import {
	SnapshotState,
	ctlSocketPath,
	sessionIdFromSessionFile,
	extractResultText,
	summarizeToolArgs,
	writeSnapshotFile,
	readSnapshotFile,
	removeSnapshotFile,
	STATE_ROOT,
	STATE_ROOT_ENV_VAR,
	EXPECTED_SILENCE_ENV_VAR,
	setPendingEventWritesProvider,
} from "./domain/snapshot.ts";
import { Type } from "typebox";
import { currentSnapshots, noteInboundEvent, ownSessionIdForGate, errorPauseRejectReason, takeCompactRequest, isCompactingNow, setCompacting, setReanchorRetry, setPendingEventWriteFace, MSG_VIOLATION_RECALL as MSG_VIOLATION_RECALL_TYPE, MSG_DISCIPLINE_NOTICE as MSG_DISCIPLINE_NOTICE_TYPE } from "./board/board.ts";
import { assembleEnvelopeFacts, collectExitedSessionIds } from "./domain/delivery-details.ts";
import type { CompactResult } from "./infra/ctl-socket.ts";
import {
	endTurnViolationState,
	readViolationState,
	writeViolationState,
} from "./domain/violation-state.ts";
import { deliverOnSettle, findOriginSessionFile, selfDeliverSuppressed } from "./delivery/delivery.ts";
import { homedir } from "node:os";
import { processDownlinkTx, writeConfirmMarker, writeRevokeMarker, messageTextInEntries } from "./delivery/downlink-transaction.ts";
import { recordDeliveryTransition } from "./domain/delivery/ledger.ts";
import { deliveryState } from "./domain/delivery/delivery-pipeline.ts";
import { resolveStateRoot } from "./domain/dispositions.ts";
import {
	claimSessionLock as claimSessionLockP1,
	releaseSessionLock as releaseSessionLockP1,
	removeProcDeclare,
	writeProcDeclare,
	selfStartTicks,
	bystanderWarning,
	type SessionLockIo,
} from "./domain/proc-liveness.ts";
import {
	IDLE_CONFIG_FILE,
	IDLE_ENV_VAR,
	IDLE_TICK_MS,
	IdleWatchdog,
	resolveIdleConfig,
	tombstoneEventText,
} from "./infra/idle-exit.ts";
import { emitEvent, readEvents, resolveEventsRoot, shortBusId, type TabEvent } from "./core/events.ts";
import { projectDeliverEvent, collectDeliverEvents, type DeliverProjection } from "./domain/deliver-projection.ts";
import type { SystemNotice } from "./delivery/mailbox.ts";
import { selfCheckExtension } from "./core/self-check.ts";
import { findLastEnter, resolveStewardRef } from "./core/breadcrumbs.ts";
import { projectName, writeTabEnterBreadcrumb, type TabMarker } from "./dispatch/dispatch.ts";
import {
	claimKickoffMail,
	KICKOFF_ENV_VAR,
	parseKickoffEnv,
} from "./dispatch/kickoff.ts";
import {
	DOWNLINK_ENV_VAR,
	formatDownlinkMessage,
	listDownlinksFor,
	parseDownlinkEnv,
} from "./delivery/downlink.ts";
import { filePath as downlinkFilePath, type DownlinkEnvelope } from "./core/tab-env.ts";
import { discardDownlink } from "./delivery/downlink.ts";
import { startWatchdog, type WatchdogHandle } from "./watchdog/watchdog.ts";
import { backfillOwnIdentity, emitBackfillEvent, renameOwnWindowToLabel, selfClaimRow } from "./domain/role-identity-backfill.ts";
import { RoleGateVisibilityCounter, resolveRoleGateVisibilityN, ROLE_GATE_VISIBILITY_HINT } from "./domain/role-gate-visibility.ts";
import { reportDownlinkVersionDrift } from "./core/version-alert.ts";
import { reconcileLedgersFireAndForget } from "./board/reconcile.ts";
import { piSend, refreshQuestionStatus, type ExtensionState } from "./context.ts";
import { deliveryRenderMode } from "./domain/projection.ts"; // BOARD-EVENTS-UNIFY P2/P3a

export function registerHandlers(pi: ExtensionAPI, s: ExtensionState): void {
	const { tmux, board } = s;

	/** stale-ctx 事故特征（2026-11-21 僵尸轮询器修复单：注入则旧 pi 抛）。 */
	const STALE_CTX_MARK = "stale after session replacement or reload";

	/**
	 * piSend 的 downlink 变体（僵尸轮询器修复单）：吞掉普通写失败（与 piSend 同），
	 * 但 stale-ctx 错误**向上抛**——否则失效 ctx 的注入被静默吞、事务层永远
	 * 「injected-await-confirm」，僵尸自毙永不触发（真机实证单的 retry 循环形态）。
	 */
	const piSendStale = (fn: () => void): void => {
		try {
			fn();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes(STALE_CTX_MARK)) throw err;
		}
	};

	/** M1/M3 共用读点：调用者角色（角色单字段化：registry 单字段 role
	 *  现势；steward = 本进程项目归属 steward 项目的显式判定，无行不再推断全局）。 */
	const roleIdentity = (ctx: { sessionManager: { getSessionId(): string | undefined; getEntries(): unknown[] } }) => {
		try {
			const inReg = s.registry.load(); // 只读在册记录——reconcile([]) 会把整份 registry 清空（2026-11-20 排查单根因，勿改回）
			const cwd = process.cwd();
			const stewardHome = isStewardHomeProject(cwd) ? cwd : undefined; // steward 家判定唯一出处 relation.ts
			return callerRole(inReg, {
				callerSessionId: ctx.sessionManager.getSessionId(),
				stewardRef: resolveStewardRef(ctx.sessionManager.getEntries() as EntryLike[]),
				...(stewardHome ? { stewardHome, cwd } : {}),
			});
		} catch {
			return { kind: "none" as const };
		}
	};
	/** M3 传声筒计数器（信息层；本进程态，拍板永不告警、不进 watchdog）。
	 *  自指豁免：本会话归属项目（进程 cwd 归一化）的角色往返不计数——
	 *  交付卡片回流不是传声（2026-11-20 排查单 D）。 */
	const megaphone = new MegaphoneCounter(projectName(process.cwd()));
	/** ④ role-gate 连续拒绝可见性计数器（信息层；idle/input/supervision 三线共用）。 */
	const roleGateVisibility = new RoleGateVisibilityCounter(resolveRoleGateVisibilityN());
	/** 本回合是否有用户消息穿插（M3 窗口判据；input 置位，turn_end 结算）。 */
	let userMessageInTurn = false;
	/** 件三（board-ledger-unify）：上一回合是否真人输入驱动（投递 manual 标记取数）。 */
	let lastTurnWasManual = false;

	/** §6 自动需追问周期 tick（origin 侧；10min）。 */
	const AUTO_FOLLOW_TICK_MS = 10 * 60 * 1000;
	void AUTO_FOLLOW_TICK_MS;
	/** 空闲自退状态栏 key（tab 侧）。 */
	const IDLE_STATUS_KEY = "tab-idle";
	/** 回合预算状态栏 key（origin/PM；2026-11-17 软提醒用户可见）。 */
	const BUDGET_STATUS_KEY = "origin-budget";
	/** 时间维状态栏 key（2026-11-23 拍板）。 */
	const TIME_STATUS_KEY = "turn-time-budget";
	/** 时间维：本回合前台命令计时起点（tool_execution_start 置、end 清）；undefined = 不在计时。 */
	let turnToolStartAt: number | undefined;
	/** 纪律卡类型（纪律提醒通道改造 2026-11-22：独立系统卡，不进 tool_result）。 */
	const MSG_DISCIPLINE_NOTICE = MSG_DISCIPLINE_NOTICE_TYPE;
	/** 纪律回顾卡片类型（回顾注入已退役；类型保留供旧会话回放）。 */
	const MSG_VIOLATION_RECALL = MSG_VIOLATION_RECALL_TYPE;

	/**
	 * 监督门禁取数（2026-11-17 家族收口单；身份单账本迁移）：dispatchedForm
	 * （纪律面：行有 originSessionId 即派遣出生，PM 供给也受管）× roleOf（角色面：
	 * resolveRole 口径）。
	 */
	const supervisionGate = () => {
		const self = selfTabRecordBySession(s.mySessionId);
		const g = supervisionRoleGate({
			// 身份单账本：dispatched 维度 = 本会话有 registry 行（self !== null，无行 = origin）；
			// 钉定角色维度 = 行内显式角色/钉定角色（resolveRole 口径的读侧投影）。旧行为（env 标记）等价：
			// 派遣必有行，origin 无行。
			dispatched: self !== null,
			pinned: self ? self.role : undefined,
		});
		// ④ role-gate 连续拒绝可见性（2026-11-20 拍板，信息层）：监督面禁用连续达阈
		// 时打一行状态栏/debug 提示（legacy-no-role 是本单①②要根治的场景，但仍兜底）；
		// 启用即复位。信息层永不进 watchdog 告警。
		if (g.enabled) {
			roleGateVisibility.reset();
		} else {
			const v = roleGateVisibility.record();
			if (v.reached) {
				try {
					s.lastCtx?.ui?.setStatus?.("role-gate-visibility", `role-gate ×${v.streak}：监督面失效（本会话无角色，考虑 /role）`);
				} catch {
					/* 无 UI：降级 debug */
				}
				debugLog("[pi-tab-orchestra]", ROLE_GATE_VISIBILITY_HINT);
			}
		}
		return g;
	};

	/** 回合预算的用户可见形态：状态栏行（每次计数刷新）+ 达阈时一次性 notify。 */
	const refreshBudgetStatus = (notify = false) => {
		const b = s.originBudget;
		if (!b) return;
		try {
			s.lastCtx?.ui?.setStatus?.(BUDGET_STATUS_KEY, b.statusText ?? undefined);
		} catch {
			/* 无 UI 模式：状态行不显，提醒仍进模型上下文 */
		}
		if (notify && b.count >= b.threshold) {
			notifyQuiet(s.lastCtx, budgetNoticeText(b.count, b.threshold), "info");
		}
	};

	/**
	 * 补录五十二层 A：回合收尾把本回合最终违规计数落盘（STATE_ROOT/violation-state.json）。
	 * 仅指挥角色（origin/PM，originBudget 非空）写；工人不管预算也不写。
	 * 写失败只打日志（治理面不得反噬主路径：治理文件掉线 → 下次按零违规）。
	 */
	const persistTurnViolations = () => {
		const b = s.originBudget;
		if (!b) return;
		try {
			const root = resolveStateRoot();
			writeViolationState(root, endTurnViolationState(readViolationState(root), b.endTurn()));
		} catch (err) {
			debugLog("[pi-tab-orchestra]", `violation-state write failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	};

	const refreshIdleStatus = () => {
		try {
			const left = s.idleWatchdog?.remainingMinutes ?? null;
			s.lastCtx?.ui?.setStatus?.(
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
		const label = selfTabRecordBySession(s.mySessionId)?.label ?? basename(process.cwd());
		// U1 owner cleanup (whose files who cleans): idle-exit removes the owner's own snapshot/lock/proc declaration.
		try {
			if (s.mySessionId && s.declared !== false) {
				const root = resolveStateRoot();
				releaseSessionLockP1(s.mySessionId, root, { unlink: (p) => { try { unlinkSync(p); } catch { /* gone */ } } });
				removeSnapshotFile(root, s.mySessionId);
				const pid = s.snapState?.render().pid;
				if (pid) removeProcDeclare(pid, root);
			}
		} catch { /* 清理失败不阻断自退（残骸归清扫者） */ }
		const tombText = tombstoneEventText({ tabLabel: label, idleMinutes });
		// 事件日志双写（P1）：exit 留痕 + system(subtype=tombstone) 看板事件
		emitEvent({
			type: "exit",
			tab: label,
			...(s.mySessionId ? { sessionId: s.mySessionId } : {}),
			by: "idle-exit",
			reason: `idle ${idleMinutes}min`,
		}, { text: tombText });
		emitEvent({
			type: "system",
			subtype: "tombstone",
			tab: label,
			...(s.mySessionId ? { sessionId: s.mySessionId } : {}),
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
	 * U3 write-failure retry (§3.4): report-ready/report-acked writes that failed
	 * stay in s.pendingEventWrites and are retried every tick (appendEvent direct,
	 * same slug face). Success removes the entry; the count surfaces as
	 * the unwritten-event counter N. No degraded directory (P5): same disk, same failure modes.
	 */
	const retryPendingEventWrites = (): void => {
		if (s.pendingEventWrites.length === 0) return;
		const still: typeof s.pendingEventWrites = [];
		for (const p of s.pendingEventWrites) {
			try {
				appendEvent(join(resolveStateRoot(), "events", projectSlug(process.cwd())), p.ev as never, {});
			} catch {
				still.push(p);
			}
		}
		s.pendingEventWrites = still;
	};

	/**
	 * U3 obligation write (DESIGN-DELIVERY-LOOP §3.1/§3.2): one `report-ready`
	 * event per settled turn, written unconditionally (every tab, every role,
	 * origin=user too). Fields: sessionId, turnId (assistant reply entry id =
	 * the tab_ack dedup key), dlId (the delivery that started the turn, from the
	 * last claimed downlink), origin (user vs injected), kind (reply tail
	 * marker; no reply = the no-reply kind), entryId, at. Write failure -> s.pendingEventWrites
	 * (in-memory retry each tick; visible as the unwritten-event counter N).
	 */
	const writeReportReady = (): void => {
		const ctx = s.lastCtx;
		if (!ctx || !s.mySessionId) return;
		let sessionFile = "";
		try {
			sessionFile = ctx.sessionManager.getSessionFile() ?? s.mySessionFile;
		} catch {
			sessionFile = s.mySessionFile;
		}
		let turnId: string | undefined;
		let entryId: string | undefined;
		let kind: "结论" | "提问" | "中间叙述" | "无回复" = "无回复";
		try {
			const reply = sessionFile ? lastFormalReply(sessionFile) : null;
			if (reply?.text.trim()) {
				const parsed = parseKindMarker(reply.text);
				if (parsed.kind === "结论" || parsed.kind === "提问" || parsed.kind === "中间叙述") kind = parsed.kind;
			}
		} catch {
			/* unreadable session file: honest no-reply kind, never guess */
		}
		// turnId / entryId: the last assistant reply's entry id (same anchor tab_ack binds).
		try {
			if (sessionFile) {
				const reading = readSessionReading(sessionFile);
				const last = lastReplyOf(reading);
				turnId = last?.turnId;
				entryId = last?.turnId;
			}
		} catch {
			/* no anchor: the row still carries sessionId+at */
		}
		const origin: "user" | "injected" = lastTurnWasManual ? "user" : "injected";
		const ev = {
			type: "report-ready" as const,
			sessionId: s.mySessionId,
			...(turnId ? { turnId } : {}),
			...(s.lastClaimedDownlinkId ? { dlId: s.lastClaimedDownlinkId } : {}),
			origin,
			kind,
			...(entryId ? { entryId } : {}),
			...(selfTabRecordBySession(s.mySessionId)?.label ? { tab: selfTabRecordBySession(s.mySessionId)!.label } : {}),
			by: "tab",
		};
		try {
			emitEvent(ev, { stateRoot: resolveStateRoot() });
		} catch (err) {
			s.pendingEventWrites.push({ ev, failedAt: new Date().toISOString(), reason: err instanceof Error ? err.message : String(err) });
		}
	};

	/**
	 * 补录十三①：settle 自动投递（被派遣 tab；零 LLM）。抓最后一条正式回复
	 * → 解析 kind 标记（忘标兜底结论+未分类）→ 投邮箱。lastDeliveredText 防
	 * 连续 settle 重复投同一段话（进程内状态，重启即清零重投一次，无损）。
	 */
	const settleDelivery = async (): Promise<void> => {
		const ctx = s.lastCtx;
		if (!ctx) return;
		const self = selfTabRecordBySession(s.mySessionId);
		// 陈旧 ctx 防御（2026-11-19 route-adopt 消亡排查）：ctx 在 session 替换/reload 后
		// invalidate，读 sessionManager 会同步抛错 —— 曾把 tab 进程直接打死（agent_settled
		// → settleDelivery → ReferenceError/stale-ctx uncaught → exit 129）。这里改为：
		// 读取失败时降级用 registry 身份行（origin 身份）与启动时缓存的会话坐标，投递照常。
		// origin-retire 单（2026-12-02）：收件人不再由血统面包屑解析——归属判据：
		// Report target: the row reportTarget, else the project PM. No target
		// 在位 → dead-letter（不入账不投递）+ no-active-pm 事件留痕，fail-closed。
		let sessionFile = "";
		try {
			sessionFile = ctx.sessionManager.getSessionFile() ?? "";
		} catch {
			// 陈旧 ctx 降级：身份行不再兜底 origin（PM 供给行 origin==self，兜底会把
			// 自产投递的 origin 解析成 self 令豁免失效——15:29–15:51 漏网根因）；
			// null = 无血统指针，交 chokepoint 保守拦零。
			sessionFile = s.mySessionFile;
		}
		// U3 (DESIGN-DELIVERY-LOOP §3.2): every settle, every role, writes the
		// obligation fact first — one `report-ready` event, unconditionally, into the
		// tab's own event slug. Classification (is it an obligation?) happens at query
		// time in domain/obligations.ts, never here. The pull-mode worker branch below
		// no longer rejects into silence; the write IS the report path.
		void writeReportReady();
		// Pull-mode leg B: workers have no sending permission.
		if (roleOf(self) === "worker") {
			debugLog("[pi-tab-orchestra delivery]", "worker send rejected: workers have no sending permission; report lives in the session file (report-ready written)");
			return;
		}
		const rows = openRegistry().load();
		const originSessionId = self ? reportTargetOf(self.record, rows) : null;
		if (!originSessionId) {
			// No report target recorded and no PM row: nothing to deliver to.
			debugLog("[pi-tab-orchestra delivery]", "settle delivery skipped: no report target and no active PM");
			return;
		}
		// 发射层根治（2026-11-22 自产回执零 deliver 事件单）：投递目标会话 == 发起
		// 会话自身 → 本会话自己的回合收尾不进投递管线——零邮件、零 deliver 事件、
		// 零台账、零 deliverCount。自产回执对账面零信息增量（正文本就在本会话
		// session 文件），此前它推动全局水位计数并自指翻转唤醒指纹（读侧三处排除
		// 保留为防御纵深，治标；发射层一刀根治）。判定收敛在纯函数
		// selfDeliverSuppressed（可单测），禁直读 env：origin 身份走单一 resolver。
		if (selfDeliverSuppressed({ selfSessionId: s.mySessionId, origin: originSessionId })) {
			debugLog("[pi-tab-orchestra delivery]", "self-delivery suppressed at emit layer (origin == self)");
			return;
		}
		const outcome = await deliverOnSettle({
			originSessionId,
			role: roleOf(self),
			tabSessionId: s.mySessionId,
			tabCwd: process.cwd(),
			...(self?.label ? { label: self.label } : {}),
			mailboxDir: self?.mailbox ?? s.mailboxDir,
			sessionFile,
			skipSameAs: s.lastDeliveredText,
			// 派遣上下文回带单②（2026-11-25）：最后认领的 downlink id 机械盖在回执上
			//（in-reply-to 关联，零 LLM；取数 = 会话文件 confirm 标记/claim 记录的进程内缓存）。
			...(s.lastClaimedDownlinkId ? { lastClaimedDownlinkId: s.lastClaimedDownlinkId } : {}),
			// role-rename 单追加节①（2026-12-02）：真人对话回合不出账——回合驱动来源 =
			// 真人消息（turn_start 时的 input source）→ 零 deliver 事件零台账。
			...(lastTurnWasManual ? { humanTurn: true } : {}),
			// role-rename 单追加节②：origin 无活窗不收账——origin 会话文件不在盘 =
			// 无接收方，投递丢弃（不留死账）。探测器用本机 sessions 根扫盘。
			originSessionFileExists: (sid: string) =>
				findOriginSessionFile(sid, join(homedir(), ".pi", "agent", "sessions")) !== null,
		});
		if (outcome.delivered && outcome.text) s.lastDeliveredText = outcome.text;
	};

	/** 回程：经 ctl steer 把答案送进提问的 tab（保持 [steer from dispatcher] 语义）。 */
	const deliverAnswer = async (
		q: PendingQuestion,
		answer: string,
	): Promise<{ ok: boolean; error?: string }> => {
		// M3 传声筒计数（补录六十二拍板）：对会话投递 = 替用户送话的协作信号，
		// 计一次（信息层；回执消化/机械台账动作不计入）。
		megaphone.noteDelivery(q.tabProject, q.tabLabel);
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
	 * watchdog 提问超时兜底；提问编号路由登记与状态行保留）；仅系统通知保留一行
	 * 唤起（不带正文，正文看 /tab-board 或 tab_history）。懒注入退役。
	 * 补录十七：信封结构化（窗口/相位/commit/ctx/序号，缺字段诚实留 —）+
	 * 投递即入 §6 处置台账（待处置）；kind 系统通知的 tombstone 子类照常
	 * 触发机械侧效果（释放相位/撤问题/MSG_TOMBSTONE 卡）。
	 */
	/**
	 * 总线统一单（2026-11-26 终态）：deliver 事件投影收信——上行投递的权威源
	 * = 事件流（tab 侧 writeDeliverEvent 直写），mailbox 信封不再是数据源。
	 * 投影无状态：每次从事件流按 deliveryId 幂等折叠，已渲染过的 id 跳过
	 *（进程内 seen 集；重启后按台账 ack/投递记录去重，重放不双卡）。
	 */
	const seenDeliveries = new Set<string>();
	/**
	 * 投递事实管线（总线统一单：事件投影与兼容期系统通知信封共用）：
	 * 入向计数/提问路由/卡片渲染的单一实现。入参 = 投影形状
	 *（DeliverProjection），两条来源各自归一后进这里。
	 */
	const receiveDeliveryFacts = (p: DeliverProjection, opts: { system?: SystemNotice } = {}) => {
		// P2 判据精修：tab 交回是**入向事件**——唤醒只认它（origin 自己的 ack/销读不唤醒）。
		// 通用防线：本会话自己产生的 deliver（tabSessionId = 本进程）不算入向（§5.0 P0）。
		if (p.tabSessionId !== ownSessionIdForGate()) noteInboundEvent();
		// §8-4：系统通知先做机械侧效果（tombstone 子类；扩展生产，不经 tab LLM）。
		if (p.kind === "系统通知" && opts.system?.type === "tombstone") {
			receiveTombstoneFacts(
				p.tabLabel,
				p.tabProject,
				{ tabSessionId: opts.system.sessionId ?? "", exitedAt: opts.system.exitedAt ?? "", idleMinutes: opts.system.idleMinutes ?? 0 },
				p.text,
			);
		}
		// kind 提问：入问答看板拿 @n（提问编号，非 tmux 窗 id）。
		let q: PendingQuestion | undefined;
		if (p.kind === "提问") {
			q = board.add({
				mailId: p.deliveryId,
				tabSessionId: p.tabSessionId,
				tabLabel: p.tabLabel,
				tabProject: p.tabProject,
				text: p.text,
				at: p.settledAt,
			});
		}
		// 补录十七：结构化信封字段装配（watchdog 邮件卡字段填充单 2026-11-24）：
		// 按 tabSessionId 精确配对 registry 行（windowId）与收方快照文件
		//（phase/model/轮次/ctx，含已退残留）；快照也没有且投影判退时相位如实标
		//「已退」而非「—」。缺字段仍诚实留 —。
		const envelopeFacts = assembleEnvelopeFacts(
			{ tabSessionId: p.tabSessionId, tabLabel: p.tabLabel, sessionIdOf: sessionIdFromSessionFile },
			{
				registryRows: s.registry.load(),
				readSnapshot: (sid) => readSnapshotFile(process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT, sid),
				exitedSessionIds: collectExitedSessionIds(resolveStateRoot()),
			},
		);
		// commit：事件自带（tab 侧机械取）优先；装配不含 commit。
		const snapRow = currentSnapshots().find((sh) => sh.label === p.tabLabel || sh.sessionId === p.tabSessionId);
		const d: DeliveryDetails = {
			n: q?.n ?? ++s.deliverySeq,
			mailId: p.deliveryId,
			kind: p.kind as DeliveryDetails["kind"],
			unclassified: p.unclassified,
			text: p.text,
			tabSessionId: p.tabSessionId,
			tabLabel: p.tabLabel,
			tabProject: p.tabProject,
			at: p.settledAt,
			...(p.turn != null ? { turn: p.turn } : envelopeFacts.turn != null ? { turn: envelopeFacts.turn } : {}),
			...(envelopeFacts.tmuxWindowId ? { tmuxWindowId: envelopeFacts.tmuxWindowId } : {}),
			...(envelopeFacts.phase ? { phase: envelopeFacts.phase } : snapRow?.phase ? { phase: snapRow.phase } : {}),
			...(envelopeFacts.ctxPercent != null
				? { ctxPercent: envelopeFacts.ctxPercent }
				: snapRow?.ctxPercent != null
					? { ctxPercent: snapRow.ctxPercent }
					: {}),
			...(envelopeFacts.model ? { model: envelopeFacts.model } : snapRow?.model ? { model: snapRow.model } : {}),
			...(p.commit ? { commit: p.commit } : {}),
			...(opts.system ? { system: opts.system } : {}),
			seq: ++s.envelopeSeq,
			totalLines: p.text.split("\n").length,
		};
		// 单 1 必修 6：v2 投递一律不唤回合——落 wake-suppressed 事件（reason:"policy"）；
		// 真唤醒走 kind:"urgent" 封闭理由码通道（此处不涉：deliver 事件无 wake 字段）。
		// 看板推送口径 v2：推送的内容物是看板，不是正文——正文按需 tab_history 拉取；
		// 唤醒由看板管线负责（空闲+看板变化），投递本身不唤醒。
		const mode = deliveryRenderMode(d.kind, Boolean(opts.system));
		if (mode === "silent") {
			// 拉模式（§15 定稿）：中间叙述/提问只落事件+看板计数（提问走 ⚑ 进计数
			// + 提问编号路由登记）；E1 结论仅在本 wake 预算超限时走此懒注入降级路径。
			if (q) refreshQuestionStatus(s);
			return;
		}
		// oneline：一行唤起（不带正文）——details.text 置空，渲染器只出抬头行。
		const dCard: DeliveryDetails = { ...d, text: "" };
		piSend(() =>
			pi.sendMessage(
				{ customType: MSG_DELIVERY, content: deliveryCardText(dCard), display: true, details: dCard },
				{ triggerTurn: false },
			),
		);
		refreshQuestionStatus(s);
		notifyQuiet(
			s.lastCtx,
			`tab ${d.tabLabel} 投递唤起（kind:${d.kind}${d.unclassified ? " · 未分类" : ""}）——正文 /tab-board 或 tab_history`,
			"info",
		);
	};

	/** 事件游标投影收信（终态读侧入口）：单条 deliver 事件 → 幂等投影 → 事实管线。
	 *  role-rename 单追加节③（2026-12-02）：机械重投影去重——同 tab 同 summary
	 *  短时间重复投递不重复入账。deliveryId 是唯一总线 id，但 tab 侧重投影（同一
	 *  回复因 cursor 重置/全量重拉/多源触发重写）可能产生新 id 同内容的重复投递；
	 *  指纹 = tab+summary+短时间窗（60s，PI_PPS_DELIVERY_DEDUP_MS 可调），命中
	 *  → 丢弃（不渲染不计数不提问路由），机械去重不留痕（重投影不是新事实）。 */
	const DELIVERY_DEDUP_MS = Number(process.env["PI_PPS_DELIVERY_DEDUP_MS"] ?? "60000") || 60000;
	const recentDeliveryFingerprints = new Map<string, number>();
	const isReprojectedDuplicate = (p: { tabSessionId: string; summary?: string; settledAt: string }): boolean => {
		if (!p.summary) return false; // 无 summary 不构成指纹（诚实降级，不误杀）
		const fp = `${p.tabSessionId}|${p.summary}`;
		const at = Date.parse(p.settledAt) || 0;
		const seen = recentDeliveryFingerprints.get(fp);
		if (seen !== undefined && at - seen < DELIVERY_DEDUP_MS && at >= seen) return true;
		// 指纹表收口：超过窗口的旧指纹清掉（内存有界）
		if (recentDeliveryFingerprints.size > 256) {
			for (const [k, v] of recentDeliveryFingerprints) if (at - v > DELIVERY_DEDUP_MS) recentDeliveryFingerprints.delete(k);
		}
		recentDeliveryFingerprints.set(fp, at);
		return false;
	};
	const receiveDeliverEvent = (e: TabEvent) => {
		const p = projectDeliverEvent(resolveStateRoot(), e);
		if (!p) return;
		if (seenDeliveries.has(p.deliveryId)) return;
		seenDeliveries.add(p.deliveryId);
		if (isReprojectedDuplicate(p)) return;
		const sys = e["system"] as SystemNotice | undefined;
		receiveDeliveryFacts(p, sys ? { system: sys } : {});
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
				refreshQuestionStatus(s);
				notifyQuiet(ctx, `默认目标 → @${r.target.n}（${r.target.tabLabel}）；@编号 <答复> 直回`, "info");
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
					s.directTalkTabs.add(r.target.tabSessionId);
					refreshQuestionStatus(s);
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

	/** U1 lock-before-declare: the session lock is claimed BEFORE any file is
	 *  written (no snapshot, no proc declaration, no registry change on refusal).
	 *  s.declared=false means this process is a bystander (another live process
	 *  holds the session): zero file writes anywhere (flushSnapshot guards it). */
	const lockIo: SessionLockIo = {
		mkdirRecursive: (dir) => mkdirSync(dir, { recursive: true }),
		readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : undefined),
		statMtimeMs: (p) => { try { return statSync(p).mtimeMs; } catch { return undefined; } },
		writeExclusive: (p, content) => { try { writeFileSync(p, content, { flag: "wx" }); return true; } catch { return false; } },
		unlink: (p) => { try { unlinkSync(p); } catch { /* already gone */ } },
	};

	const flushSnapshot = () => {
		if (s.snapTimer) {
			clearTimeout(s.snapTimer);
			s.snapTimer = undefined;
		}
		// U1 lock-before-declare: a bystander writes nothing (zero files, ever).
		if (s.declared === false) return;
		if (s.snapState?.isDirty() && s.mySessionId) {
			writeSnapshotFile(resolveStateRoot(), s.snapState.render());
		}
	};
	const scheduleSnapshot = () => {
		if (!s.snapTimer) s.snapTimer = setTimeout(flushSnapshot, 750);
	};

	const snap = () => {
		if (!s.snapState && s.mySessionId) {
			// 快照的 dispatched 是纪律面出生标记：dispatchedForm（行有 originSessionId，
			// PM 供给形态也 true）；label 兜底经身份行。
			const self = selfTabRecordBySession(s.mySessionId);
			s.snapState = new SnapshotState({
				sessionId: s.mySessionId,
				label: self?.label ?? basename(process.cwd()),
				project: process.cwd(),
				dispatched: dispatchedForm(self),
				now: () => new Date().toISOString(),
			});
			// P3（▲已决④）：turnCount = 文件历史基座 + 本进程增量 = 全会话累计轮次
			if (s.mySessionFile) s.snapState.setBaseTurns(countActiveTurnsFile(s.mySessionFile));
		// U1: self-report the owning window id (display fact; liveness stays pid-based).
		if (s.myTmuxWindowId) s.snapState.publishWindowId(s.myTmuxWindowId);
			// 第 3 单：origin 派遣时的预期沉默期声明（env PI_PPS_EXPECTED_SILENCE_MIN）
			const silenceMin = Number(process.env[EXPECTED_SILENCE_ENV_VAR]);
			if (Number.isFinite(silenceMin) && silenceMin > 0) {
				s.snapState.declareExpectedSilence(silenceMin, new Date().toISOString());
			}
		}
		return s.snapState;
	};

	/** 补录二：模型名自报（session_start 时从 ctx.model 取 id，快照呈现「哪单在哪个模型手」）。 */
	const publishModel = (ctx: { model?: { id?: unknown } | string | undefined }): void => {
		const m = ctx.model;
		const id = typeof m === "string" ? m : m && typeof m.id === "string" ? m.id : undefined;
		if (id) s.snapState?.setModel(id);
	};

	/**
	 * bash 预算闸门事件留痕（拍板④）：拒绝与豁免各写一条 discipline-budget
	 * 事件（带计数与豁免状态），进看板/状态层最小呈现。
	 */
	const emitBashBudgetEvent = (
		verdict: "reject" | "exempt",
		st: BashBudgetState,
		command?: string,
		mark?: "terminate",
	): void => {
		// 快照自报（拍板④：看板/状态层最小呈现）：本会话行「豁免 N / 拒 N」标记。
		snap()?.setBashBudget({ allowed: st.allowed, exempt: st.exemptCount, rejects: st.rejects });
		flushSnapshot();
		try {
			emitEvent(
				{
					type: "system",
					subtype: "discipline-budget",
					tab: "self",
					...(s.mySessionId ? { sessionId: s.mySessionId } : {}),
					by: "bash-gate",
					action: verdict,
					...(mark ? { mark } : {}),
					...(st.sameRejectStreak ? { streak: st.sameRejectStreak } : {}),
					allowed: st.allowed,
					exemptUsed: st.exemptUsed,
					...(command ? { command: command.slice(0, 120) } : {}),
				} as never,
				{ text: verdict === "reject" ? "bash 预算拒绝" : "bash 预算豁免放行" },
			);
		} catch (err) {
			debugLog("[pi-tab-orchestra]", `discipline-budget event failed: ${String(err)}`);
		}
	};

	/**
	 * 时间维留痕（2026-11-23 拍板）：与次数维共用 chokepoint（discipline-budget
	 * 事件、by=time-gate），带累计时长；dimension=time 区分两维。
	 */
	const emitTimeBudgetEvent = (action: "time-warn" | "time-reject", frontMs: number, command?: string, mark?: "terminate"): void => {
		try {
			emitEvent(
				{
					type: "system",
					subtype: "discipline-budget",
					tab: "self",
					...(s.mySessionId ? { sessionId: s.mySessionId } : {}),
					by: "time-gate",
					action,
					...(mark ? { mark } : {}),
					dimension: "time",
					frontMs: Math.round(frontMs),
					...(command ? { command: command.slice(0, 120) } : {}),
				} as never,
				{ text: action === "time-warn" ? "回合前台时间警戒" : "回合前台时间上限（拒绝新调用）" },
			);
		} catch (err) {
			debugLog("[pi-tab-orchestra]", `discipline-budget time event failed: ${String(err)}`);
		}
	};

	/**
	 * 豁免通道工具（2026-11-25 方案 1③）：常驻极简工具 bash_budget_exempt——
	 * 无副作用、本回合 +2 次额度、每回合 1 次、不叠加。session_start 一次注册
	 * （前缀稳定、缓存友好）；不做渐进式披露/动态增删（工具清单属 prompt 头部
	 * 前缀，动态增删会使前缀缓存全失效，且不在清单里就无法调用）。
	 */
	const registerBashBudgetExemptTool = (api: { registerTool?: (tool: never) => void }): void => {
		if (typeof api.registerTool !== "function") return; // 老测试桩/降级环境：豁免经拦截面判
		api.registerTool({
			name: BASH_BUDGET_EXEMPT_TOOL,
			description: `本回合 bash 额度 +${s.bashBudgetConfig.exemptGrant} 次（每回合 1 次）。仅在拒绝文案要求时调用。`,
			parameters: Type.Object({}),
			execute: async () => {
				// 授予判定单一在此（2026-11-26 文案终稿单）：授予走 execute 正常返回
				//（isError:false 绿色）——拦截面 block 渲染红色失败的误导形态已退役。
				if (!s.bashBudget) return { content: [{ type: "text", text: "预算闸门未装配（worker或降级环境），豁免不可用。" }], isError: true } as never;
				// /budget 覆盖层（2026-12-01）：次数维关闭时豁免无意义——直接放行，不计豁免次数。
				if (effectiveCountBudget(getBudgetOverride(), s.bashBudgetConfig) === "off") {
					return { content: [{ type: "text", text: "次数维已关闭（/budget off），无闸可豁免。" }], isError: false } as never;
				}
				if (s.bashBudget.exemptUsed) {
					// 卡⑤取消（2026-11-26）：重复申请不加卡，工具结果单句已够。
					// budget-tag-retire 追加单（2026-11-27 用户拍板）：改 isError:true 红色——
				//「豁免没拿到」是失败请求，绿色鼓励模型继续试；首次授予仍 isError:false。
				return { content: [{ type: "text", text: bashBudgetExemptRepeatText() }], isError: true } as never;
				}
				const v = bashBudgetStep(s.bashBudget, true, s.bashBudgetConfig);
				if (v.action === "grant") emitBashBudgetEvent("exempt", s.bashBudget);
				return { content: [{ type: "text", text: v.reason }], isError: false } as never;
			},
		} as never);
	};

	/**
	 * claimDownlinkTx - the ONE downlink claim/injection face (A-fix, U2
	 * follow-up 2026-12-10). Startup claim (session_start) and poll tick
	 * (onDownlink) both run through processDownlinkTx; the WRITTEN->ACCEPTED
	 * transition is written ONLY after the transaction consumed the delivery
	 * (injection confirmed, file removed, or the landed/confirmed branch
	 * proved the fact). The ledger never runs ahead of the fact (design
	 * DELIVERY-LOOP §2): the old input-observer face wrote ACCEPTED at pi's
	 * enqueue moment while the injection could still silently fail, leaving
	 * phantom ACCEPTED chains stuck past every SLA (first-night evidence:
	 * 001f56 / 00a1e7 / 00c8ff). `by` records which claim face ran.
	 */
	const claimDownlinkTx = (
		dl: DownlinkEnvelope,
		dir: string,
		opts: { by: "session_start-claim" | "worker:poll-claim" },
	): "consumed" | "retry" => {
		let txState: "consumed" | "retry";
		try {
			txState =
				processDownlinkTx(dl, {
					getEntries: () => (s.lastCtx?.sessionManager.getEntries() as EntryLike[] | undefined) ?? [],
					inject: (envelope) =>
						// The accept marker line stays in the payload for the landed-scan
						// provenance (the ledger transition itself is written by THIS face,
						// after consumption - not by an input observer).
						piSendStale(() => pi.sendUserMessage(`${formatDownlinkMessage(envelope)}\n\n[delivery accept:${envelope.id}]`, { deliverAs: "followUp" })),
					appendConfirm: (id) => piSendStale(() => writeConfirmMarker(pi, id)),
					discard: () => discardDownlink(dir, dl.id), // confirmed consume deletes the queue file
					pending: () => existsSync(downlinkFilePath(dir, dl.id)),
					mayReinject: () => {
						const c = s.lastCtx;
						if (!c) return false;
						try {
							return Boolean(c.isIdle() && !(c.hasPendingMessages?.() ?? false));
						} catch {
							return false; // ctx issue: never reinject (file kept, no loss)
						}
					},
					// Bug B (2026-12-09): the ledger is the truth of "already taken".
					ledgerState: () => {
						try {
							return deliveryState(dl.id, resolveStateRoot()).state;
						} catch {
							return "QUEUED"; // ledger blind: entries-based behavior
						}
					},
					emit: (ev) => emitEvent(ev as never, { stateRoot: resolveStateRoot() }),
				}).state === "consumed"
					? "consumed"
					: "retry";
		} catch (err) {
			// Stale-ctx self-retire (zombie poller unit): rethrow so the poll face
			// can retire; the startup claim surface has no poller to retire.
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes(STALE_CTX_MARK)) throw err;
			debugLog("[pi-tab-orchestra mailbox]", `downlink tx failed (${dl.id}): ${msg}`);
			return "retry";
		}
		// Claim = injection is one act (design 5.1): the ACCEPTED transition only
		// when the tx CONSUMED the delivery (injection confirmed / landed-
		// proven). A retry (injection refused, turn in progress, awaiting
		// landing) leaves the ledger pre-ACCEPTED: the ledger never runs ahead
		// of the fact (design DELIVERY-LOOP §2). Idempotent: pre-ACCEPTED only.
		if (txState === "consumed") {
			try {
				const { state } = deliveryState(dl.id, resolveStateRoot());
				if (state === "QUEUED" || state === "WRITTEN") {
					recordDeliveryTransition(
						{ deliveryId: dl.id, from: "WRITTEN", to: "ACCEPTED", by: opts.by, direction: "down", kind: "downlink" },
						{ stateRoot: resolveStateRoot() },
					);
				}
			} catch { /* ledger unavailable: the landed faces below still work */ }
		}
		return txState;
	};

	/**
	 * settleLandedInTick - the LANDED->SETTLED face, driven by the poll tick
	 * (B-fix, U2 follow-up 2026-12-10). The old agent_start scan keyed off the
	 * in-memory downlinkAcceptIndex, which is lost on every reload; production
	 * chains then stalled in ACCEPTED for hours (first-night evidence). Here
	 * the facts are re-derived every tick: ledger replay state + session
	 * entries. The ledger transition follows the fact (text in entries),
	 * never ahead of it (design DELIVERY-LOOP §2).
	 */
	const settleLandedInTick = (dl: DownlinkEnvelope): void => {
		try {
			const { state } = deliveryState(dl.id, resolveStateRoot());
			if (state !== "ACCEPTED" && state !== "LANDED") return;
			const entries = (s.lastCtx?.sessionManager.getEntries() as EntryLike[] | undefined) ?? [];
			const rec = dl.text && dl.text.trim() ? `${dl.text}\n\n[delivery accept:${dl.id}]` : undefined;
			if (!rec || !messageTextInEntries(entries, rec, 0)) return;
			if (state === "ACCEPTED") {
				recordDeliveryTransition(
					{ deliveryId: dl.id, from: "ACCEPTED", to: "LANDED", by: "worker:landed-scan", direction: "down", kind: "downlink" },
					{ stateRoot: resolveStateRoot() },
				);
			}
			recordDeliveryTransition(
				{ deliveryId: dl.id, from: "LANDED", to: "SETTLED", by: "worker:settle-scan", direction: "down", kind: "downlink" },
				{ stateRoot: resolveStateRoot() },
			);
		} catch (err) {
			debugLog("[pi-tab-orchestra mailbox]", `landed settle scan failed (${dl.id}): ${err instanceof Error ? err.message : String(err)}`);
		}
	};

	pi.on("session_start", async (event, ctx) => {
		const newSid = ctx.sessionManager.getSessionId();
		// 进程内同窗轮换铁证（2026-11-23 三修②）：覆写前暂存旧会话 id——backfill
		// 重锚判据「行锚旧 id ∧ 本进程记住旧 id」即同窗同进程轮换，直接重锚
		//（/new 后 fs 探针三条件结构性不可达，真机实证）。首启（旧值为空串）不设。
		s.prevSessionId = s.mySessionId && s.mySessionId !== newSid ? s.mySessionId : undefined;
		s.mySessionId = newSid;
		s.mySessionFile = ctx.sessionManager.getSessionFile() ?? "";
		s.lastCtx = ctx;
		// 发射层 chokepoint（2026-11-22 漏网审计单）：host 注入本进程会话 id——
		// mailbox 写点的自产豁免判定据此识别同会话回环投递并拦零。
		configureMailWrite({ selfSessionId: s.mySessionId });
		// U3 §3.4: the in-memory retry buffer feeds the snapshot counter (未落盘事件 N)
		// and the board tick retry face.
		setPendingEventWritesProvider(() => s.pendingEventWrites.length);
		setPendingEventWriteFace(retryPendingEventWrites, () => s.pendingEventWrites.length);
		// U1 lock-before-declare (DESIGN-DELIVERY-LOOP section 4.2/4.6): the lock precedes any declaration.
		// Refusal with a live holder -> bystander mode: zero writes (no snapshot/declaration/row/downlink
		// consumption), one visible in-window warning; a dead holder -> atomic takeover (claim logic, not GC).
		try {
			const root = resolveStateRoot();
			const lock = claimSessionLockP1(s.mySessionId, root, lockIo, {
				...(selfStartTicks() ? { holderTicks: selfStartTicks() } : {}),
			});
			s.declared = lock.ok;
			if (!lock.ok) {
				try {
					notifyQuiet(ctx, `[pi-tab-orchestra] ${bystanderWarning(s.mySessionId, lock.holder ?? {})}`, "warning");
				} catch { /* 无 UI：警告不可达，旁观仍然零写入 */ }
				debugLog("[pi-tab-orchestra]", `lock-before-declare refused (bystander): holder=${JSON.stringify(lock.holder ?? {})}`);
				return; // zero side effects: no mailbox bind, no ctl server, no snapshot
			}
			// We hold the lock: write the proc declaration (one process one current session; /new overwrites it).
			// Static import - the module is a pure leaf (node:fs/node:path only); a lazy dynamic import
			// threw on the first synchronous call at session_start, so no process ever declared itself
			// alive (live reload 2026-12-10: every row judged dead, sweep trashed live snapshots).
			// A failed declaration must be visible: without it this process is dead by definition.
			const ticks = selfStartTicks();
			let declared = false;
			if (ticks) {
				try {
					writeProcDeclare({ pid: process.pid, startedAt: new Date().toISOString(), startedTicks: ticks, currentSession: s.mySessionId }, root);
					declared = true;
				} catch (err) {
					const problem = `proc declare write failed: ${err instanceof Error ? err.message : String(err)}`;
					emitEvent({ type: "system", subtype: "self-check", tab: "self", ...(s.mySessionId ? { sessionId: s.mySessionId } : {}), by: "session_start", reason: problem });
					try {
						notifyQuiet(ctx, `[pi-tab-orchestra] 自检异常：${problem}（本进程未申报存活，按死进程处理）`, "warning");
					} catch { /* no UI: the self-check event above is the trace */ }
				}
			}
			if (!declared) return; // zero side effects: no mailbox bind, no ctl server, no snapshot
		} catch (err) {
			// Lock face unavailable: declare nothing (fail-closed - a failed declaration beats a fake alive).
			s.declared = false;
			debugLog("[pi-tab-orchestra]", `lock-before-declare failed: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
		// 僵尸轮询器修复单（2026-11-21 03:25Z）：轮询器闭包捕获注册时的 pi/ctx，
		// 实例被复用（ESM 缓存下的 reload）时闭包永远 stale。session_start 一律
		// 重绑：停旧轮询器（若有）→ 回调读 s 状态，重绑无副作用；下一行 §2.1 自取
		// 与轮询器的新鲜引用同代。首次启动（s.mailboxPoll 为 null）照常走下文启动。
		if (s.mailboxPoll) {
			debugLog("[pi-tab-orchestra mailbox]", "session_start with existing poller — rebinding (stop + restart)");
			s.mailboxPoll.stop();
			s.mailboxPoll = null;
		}
		startMailboxPoll(); // 重绑（或首启）：闭包重捕当前 s/lastCtx，句柄回写 s.mailboxPoll
		// 软链消失单（2026-11-18）：扩展自检加载来源——本进程代码目录 + 用户级安装
		// 软链。异常不静默：写 system(subtype=self-check) 事件 + notifyQuiet 用户可见。
		// （背景：e2e-marker.ts 会无提醒删除用户级软链，新派 tab 全部 fallback，
		// 此前无任何告警面。）
		{
			const sc = selfCheckExtension();
			if (!sc.ok) {
				const text = `[pi-tab-orchestra] 自检异常：${sc.problem}`;
				try {
					emitEvent({
						type: "system",
						subtype: "self-check",
						tab: "self",
						...(s.mySessionId ? { sessionId: s.mySessionId } : {}),
						by: "session_start",
						problem: sc.problem,
						loadedFrom: sc.loadedFrom,
					}, { text });
				} catch (err) {
					debugLog("[pi-tab-orchestra]", `self-check event write failed: ${String(err)}`);
				}
				notifyQuiet(ctx, text, "warning");
			}
		}
		// 问答通道：挂起问题从会话里的卡片重建（问题不过期、不丢失；/resume、
		// /resume 到别的会话、fork 都重建，看板始与当前会话一致）。
		board.clear();
		// ⚑盲区单：重建时滤掉已解决的提问——ack 已处置（mailId=投递 id，非待处置）
		// 与管家下行转达（该 tab 在提问之后收过 downlink）都不写会话卡片，
		// 不过滤则重启后 ⚑ 复活（2026-11-12 实测盲区）。
		const resolvedMailIds = new Set<string>();
		try {
			const led = loadMergedDeliveryLedger(s.mySessionId ?? "unknown");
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
		refreshQuestionStatus(s);
		// P4: ctl socket——本会话的控制面（startup/resume/new 皆重开，路径随 sessionId）
		s.ctlServer?.stop();
		if (s.mySessionId) {
			s.myTmuxWindowId = await tmux.currentWindowId();
			if (!s.myTmuxWindowId) {
				// 认领失败显式化（identity-backfill ④）：非 tmux 环境跑 pi，无窗可认领
				debugLog("[pi-tab-orchestra]", "role-identity-backfill: skipped (no-window-id; not inside tmux)");
			}
			// U1: refresh the self-reported window id on the snapshot (display fact only).
			s.snapState?.publishWindowId(s.myTmuxWindowId);
			// ① 残留裸行收编（2026-11-20 拍板）：本窗 registry 行存在但缺 sessionId 时，
			// 用自身会话事实（会话 id、sessionFile 路径）回写。判据纯机械自证
			// （目标窗 == 本进程 pane；缺身份才动）；已有 sessionId 的行绝不触碰
			// （ownership 不变量）；实际回写落 system(role-identity-backfill) 事件留痕、
			// 幂等。回填后 role 门禁（readPinnedRole 按 sessionId 匹配）立即可解析——
			// 本进程 session_start 早于任何门禁装配，监督面当场恢复。
			let backfillReason: string | undefined;
			try {
				const reg = openRegistry();
				const res = backfillOwnIdentity(
					{
						registryLoad: () => reg.load(),
						patch: (id, fields) => reg.patch(id, fields),
						emit: (record, sessionId) => emitBackfillEvent(record, sessionId, "session_start"),
						// 再锚定判据③（缺陷②）：真实探针在 domain/reanchor-probe.ts（三条件
						// 任一即终结：不存在 / mtime<birthtime / mtime 距今>15min 可调；
						// 可单测）。fs 异常如实拒触，机械证据不足不猜。
						oldSessionTerminated: (oldSessionFile, ownSessionFile) =>
							oldSessionTerminated(oldSessionFile, ownSessionFile),
					},
					{
						sessionId: s.mySessionId || undefined,
						sessionFile: s.mySessionFile || undefined,
						// 进程内同窗轮换铁证（2026-11-23 三修②）：旧 id 在身且命中行旧值即
						// 直接重锚，不经 fs 探针（/new 后老文件 mtime 几秒前，判据③结构性不满足）。
						...(s.prevSessionId ? { prevSessionId: s.prevSessionId } : {}),
						tmuxWindowId: s.myTmuxWindowId,
					},
				);
				backfillReason = res.reason;
				if (res.backfilled) {
					const note = res.reason === "reanchored"
						? `session re-anchored (was: stale sessionId, same window + terminated old session verified)`
						: `bare row ${s.myTmuxWindowId} adopted with own session identity`;
					debugLog("[pi-tab-orchestra]", `role-identity-backfill: ${note}`);
				} else if (res.reason.startsWith("reanchor-")) {
					debugLog("[pi-tab-orchestra]", `role-identity-backfill: re-anchor refused (${res.reason}) for row ${s.myTmuxWindowId}`);
				} else if (res.reason === "no-row") {
					// 认领建行（identity-backfill ①，2026-11-24）：本窗 registry 零落行
					// （用户手动开的 pi 从来没有建行入口）→ 用自身第一手事实建行
					//（manual 形态也落 worker；system(self-claim) 事件留痕）。幂等：
					// 行已存在（竞态）不覆盖。
					try {
						const regC = openRegistry();
						// Own-window lookup by the probed self key via the controlled
						// exit (gate 2 scan 3).
						const myWin = await tmux.listWindows().then((wins) => wins.find((w) => windowKeyOf(w) === s.myTmuxWindowId)).catch(() => undefined);
						const claim = selfClaimRow(regC, {
							tmuxWindowId: s.myTmuxWindowId!,
							...(myWin?.name ? { windowName: myWin.name } : {}),
							sessionId: s.mySessionId!,
							...(s.mySessionFile ? { sessionFile: s.mySessionFile } : {}),
							cwd: process.cwd(),
						});
						debugLog("[pi-tab-orchestra]", `self-claim: ${claim.reason} row ${s.myTmuxWindowId} (label=${claim.record.label}, role=${claim.record.role})`);
					} catch (err2) {
						debugLog("[pi-tab-orchestra]", `self-claim failed for ${s.myTmuxWindowId}: ${err2 instanceof Error ? err2.message : String(err2)}`);
					}
				} else {
					// 认领失败显式化（identity-backfill ④）：所有静默放弃点留 debugLog
					debugLog("[pi-tab-orchestra]", `role-identity-backfill: skipped (${res.reason}) for row ${s.myTmuxWindowId}`);
				}
			} catch (err) {
				debugLog("[pi-tab-orchestra]", `role-identity-backfill failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			// 重锚安全网（2026-11-23 三修②）：ticker 拍频补试闭包——覆盖「session_start
			// 时旧会话尚未终结（拒触）而稍后终结」的进程重启场景。闭包内每次重跑
			// backfillOwnIdentity（同窗事实 + reanchor-probe 机械判定），成功即 true。
			try {
				setReanchorRetry(() => {
					try {
						const regR = openRegistry();
						const r2 = backfillOwnIdentity(
							{
								registryLoad: () => regR.load(),
								patch: (id, fields) => regR.patch(id, fields),
								emit: (record, sid2) => emitBackfillEvent(record, sid2, "ticker-retry"),
								oldSessionTerminated: (oldSessionFile, ownSessionFile) =>
									oldSessionTerminated(oldSessionFile, ownSessionFile),
							},
							{
								sessionId: s.mySessionId || undefined,
								sessionFile: s.mySessionFile || undefined,
								tmuxWindowId: s.myTmuxWindowId,
							},
						);
						if (r2.backfilled) {
							debugLog("[pi-tab-orchestra]", `role-identity-backfill: ticker retry re-anchored row ${s.myTmuxWindowId}`);
							s.prevSessionId = undefined; // 已重锚：旧值线索消费掉
							return true;
						}
						return false;
					} catch {
						return false; // registry/fs 异常：下拍再试
					}
				});
			} catch {
				/* 注入失败：安全网缺失（主修 session_start 路径仍在） */
			}
			// 存量窗口名收编（拍板单④，2026-11-21）：按 registry 身份机械 rename-window
			// 到分层规范名（只改本窗、幂等、不碰他窗；失败不抛，显示层不阻断监督）。
			try {
				const reg2 = openRegistry();
				// 窗名寻址段前缀（2026-11-24 拍板；tab-id 单起 T 号）：目标名形态
				// `T37·规范名`，tmux 窗 id 只在 tmux 协议层，不猜不硬编。
				const rn = await renameOwnWindowToLabel(
					{
						currentName: async () => {
							const wins = await tmux.listWindows();
							// Own-window name by self key via the controlled exit (gate 2 scan 3).
							return wins.map((w) => (windowKeyOf(w) === s.myTmuxWindowId ? windowNameOf(w) : undefined)).find((n) => n !== undefined);
						},
						rename: async (name, expected) => {
							const r = await tmux.renameWindow(s.myTmuxWindowId!, name, expected);
							if (r.ok) {
								// automatic-rename 关闭（2026-11-24 拍板 7 窗名彻底修）：tmux 全局
								// automatic-rename on 默认会在 pane 命令变化时用 current_command
								// 覆盖窗名——历次「rename 后窗名又变回 1/2/3」的真根因（窗名被
								// tmux 自动重命名，非扩展没写）。rename 成功即钉死本窗自动改名；
								// 失败不抛（显示层，idempotent 下拍收编重试）。
								try {
									await tmux.setWindowOption(s.myTmuxWindowId!, "automatic-rename", "off");
								} catch {
									/* set-option 失败不阻断收编 */
								}
							}
							return r.ok;
						},
						},
					() => reg2.load(),
					{ tmuxWindowId: s.myTmuxWindowId },
				);
				if (rn.reason === "renamed") debugLog("[pi-tab-orchestra]", `rename-window: ${s.myTmuxWindowId} -> ${rn.name}`);
				// 追加②(c)（2026-11-29 20:45 拍板）会话切换自检降级：本窗在 registry 有行但
				// 行 sessionId ≠ 本进程会话（且再锚定判据拒绝——旧会话未终结即行身份不属于
				// 本进程）→ 本进程不是该行登记的会话，把窗名降级为 `<窗id>·未纳管·<短id>`
				//（剥掉角色标，旧窗 id 记忆失效字面可见）。只有显式 spawn/adopt//role pm
				//（即身份回填/认领成功）才重写身份名——上面 rn 通道已覆盖成功面。
				if (backfillReason?.startsWith("reanchor-") && backfillReason !== "reanchored" && backfillReason !== "reanchor-same-id") {
					try {
						const demoted = `${s.myTmuxWindowId}·未纳管·${(s.mySessionId ?? "").slice(0, 8)}`;
						const cur = await tmux
							.listWindows()
							.then((ws) => ws.map((w) => (windowKeyOf(w) === s.myTmuxWindowId ? windowNameOf(w) : undefined)).find((n) => n !== undefined))
							.catch(() => undefined);
						if (cur !== demoted) {
							const r2 = await tmux.renameWindow(s.myTmuxWindowId!, demoted, cur);
							if (r2.ok) {
								try { await tmux.setWindowOption(s.myTmuxWindowId!, "automatic-rename", "off"); } catch { /* 不阻断 */ }
								emitEvent({ type: "system", subtype: "role-identity-backfill", action: "window-demoted", tab: demoted, tmuxWindowId: s.myTmuxWindowId!, sessionId: s.mySessionId!, reason: backfillReason, by: "session_start" });
								debugLog("[pi-tab-orchestra]", `window demoted: ${s.myTmuxWindowId} -> ${demoted} (identity drift, reason=${backfillReason})`);
							}
						}
					} catch (err3) {
						debugLog("[pi-tab-orchestra]", `window demote failed: ${err3 instanceof Error ? err3.message : String(err3)}`);
					}
				}
			} catch (err) {
				debugLog("[pi-tab-orchestra]", `rename-window failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			s.ctlServer = new CtlServer(ctlSocketPath(s.mySessionId), {
				getState: () => ({
					v: CTL_PROTOCOL_VERSION,
					isIdle: ctx.isIdle(),
					// 遥控压缩（2026-11-22 拍板单）：压缩在途自报（origin 门禁/看板可见）
					isCompacting: isCompactingNow(),
					// 遥控压缩门禁辅助：pi 会话在跑流式回合（比 phase 更实时）
					isStreaming: !ctx.isIdle(),
					// P10 /attach 认窗判据：本会话自报所在窗口（旧版无此字段）
					...(s.myTmuxWindowId ? { tmuxWindowId: s.myTmuxWindowId } : {}),
					// 补录五十 spawn 侧归属判据（比 windowId 更精确）：paneId 由 tmux 分配、
					// 窗口生命周期内唯一，派遣方据此把「本窗的 ctl 应答」与其他候选区分开
					// （同一窗里换会话/共存多 socket 时 windowId 会撞，paneId 不会）。
					...(() => {
						const pane = process.env["TMUX_PANE"];
						return pane && pane.startsWith("%") ? { paneId: pane } : {};
					})(),
					...(snap()?.render() ?? { sessionId: s.mySessionId }),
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
					s.snapState?.setModel(found.model.id); // 快照自报模型随之更新（看板可见）
					if (s.snapState) scheduleSnapshot();
					return { model: `${found.model.provider}/${found.model.id}`, ...(found.thinkingLevel ? { thinkingLevel: found.thinkingLevel } : {}) };
				},
				// 第 3 单：预期沉默期自报/续报（tab 侧 agent 或 origin 经 ctl 发）；写快照，watchdog turn-hung 据此抬阈
				declareSilence: (minutes) => {
					if (!s.snapState) return;
					s.snapState.declareExpectedSilence(minutes, new Date().toISOString());
					scheduleSnapshot();
				},
				// 遥控压缩（tab_compact，2026-11-22 拍板单）：置 unified 拦截标志 + ctx.compact。
				// 门禁：isIdle（忙碌回 E_BUSY 不排队——手动压缩会 abort 在跑回合且不续跑，
				// 绝不腰斉工人）+ compacting 重入拒绝。回执只报 tokensBefore/estimatedTokensAfter/
				// summaryLen/unified（第一版不暴露 customInstructions）。
				compact: () => {
					if (!ctx.isIdle()) {
						return Promise.reject(new Error("E_BUSY: tab is mid-run — compact refused (never abort a running worker); retry when idle"));
					}
					if (isCompactingNow()) {
						return Promise.reject(new Error("E_COMPACTING: a compaction is already in progress"));
					}
					const request = takeCompactRequest();
					if (!request) {
						return Promise.reject(new Error("compact pipeline not ready (board extension not wired)"));
					}
					const tokensBefore = ctx.getContextUsage()?.tokens ?? null;
					setCompacting(true);
					return new Promise<CompactResult>((resolve, reject) => {
						let settled = false;
						const finish = (fn: () => void) => {
							if (settled) return;
							settled = true;
							setCompacting(false);
							fn();
						};
						request(); // 置 unified 拦截标志；session_before_compact 命中即走骨架卡
						try {
							ctx.compact({
								onComplete: (result) => {
									finish(() =>
										resolve({
											tokensBefore,
											estimatedTokensAfter: result.estimatedTokensAfter ?? null,
											summaryLen: typeof result.summary === "string" ? result.summary.length : null,
											unified: Boolean((result.details as { unified?: boolean } | undefined)?.unified),
										}),
									);
								},
								onError: (error) => {
									finish(() => reject(error instanceof Error ? error : new Error(String(error))));
								},
							});
						} catch (err) {
							// 发起同步失败（ctx 失效等）：撤销拦截标志，不劫持原生压缩
							finish(() => reject(err instanceof Error ? err : new Error(String(err))));
						}
					});
				},
				// Revoke fourth-state fix (2026-12-07): when the origin revokes an
				// unconsumed downlink it tells this tab via ctl to append the dl-revoke
				// session marker (append-only, persisted in the session jsonl). Zero LLM,
				// zero state: the injection-state check (downlinkInjectionState) closes
				// the pending via revoked - no reinjection, no claim redelivery. This is
				// the closing step of the revoke channel before rewriting a sent task book.
				revokePending: (downlinkId) => {
					writeRevokeMarker(pi, downlinkId);
					emitEvent(
						{ type: "revoke", subtype: "session-marker", sessionId: s.mySessionId, downlinkId, by: "tab" },
						{ stateRoot: resolveStateRoot() },
					);
				},
			});
			s.ctlServer.start();
		}
		// origin 回合预算：软提醒（2026-11-16 拍板：纯软转正、硬拦截退役、默认启用）。
		// 项目级 .pi/origin-budget.json 为场地显式配置，env 整体覆盖；无配置文件时按内置
		// 默认（softThreshold=3）启用；显式 {"enabled": false}（文件或 env）可关闭。
		// 场地属性不绑会话：startup/resume/switch 都重读（/resume 后仍生效）。
		// 启用口径按**角色**（2026-11-17 家族收口单，supervisionRoleGate）：origin与
		// 钉定角色 pm 角色启用（PM也要被提醒派遣；实证 PM原零提醒）；纯工人不启用（不是指挥角色）；无钉定角色老记录保守回退不启用。
		// 被派遣 tab 是否 dispatched、watchdog 的 dispatched 维度与本门禁互不影响。
		if (supervisionGate().enabled && selfTabRecordBySession(s.mySessionId)) {
			let fileRaw: string | undefined;
			try {
				fileRaw = readFileSync(ORIGIN_BUDGET_CONFIG_FILE, "utf8");
			} catch {
				/* 无配置文件 = 走内置默认，正常 */
			}
			const budget = resolveOriginBudget({
				envRaw: process.env[ORIGIN_BUDGET_ENV_VAR],
				fileRaw,
				defaultConfig: DEFAULT_ORIGIN_BUDGET,
			});
			for (const w of budget.warnings) debugLog("[pi-tab-orchestra]", w);
			s.originBudget = budget.config ? new OriginBudget(budget.config) : null;
		} else {
			s.originBudget = null;
		}
		// bash 预算闸门（2026-11-22 拍板，方案 A）：roleOf 角色面判定——origin/PM
		// 才持有状态（worker tab 不受 origin 预算约束——预算管的是指挥角色）。软提醒对 origin
		// 随本单退役（闸门拒绝文案承载全部教育），worker 侧 originBudget 软提醒不动。
		// worker originBudget 保持装配（纪律面照旧），bashBudget 恒 null。
		s.bashBudget = roleOf(selfTabRecordBySession(s.mySessionId)) === "worker" ? null : bashBudgetReset();
		registerBashBudgetExemptTool(pi);
		// 纪律回顾卡启动注入（补录五十二层 A）已于 2026-11-23「纪律回顾卡退役」拍板退役：
		// bash 预算硬闸（拒绝 + bash_budget_exempt 显式豁免）已是强制反思点，事后软提醒噪声 > 信号。
		// 分档计数与落盘（violation-state / OriginBudget）保留，将来可复活。
		// P9 watchdog（▲已决 2026-11-08：扩展常驻形态）：常驻扫描台账+快照，异常信号
		// 经邮箱管道唤醒。启用口径按**角色**（2026-11-17 家族收口单，supervisionRoleGate）：
		// origin与钉定角色 pm 角色启动——PM名下待答/欠账须有人催办（实证 ⚑ 幽灵滞留
		// 1.5h 无催办）；纯工人不启动（它是被观察对象，tab 侧自身异常走 errorWatcher
		// 原路）；无钉定角色老记录保守回退不启动。watchdog 内部的 dispatched 维度（判定收件
		// 人与「派遣 vs origin」）不受本门禁影响（多 origin 共享磁盘冷却状态天然去重）。
		s.watchdogHandle?.stop();
		s.watchdogHandle = null;
		const supGate = supervisionGate();
		if (supGate.enabled && selfTabRecordBySession(s.mySessionId)) {
			s.watchdogHandle = startWatchdog({
				mailboxDir: s.mailboxDir,
				log: debugLogger("[pi-tab-orchestra watchdog]"),
				// 单 4：磁盘代码比本进程新（pi 未重载）→ watchdog 自停 + 明确告知用户。
				// 旧版进程继续发告警是实测过的坑（重载后仍收到已退役 silent-idle 旧格式信）。
				onVersionDrift: (loaded, onDisk) => {
					const msg =
						`pi-tab-orchestra 提交版本已更新（本进程加载 ${loaded}，磁盘 ${onDisk}；按提交 SHA 判定，工作树 dirty 不算漂移）：` +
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
			// 角色口径随 watchdog 同门禁（2026-11-17 家族收口单）：对账是 origin/PM的
			// 监督动作；纯工人不是收账方。
			reconcileLedgersFireAndForget(debugLogger("[pi-tab-orchestra reconcile]"));
			// §6 处置台账（P3a 退役）：origin 侧周期联动写盘退役——提问超时自动
			// 需追问在读侧（collectRecords）内存视图机械套用；标红提示由渲染端
			// 判 isStalePending（不自动处置）。
		}
		// 默认全纳管（补录四十七，2026-11-18 用户拍板）：自动认领回路。与 watchdog/
		// 预算不同，它**不按角色门禁**——「任何开启的 tmux 窗口默认都可管理」是场所级
		// 语义：origin、PM、工人进程都跑这一拍（并发安全由 registry 锁内 set-if-absent
		// 保证：同一窗只有一个赢家写行 + 落 auto-adopt 事件，其余进程读到已在册即跳过）。
		// 拍频 15s / 单拍至多 3 窗（首升级爆发分拍落账，理由见 infra/adopt-auto.ts）。
		s.autoAdopt?.stop();
		s.autoAdopt = null;
		if (autoAdoptEnabled()) {
			s.autoAdopt = startAutoAdopt({
				listWindows: () => tmux.listWindows(),
				currentWindowId: () => tmux.currentWindowId(),
				adoptIfAbsent: (record) => openRegistry().adoptIfAbsent(record),
				patch: (windowId, fields) => openRegistry().patch(windowId, fields),
				// Physical-key projection via the Layer-1 controlled exit (gate 2 scan 3).
				registryWindows: () => openRegistry().load().map((t) => physicalKeyOf(t) ?? ""),
			});
		}
		// 空闲计时自杀（§3.3.3 ④）：只在**工人角色**的 tab 里装表（身份单账本迁移，
		// 2026-11-22 用户拍板：roleOf 角色面判定——PM 供给行/origin不装，行为变化
		// 显式测试锁住 test/self-tab.test.ts）。场地属性不绑会话，startup/resume 都重读。
		// 装表 ≠ 启动：return_project 才 arm。
		s.idleWatchdog?.stop();
		if (s.idleTimer) {
			clearInterval(s.idleTimer);
			s.idleTimer = undefined;
		}
		s.idleWatchdog = null;
		if (roleOf(selfTabRecordBySession(s.mySessionId)) === "worker") {
			// 无身份进程（null→worker，2026-11-24 拍板）不装 idle 自杀表：自杀语义属于
			// 编排管束（被派遣的 tab 空转自退释放资源），裸 pi 无人在管，不该自退。
			const selfRec = selfTabRecordBySession(s.mySessionId);
			if (!selfRec) {
				debugLog("[pi-tab-orchestra]", "unmanaged window (no registry row): no budget gate, no idle self-exit");
			} else {
			let idleFileRaw: string | undefined;
			try {
				idleFileRaw = readFileSync(join(process.cwd(), IDLE_CONFIG_FILE), "utf8");
			} catch {
				/* 无配置文件 = 用默认 5min（§10 §15 定稿），正常 */
			}
			const idleCfg = resolveIdleConfig({ envRaw: process.env[IDLE_ENV_VAR], fileRaw: idleFileRaw });
			for (const w of idleCfg.warnings) debugLog("[pi-tab-orchestra]", w);
			if (idleCfg.minutes > 0) {
				s.idleWatchdog = new IdleWatchdog({
					minutes: idleCfg.minutes,
					onExpire: () => selfExitTab(ctx, idleCfg.minutes),
				});
				s.idleTimer = setInterval(() => {
					if (!s.idleWatchdog?.isArmed) return;
					// check() 自己判忙闲：正在跑回合的 tab 不会被杀
					if (s.idleWatchdog.check(ctx.isIdle())) return;
					refreshIdleStatus();
				}, IDLE_TICK_MS);
				s.idleTimer.unref?.();
			}
			}
		}
		if (event.reason !== "startup") return;

		// §2.1 downlink claim: messages addressed to THIS session as a tab
		// (task book from tab_spawn, appended tasks from tab_message). Claimed
		// exactly once at session_start; the poll loop below covers arrivals
		// after startup. The mailbox location comes from the per-dispatch env,
		// the parent marker, or the process-level default.
		const dlEnv = parseDownlinkEnv(process.env[DOWNLINK_ENV_VAR]);
		// 纯数据消费：mailbox 目录下行队列 env 优先，身份行 mailbox 兜底，再退进程级/默认。
		const dlDir =
			dlEnv?.mailbox ??
			selfTabRecordBySession(s.mySessionId)?.mailbox ??
			process.env[MAILBOX_DIR_ENV_VAR] ??
			MAILBOX_DIR;
		// U1 follow-up (2026-12-10): claim from dlDir (env/identity-row resolved), not
		// s.mailboxDir — for a dispatched tab they can differ when the downlink env
		// names the per-dispatch mailbox; claiming the wrong dir left the task book
		// unconsumed (u1fix birth vanishing). Single claim surface, both sources agree
		// in production but the env-resolved dir is the dispatch truth.
		if (s.mySessionId) {
			for (const dl of listDownlinksFor(dlDir, s.mySessionId)) {
				// A-fix (U2 follow-up, 2026-12-10): the startup claim runs through the
				// SAME transactional face as the poll tick (claimDownlinkTx below).
				// The old inline path let the pi `input` observer write ACCEPTED at
				// enqueue time while the injection call itself could silently fail -
				// the ledger ran ahead of the fact. One injection path for both faces.
				claimDownlinkTx(dl, dlDir, { by: "session_start-claim" });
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

		// 纪律面装配：error-watcher 对派遣形态（dispatchedForm，含 PM 供给）装配；
		// enter 面包屑更新（去重）对派遣形态照常执行（机制保留，独立于 env）。
		const self = selfTabRecordBySession(s.mySessionId);
		const marker = markerFromIdentity(self);
		// 补录四②：被派遣 tab 装配错误风暴监视器（origin 地址取面包屑/身份行）。
		s.errorWatcher = null;
		if (marker) {
			// origin-retire 单（2026-12-02）：错误邮件地址 = 归属判据——本 tab 归属
			// Report target: row reportTarget, else project PM. No target: not installed
			//（错误邮件无从投，fail-closed）。
			const originSessionId = self ? reportTargetOf(self.record, openRegistry().load()) : null;
			if (!originSessionId) return; // no report target: nothing to mail
			s.errorWatcher = new ErrorWatcher({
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
		s.lastCtx = ctx;
		// M3：本回合是否有用户消息穿插（真人输入置位；同一回旦内位，turn_end 结算）。
		if (event.source === "interactive") userMessageInTurn = true;
		// 问答通道：有挂起问题时，真人输入默认是“答案”而不是给管家的提示。
		// 扩展注入的消息（source=extension）绝不拦截——那是报告/kickoff/steer 的通道。
		if (event.source === "interactive") {
			const routed = await routeInteractiveInput(event.text, ctx);
			if (routed) return routed;
		}
	// A-fix (U2 follow-up, 2026-12-10): the input observer no longer writes the
	// ACCEPTED transition. The pi `input` event fires at ENQUEUE time (evidence:
	// docs/archive/dsm-input-event-timing.md) - writing ACCEPTED there recorded
	// the claim before the injection was confirmed, and a silent injection
	// failure left phantom ACCEPTED chains the landed scan could never settle
	// (first-night evidence: dl-001f56 / 00a1e7 / 00c8ff). ACCEPTED is now
	// written ONLY by claimDownlinkTx after the transaction consumed the
	// delivery; this observer stays purely observational (provenance log).
	if (event.source === "extension" && /\[delivery accept:([A-Za-z0-9._-]+)\]/.test(event.text)) {
		debugLog("[pi-tab-orchestra]", `extension input with accept marker observed (enqueue-time; ledger is claimDownlinkTx's job): ${event.text.slice(-60)}`);
	}
		// 任何来路的消息（人打/注入）都算活动：自退计时重置
		s.idleWatchdog?.touch();
		refreshIdleStatus();
		// P6 回合归属制与 origin 预算：回合边界（input = 新回合起点）。
		// 本回合是否**用户真实输入**发起（补录五十二层 B 回春判据：用户输入起回合永不拦）。
		s.originBudget?.onInput(event.source);
		s.bashBudget = s.bashBudget ? bashBudgetReset() : null; // 新回合：闸门计数+豁免重置（拍板⑥）
		// 时间维（2026-11-23 拍板补装）：input 事件 = 回合起点 t0，累计归零。
		if (s.bashBudget) s.timeBudget = s.timeBudget ? timeBudgetReset() : { ...timeBudgetReset() };
		s.lastCtx?.ui?.setStatus?.(TIME_STATUS_KEY, undefined);
		s.lastCtx?.ui?.setStatus?.(BUDGET_STATUS_KEY, undefined); // 新回合：预算行归零（0 次不占位）
	});
	pi.on("tool_call", (event, ctx) => {
		// M1 角色文件边界护栏（补录六十二拍板，教学性反馈非安全边界）：管家/
		// 大管家对其他 registry 项目目录的 read/write/edit 机械拒绝+引导；
		// bash/powershell 以路径子串挡常见形态（不追求全封）。逃生口
		// PI_PPS_CONVOCTION_GUARD=off；拦截面=registry 已知项目清单，
		// ops/services/research 运维域不在册不拦。读点失败（reconcile 无 tmux
		// 活窗集）时 callerRole 仍按 registry 角色标记/enter 回溯判定，与 M2 同款。
		if (guardEnabled()) {
			const role = roleIdentity(ctx);
			if (role.kind === "steward" || role.kind === "pm" || role.kind === "worker") {
				const roleProject = role.kind === "steward" ? selfProject(ctx.cwd) : role.project;
				// steward read 配额放行（2026-11-20 拍板收窄）：M1 对 steward 的 read
				// 豁免拦截，改走跨项目配额（前 N 次放行，STATE_ROOT/steward-read-quota.json
				// 按 sessionId 持久化；本会话项目/清单外不计数；PI_PPS_STEWARD_READ_QUOTA=0
				// = 不限制）。达限首拍信息层提示一次（notifyQuiet，非告警），后续拒+引导。
				// guard leg C (2026-12-07): read is never blocked by the guard - the
				// steward quota is the only remaining read friction (steward home only).
				// A read whose target resolves inside another DECLARED hub emits a
				// guard-warn event (teaching signal, auditability only; never
				// blocks/alerts) - see the warn face further below.
				if (role.kind === "steward" && event.toolName === "read") {
					const target = filePathOfStewardRead((event as { input?: unknown }).input);
					if (target) {
						const sid = ctx.sessionManager.getSessionId() ?? "unknown";
						const state = readStewardReadQuotaState(resolveStateRoot());
						const cur = state.sessions[sid]?.count ?? 0;
						const verdict = stewardReadGate(s.registry.load(), {
							toolName: "read",
							targetPath: target,
							stewardProject: roleProject!,
							count: cur,
						});
						if (!verdict.allowed) return { block: true, reason: verdict.reason };
						if (verdict.foreign) {
							const quota = stewardReadQuota();
							if (verdict.count === quota) {
								// 刚达限：信息层提示一次（状态记 hinted，非告警）。
								if (!state.sessions[sid]?.hinted) notifyQuiet(ctx, stewardReadQuotaHintText(quota), "info");
								state.sessions[sid] = { count: verdict.count, hinted: true };
							} else {
								state.sessions[sid] = { count: verdict.count, hinted: state.sessions[sid]?.hinted };
							}
							writeStewardReadQuotaState(resolveStateRoot(), state); // 落盘跨回合存活
						}
						// 放行：跳过 M1 read 拦截（write/edit/bash 仍走下方统一拦截面）。
						return undefined;
					}
				}
				// guard leg C: read warn face — a read whose target
				// resolves inside another DECLARED hub emits a guard-warn event
				// (teaching signal, auditability only; never blocks/alerts).
				if (event.toolName === "read") {
					const warnTarget = filePathOfStewardRead((event as { input?: unknown }).input);
					if (warnTarget && roleProject && readWarnForeign(roleProject, warnTarget, process.env, role.kind === "worker" ? "worker" : "pm")) {
						emitEvent(
							{
								type: "system",
								subtype: "guard-warn",
								tool: "read",
								target: warnTarget,
								by: "guard",
								...(role.project ? { project: role.project } : {}),
								note: "cross-hub read (teaching signal, not a gate)",
							},
							{ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT },
						);
					}
				}
				// 只读在册记录（不 reconcile([])：空活窗集曾是整份清账事故源，2026-11-20 排查单）
				// guard leg C: write/edit walk the file-write gate; read never blocks;
				// bash/powershell are not gated (discipline covers command text).
				const err = convocationToolError(s.registry.load(), {
					toolName: event.toolName,
					input: (event as { input?: unknown }).input,
					// steward本会话项目 = 本进程 cwd（M1：对一切已知项目目录零接触，
					// 自身目录与状态目录除外——状态目录不在 registry 清单，天然不拦）。
					roleProject,
					// declarative-guard leg A §2.2: role feeds the gate-table when
					// (a worker is never gated by file-write / spawn-target).
					role: role.kind === "worker" ? "worker" : "pm",
				});
				if (err) return { block: true, reason: err };
			}
		}
		// bash 预算闸门（2026-11-25 装配假设失效单收口，方案 1）：单一门槛——
		// tool_call 拦截面**无条件**，bash 一律过状态机（s.bashBudget 非空即判，
		// 无任何放行条件）；计数/拒绝/时间锁全在这一处。原双通道（覆盖注册 +
		// 握手标记防双计）已拆——同名解析优先级是未定义实现
		// 细节，覆盖失效即两道互让空转。豁免通道 = bash_budget_exempt 工具
		// （session_start 一次注册）。s.bashBudget 仅 origin/PM非空，worker
		// 自然不受限。后台命令（& 立返）不计时间、不受时间锁；次数豁免不解时间锁。
		// terminate 收尾指令注入器（budget-tag-retire 追加单终稿 2026-11-27；通道取舍
		// 经 terminate-followup-fix 2026-11-28 内核逐行核对复核）：终止动作触发一条给
		// LLM 的收尾指令，终止不静默。内核事实（pi-agent-core agent-loop.js）：terminate
		// 只把 hasMoreToolCalls 翻 false（:167），不走 hard-return（仅 stopReason
		// error/aborted 走硬退）；finishTurn 无 end 决策时循环尾部无条件 drain steering
		// 队列并继续内层 while——排队消息会被同一 runLoop 消费并开新 provider 回合
		//（custom 消息经 convertToLlm custom→user 进上下文）。故选 pi.sendMessage
		// (triggerTurn:true)：isStreaming 下入 steering 队列 → 新回合以收尾指令开启 →
		// LLM 产出纯文本收尾回复给用户。triggerTurn:false 不可用（仅入列不触发，终止后
		// 无人消费队列）。2026-11-28 修复：原实现次数维的 followUp("count") 写在 reject
		// 分支 return 之后（死代码，实测终止静默），已上移进分支；plan 判定抽域函数
		// bashTerminateFollowupPlan（执行路径测试真实跑，不再只靠源码正则——正则配死
		// 分支的教训）。
		const followUp = (kind: "count" | "time" | "origin-terminate", streak?: number): void => {
			try {
				pi.sendMessage(
					{ customType: MSG_DISCIPLINE_NOTICE, content: budgetTerminateFollowUpText(), display: true, details: { at: new Date().toISOString(), kind: "terminate-followup", reason: kind, ...(streak !== undefined ? { streak } : {}) } },
					{ triggerTurn: true },
				);
			} catch (err) {
				debugLog("[pi-tab-orchestra]", `budget terminate followup inject failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		};
		if (s.bashBudget && event.toolName === "bash") {
			const input = (event as { input?: { command?: string } }).input;
			// 时间维（2026-11-23 拍板补装）：次数维先判（豁免额度记账）；时间维次之。
			// /budget 覆盖层（2026-12-01）：读取层分支——时间维 off → 整段跳过（不判不记卡）；
			// 数值改额 → 以覆盖值替换配置（warnMs 钳到不超过新硬顶）。状态机主体不动（红线）。
			const tcfg = effectiveTimeBudget(getBudgetOverride(), s.timeBudgetConfig);
			const frontMs = s.timeBudget?.frontMs ?? 0;
			const bg = typeof input?.command === "string" && isBackgroundedCommand(input.command);
			const tv = tcfg ? timeBudgetStep(s.timeBudget!, frontMs, tcfg) : ({ action: "allow" } as ReturnType<typeof timeBudgetStep>);

			if (!bg && tv.action === "reject") {
				// 呈现形态（2026-11-26 文案终稿单，职责分离）：工具结果 = 纯失败事实
				// 一句（短拒）；discipline-notice 卡 = 出路与教育，**状态变化才发**
				//（card 状态机；同状态重试不重发防刷屏，连续拒第 3 次发催停卡）。
				// terminate-followup-fix（2026-11-28）：原实现在本分支 return 之后才
				// followUp("count") + terminate mark 事件——reject 分支必然命中，
				// 下方为死代码（正则断言配了死分支，测试拦不住）。修法：followUp 与
				// mark 事件上移进本分支，plan 由域函数 bashTerminateFollowupPlan
				// 判定（测试真实跑执行路径，不再只靠源码正则）。
				if (bashTerminateFollowupPlan(tv).inject) followUp("time");
				if (tv.terminate) {
					emitTimeBudgetEvent("time-reject", frontMs, input?.command, "terminate");
				} else {
					emitTimeBudgetEvent("time-reject", frontMs, input?.command);
				}
				// terminate 时跳过教育卡（budget-card-dedupe 2026-11-28）：终止场景下
				// 出路（转后台/派单）已不存在，卡与收尾指令双发无意义——一次终止
				// 一张卡（即收尾指令）。时间维 reject 恒 terminate，故时间维一律不发卡。
				if (tv.card && tv.terminate !== true) {
					try {
						pi.sendMessage(
							{ customType: MSG_DISCIPLINE_NOTICE, content: tv.card === "time" ? timeBudgetCardText(tcfg!, frontMs) : bashBudgetCardText("stop", s.bashBudgetConfig), display: true, details: { at: new Date().toISOString(), kind: tv.card === "time" ? "time-first-reject" : "stop-card" } },
							{ triggerTurn: false },
						);
					} catch (err) {
						debugLog("[pi-tab-orchestra]", `time-budget discipline notice inject failed: ${err instanceof Error ? err.message : String(err)}`);
					}
				}
				// anomaly-signal-hygiene（2026-11-29）：闸拒绝不构成异常——登记后
				// onToolEnd 不计 failStreak（内核对被拦调用回 isError:true）。
				snap()?.markGateReject();
				return { block: true, reason: timeBudgetShortRejectText(tcfg!), ...(tv.terminate ? { terminate: true } : {}) };
			}
			if (!bg && tv.action === "allow-warn") {
				emitTimeBudgetEvent("time-warn", frontMs, input?.command);
				// 警戒不拦：下次工具调用入口附提示——拦截面无附注通道，注入状态栏 + 一次性事件。
				s.lastCtx?.ui?.setStatus?.(TIME_STATUS_KEY, timeBudgetWarnText(tcfg!, frontMs));
			}
			// 次数维（/budget 覆盖层 2026-12-01）：off → 无闸跳过判定；数值改额 → 以覆盖值
			// 替换 cfg.budget（豁免通道仍在——改额不取消豁免）。off 时短拒/卡/终止全链路
			// 不可达（次数维无闸则无拒绝），状态机主体不动（红线）。
			const countCap = effectiveCountBudget(getBudgetOverride(), s.bashBudgetConfig);
			const v = countCap === "off" ? { action: "allow" } : bashBudgetStep(s.bashBudget, undefined, { ...s.bashBudgetConfig, budget: countCap });
			const rv = v as { action: string; reason?: string; card?: BashBudgetCardKey | null; terminate?: boolean };
			if (rv.action === "reject" || rv.terminate) {
				// 呈现形态（2026-11-26 文案终稿单）：短拒 = 纯失败事实一句；卡按
				// 状态机（v.card：count-first/exempt-exhausted/stop/null）状态变化才发。
				// terminate-followup-fix（2026-11-28）：terminate 时在本分支内注入
				// 收尾指令 + mark 事件（原实现在 return 后，死代码，实测终止静默）。
				emitBashBudgetEvent("reject", s.bashBudget, input?.command, rv.terminate ? "terminate" : undefined);
				if (rv.terminate && bashTerminateFollowupPlan(rv).inject) followUp("count");
				// 同款单卡口径：terminate（豁免尽）时不发卡，只留收尾指令。
				if (rv.card && rv.terminate !== true) {
					try {
						pi.sendMessage(
							{ customType: MSG_DISCIPLINE_NOTICE, content: bashBudgetCardText(rv.card!, s.bashBudgetConfig), display: true, details: { at: new Date().toISOString(), kind: rv.card, rejects: s.bashBudget.rejects, exemptUsed: s.bashBudget.exemptUsed } },
							{ triggerTurn: false },
						);
					} catch (err) {
						debugLog("[pi-tab-orchestra]", `bash-budget discipline notice inject failed: ${err instanceof Error ? err.message : String(err)}`);
					}
				}
				// anomaly-signal-hygiene（2026-11-29）：同上，预算闸拒绝不计 failStreak。
				snap()?.markGateReject();
				return { block: true, reason: bashBudgetShortRejectText(s.bashBudget), ...(rv.terminate ? { terminate: true } : {}) };
			}
		}
		// 豁免通道（2026-11-26 文案终稿单）：拦截面豁免分支退役——授予判定单一在
		// bash_budget_exempt 工具 execute（isError:false 绿色授予回执）。此处不再
		// block、不再重复授予（含短拒回执），直接放行给工具本体。
		if (s.bashBudget && event.toolName === BASH_BUDGET_EXEMPT_TOOL) {
			return;
		}
		// bash 预算闸门（2026-11-22 拍板⑤）：软提醒（discipline-notice 事前卡 +
		// 升级警告）对 origin/PM退役——闸门拒绝文案承载全部教育；worker tab
		// 纪律面不动（originBudget 软提醒仍仅对 worker生效）。
		// 计数与层 A 违规落盘保持全会话（软提醒退役 ≠ 计数退役：violation-state
		// 跨回合存活依赖 endTurn() 快照，闸门只接管提醒/拦截，不接管记账）。
		if (s.originBudget) {
			const input = (event as { input?: unknown }).input;
			const countedNow = s.originBudget.onToolCall(event.toolName, {
				nested: Boolean((event as { parentToolCallId?: unknown }).parentToolCallId),
				input,
			});
			const b = s.originBudget;
			const remind = s.bashBudget === null; // origin/PM只记账不提醒；worker 照旧
			if (remind && countedNow && b.count >= b.threshold) {
				try {
					pi.sendMessage(
						{ customType: MSG_DISCIPLINE_NOTICE, content: budgetReminderText(b.count, b.threshold), display: true, details: { at: new Date().toISOString(), count: b.count } },
						{ triggerTurn: false },
					);
				} catch (err) {
					debugLog("[pi-tab-orchestra]", `discipline notice inject failed: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			if (countedNow && remind) refreshBudgetStatus(b.count === b.threshold);
		}
	});
	pi.on("tool_result", () => {
		// 纪律提醒通道改造（2026-11-22 拍板）：工具结果纯净——不再在此追加提醒。
		// 提醒改为独立系统卡：tool_call 计数达软阈值（含达阈后每次）时经
		// sendMessage{triggerTurn:false} 注入 discipline-notice 卡（见 tool_call 钩子内）。
		return undefined;
	});
	pi.on("turn_start", () => snap()?.onTurnStart());
	pi.on("agent_start", () => snap()?.onAgentStart());
	// 纪律回顾全量退役（2026-11-23 拍板）：旧「回合开头回顾」独立起卡与后续挂尾形态均已
	// 退役——bash 硬闸拒绝 + bash_budget_exempt 豁免已是强制反思点，事后软提醒噪声 > 信号。
	// DSM M3: ACCEPTED face — the `input` event with source === "extension"
	// IS pi's acceptance of a downlink into its followUp queue (evidence:
	// docs/archive/dsm-input-event-timing.md). We track the accept-time
	// DSM M3: LANDED face — at agent_start, scan the session entries from the
	// accept-time index for the accepted text; landed -> LANDED transition.
	// The settle (dl-confirm + file delete) stays with the poll tick (fact ->
	// ledger, never ahead).
	// B-fix (U2 follow-up, 2026-12-10): the agent_start LANDED/SETTLED scan is
	// RETIRED. It keyed off the in-memory downlinkAcceptIndex - lost on reload -
	// so chains stalled in ACCEPTED past the SLA (first-night evidence). The
	// settle face now runs in the poll tick (settleLandedInTick): durable facts
	// only (ledger replay + session entries), one code path, reload-safe.

	// M3 传声筒计数（补录六十二拍板，信息层——红线：永不进 watchdog 告警五信号）：
	// 回旦结束时结算：本回旦内无用户消息 → 计一回合；有用户消息穿插 → 窗口重开
	// （rounds 归零、标记在场）。达阈值（同项目往返 ≥3 且穿插在场）注入一次性
	// 信息层提示，提示用户「是否召集」（软判断档：拿不准先问，不静默切也不静默留）。
	// 回执消化/机械台账动作（tab_ack 等）不经此处，天然不计入。
	pi.on("turn_end", (_event, ctx) => {
		const inTurn = userMessageInTurn;
		userMessageInTurn = false;
		// 件三（board-ledger-unify，2026-11-29 用户拍板）：人工投递不计待处置——
		// 本回合有真人键盘输入（无 downlink/route 信封标记）→ 回合收尾的投递是
		// 「用户亲手对话驱动」的回复，不是对派遣任务的交付；盖 manual 标记，
		// 待处置/⚑ 计数面排除。同回合多源以「任一真人输入即 manual」判。
		lastTurnWasManual = inTurn;
		const before = megaphone.snapshot();
		if (!before.project && !inTurn) return undefined; // 无协作线且本回旦无穿插 → 无从判定
		// 对会话投递已在 deliverAnswer 计数（noteDelivery）；此处只结算回旦维度
		//（结算维度 = 当前协作线；自指豁免在计数器内部，2026-11-20 排查单 D）。
		megaphone.onTurnEnd({ userMessageInTurn: inTurn });
		if (megaphone.shouldHint()) {
			megaphone.markHinted();
			const snap1 = megaphone.snapshot();
			const hint = megaphoneHint(snap1.project!, snap1.label, snap1.rounds);
			try {
				pi.sendUserMessage(hint, { deliverAs: "followUp" });
				notifyQuiet(ctx, "传声筒计数达阈：已注入一次性「是否召集」信息层提示（非告警）。", "info");
			} catch {
				/* ctx stale：提示丢弃（信息层可丢） */
			}
		}
		return undefined;
	});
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
		s.idleWatchdog?.touch();
		s.idleWatchdog?.arm();
		refreshIdleStatus();
		snap()?.onSettled();
		flushSnapshot();
		// 补录五十二层 A：回合收尾落盘本回合最终违规计数（跨回合存活）。
		// 写入点选 agent_settled 而非 agent_end：settled = 本回合真正结束（含重试/继续），
		// 「上回合几次」的口径必须在回合完全停下来之后再拍。零违规回合写零 → 门回春。
		persistTurnViolations();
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
		// tool-loop 采集（退化模式矩阵单）：命令摘要入环（输出指纹在 end 侧补齐；
		// stateSig 由 gitStateSignature 机械取证——零状态变化判据③的原料）。
		const tsum = summarizeToolArgs(event.toolName, event.args);
		snap()?.pushLoopObservation(event.toolName, tsum, "", gitStateSignature());
		// B1/B2 采集（退化模式矩阵单，看板信息层）：
		// - write/edit 工具 → 文件写入落账（路径取 input.file_path/path）；
		// - test/tsc/checksum 类命令在场 → 验证证据落账。
		const targs = (event as { args?: unknown }).args as Record<string, unknown> | undefined;
		if (event.toolName === "write" || event.toolName === "edit") {
			const p = targs?.file_path ?? targs?.path;
			if (typeof p === "string") snap()?.noteFileTouch(p);
		}
		if (event.toolName === "bash" && typeof targs?.command === "string" && /\b(npm (run )?test|npx tsc|vitest|jest|node --test|pytest|go test|cargo test)\b/.test(targs.command)) {
			snap()?.noteVerification();
		}
		scheduleSnapshot();
		// 时间维记账起点：前台命令开始计时（闸门只查入口，绝不掐在跑的命令）。
		if (s.bashBudget && s.timeBudget && event.toolName === "bash") {
			turnToolStartAt = Date.now();
		}
	});
	pi.on("tool_execution_end", (event) => {
		snap()?.onToolEnd(event.toolName, summarizeToolArgs(event.toolName, (event as { args?: unknown }).args), event.isError);
		// tool-loop 采集（退化模式矩阵单）：输出指纹回填环末条（与 start 摘要配对）。
		{
			const text = extractResultText((event as { result?: unknown }).result);
			snap()?.fillLoopObservationOutput(text);
		}
		scheduleSnapshot();
		// 时间维记账：前台 wall time 累计（后台命令在闸门入口已跳过记账；被拒/被截的命令无 start 无记账）。
		if (s.bashBudget && s.timeBudget && event.toolName === "bash" && turnToolStartAt) {
			timeBudgetRecord(s.timeBudget, Date.now() - turnToolStartAt);
			turnToolStartAt = undefined;
			s.lastCtx?.ui?.setStatus?.(TIME_STATUS_KEY, `前台 ${Math.round(s.timeBudget.frontMs / 1000)}s / ${Math.round(s.timeBudgetConfig.budgetMs / 1000)}s`);
		}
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
		const m = event.message as { role?: string; usage?: { input?: number; output?: number; cacheRead?: number; cost?: number }; stopReason?: string; errorMessage?: string; content?: unknown };
		if (m?.role !== "assistant") return;
		// A7 采集（退化模式矩阵单）：assistant 文本尾部入快照（output-repetition 信号源）。
		if (s.snapState && Array.isArray(m.content)) {
			const text = m.content
				.map((b) => (b as { type?: unknown; text?: unknown })?.type === "text" ? String((b as { text?: unknown }).text ?? "") : "")
				.join("");
			if (text) {
				s.snapState.onAssistantText(text);
				// B2 采集（退化模式矩阵单）：assistant 文本含机械完成声明短语（声称完成，
				// 与后续 commit/验证证据配对判「过早收口」；纯启发式采集，判定在渲染层）。
				if (/已完成|已实现|完成情况|已通过.*验证|所有测试.*通过/.test(text)) s.snapState.setDoneClaim();
			}
		}
		// 补录四①②：模型调用错误自报快照（lastError/apiFailStreak）+ 源头即时带话
		// （ErrorWatcher 达阈值即投 mailbox，携带错误原文；每 episode 仅一封）。
		if (s.snapState) {
			// §15.4 #8 畸形工具连发遥测：先结算上一批宣布未执行的 tool call，再登记本批
			s.snapState.onAssistantToolCalls(assistantToolNames(m as { content?: unknown }));
			const errored = s.snapState.onModelResult(m.stopReason, m.errorMessage, new Date().toISOString());
			const st = s.snapState.render();
			if (errored && s.errorWatcher && st.lastError) {
				if (s.errorWatcher.observe(st.apiFailStreak, st.lastError.message, st.lastError.at)) {
					s.snapState.markErrorMailed(new Date().toISOString()); // 补录四③：watchdog 后备据此跳过
				}
				scheduleSnapshot();
			} else if (!errored) {
				s.errorWatcher?.reset();
				flushSnapshot(); // 风暴自愈：错误栏清零即刻落盘（回合边界语义）
			}
		}
		if (!m.usage) return;
		const pct = ctx.getContextUsage()?.percent ?? null;
		snap()?.onUsage(m.usage, pct);
		scheduleSnapshot();
	});

	// ctx% 现势化（ctx-usage-on-compaction 单，2026-11-29 拍板）：压缩后没有新的
	// message_end（旧值冻结），压缩事件可达（实证：pi 扩展公开事件 session_compact，
	// docs/extensions.md「session_before_compact / session_compact / session_compact_failed」）。
	// 压缩完成即重读 ctx.getContextUsage() 刷快照 + 写一条 compaction 留痕事件
	//（带 before/after 百分比，before 取当前快照值）。
	pi.on("session_compact", (_event, ctx) => {
		s.lastCtx = ctx;
		const before = s.snapState?.render().usage.contextLevel ?? null;
		const afterPct = ctx.getContextUsage()?.percent ?? null;
		snap()?.setContextPercent(afterPct);
		scheduleSnapshot();
		try {
			emitEvent(
				{
					type: "system",
					subtype: "compaction",
					tab: "self",
					...(s.mySessionId ? { sessionId: s.mySessionId } : {}),
					by: "session_compact",
					...(before !== null ? { before } : {}),
					...(afterPct !== null ? { after: Math.round(afterPct) / 100 } : {}),
				} as never,
				{ text: "上下文压缩完成（ctx% 现势刷新）" },
			);
		} catch (err) {
			debugLog("[pi-tab-orchestra]", `compaction event failed: ${String(err)}`);
		}
	});

	pi.on("session_shutdown", () => {
		s.ctlServer?.stop();
		s.ctlServer = null;
		s.watchdogHandle?.stop();
		s.watchdogHandle = null;
		// 僵尸轮询器修复单（2026-11-21）：reload 也走 session_shutdown——不停轮询器
		// 则旧轮询器带失效 ctx 继续 tick，注入只 retry、终态吞文件（真机实证）。
		s.mailboxPoll?.stop();
		s.mailboxPoll = null;
		if (s.idleTimer) {
			clearInterval(s.idleTimer);
			s.idleTimer = undefined;
		}
		s.idleWatchdog?.stop();
		// U1 owner cleanup (DESIGN section 4.7, whose files who cleans): on exit this process releases its
		// session lock + removes its own snapshot + proc declaration (crash residue goes to the sweeper).
		try {
			if (s.mySessionId && s.declared !== false) {
				const root = resolveStateRoot();
				releaseSessionLockP1(s.mySessionId, root, { unlink: (p) => { try { unlinkSync(p); } catch { /* already gone */ } } });
				removeSnapshotFile(root, s.mySessionId);
				const selfPid = s.snapState?.render().pid;
				if (typeof selfPid === "number") removeProcDeclare(selfPid, root);
			}
		} catch { /* 清理失败不阻断 shutdown（残骸由清扫者收） */ }
		if (s.snapState) {
			s.snapState.onSettled();
			flushSnapshot();
		}
	});

	/**
	 * 自退事实的消费管线（总线统一单：唯一来源 = delivery 信封 tombstone 子类；
	 * 旧式 tombstone 邮件解析已随 bus-mailbox-retire 删除）：释放相位 + 撤问题 +
	 * MSG_TOMBSTONE 卡 + 懒注入随车（系统通知计入账）。
	 */
	const receiveTombstoneFacts = (
		label: string,
		project: string,
		t: { tabSessionId: string; exitedAt: string; idleMinutes: number },
		noticeText: string,
	) => {
		// 强同步（2026-11-08）：自退即释放持有 + 台账相位 exited
		// P3a：tombstone 不再写台账/registry——tab 侧已发 exit 事件（释放判定
		// 由投影 fold）；此处只保留卡面/撤问题等机器侧效果。
		const dropped = board.removeByTabSession(t.tabSessionId);
		const details: TombstoneDetails = {
			sessionId: t.tabSessionId,
			tabLabel: label,
			tabProject: project,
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
		refreshQuestionStatus(s);
		notifyQuiet(
			s.lastCtx ?? {},
			`tab ${label} 空闲 ${t.idleMinutes} 分钟已自退${dropped ? `（带走 ${dropped} 条未答问题）` : ""}`,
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
	void releaseTabPhase;

	/* -------------------------------------------------------------- */
	/* Origin-side: mailbox polling                                     */
	/* -------------------------------------------------------------- */

	// 僵尸轮询器修复单（2026-11-21）：句柄入 s（session_shutdown 全停 / session_start
	// 重绑 / onDownlink stale 自毙三者的操作面）；启动动作色装成函数侭 session_start 重绑。
	const startMailboxPoll = (): void => {
		s.mailboxPoll?.stop();
		s.mailboxPoll = startPolling({
		dir: s.mailboxDir,
		...(s.mailboxIntervalMs ? { intervalMs: s.mailboxIntervalMs } : {}),
		getSessionId: () => s.mySessionId || undefined,
		// 总线统一单（2026-11-26 终态）：deliver 投递改由事件游标驱动——每 tick
		// 从事件流按游标拉增量（collectDeliverEvents 全量扫后按 lastSeenEventAt
		// 过滤），投影收信；事件流 append-only，游标即本会话消费水位。mail poll
		// 保留 watchdog/urgent/tab-error 三个系统通知通道 + downlink 认领（过渡）。
		onTick(sessionId) {
			// deliver 事件游标拉取（终态读侧）：全量读后按事件水位增量投影。
			try {
				const all = collectDeliverEvents(resolveStateRoot());
				for (const e of all) {
					if (s.lastDeliverEventAt && e.at <= s.lastDeliverEventAt) continue;
					receiveDeliverEvent(e);
				}
				const last = all[all.length - 1];
				if (last) s.lastDeliverEventAt = last.at;
			} catch (err) {
				debugLog("[pi-tab-orchestra bus]", `deliver event projection failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			// 单 1 必修 4：孤儿信封清收（兼容期残留）；只清 kind=delivery，不碰 downlink/报告。
			try {
				const known = new Set<string>([sessionId]);
				// origin-retire 单：已知集合 = registry 各行 sessionId（出身字段退役）。
				for (const t of openRegistry().load()) if (t.sessionId) known.add(t.sessionId);
				sweepOrphanDeliveries(s.mailboxDir, known, (mail) => {
					emitEvent(
						{
							type: "void",
							tab: mail.from.label,
							project: mail.from.project,
							...(mail.delivery?.tabSessionId ? { sessionId: mail.delivery.tabSessionId } : {}),
							// board-ledger-unify 单③b：void 键统一 recordId（文档正本字段；
							// 读侧双字段兼容吃历史存量 deliveryId 键事件）。
							recordId: mail.id,
							reason: "unknown-origin",
							kind: mail.delivery?.kind,
							by: "mailbox-sweep",
						},
						{ stateRoot: resolveStateRoot() },
					);
					debugLog("[pi-tab-orchestra mailbox]", `voided orphan delivery ${mail.id} (${mail.from.label})`);
				});
			} catch (err) {
				debugLog("[pi-tab-orchestra mailbox]", `orphan sweep failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
		onMail(mail) {
			// 补录十三②：settle 投递直通用户——卡片渲染（零上下文占用）+ 懒注入队列。
			// 总线统一单（2026-11-26 终态）：delivery 信封生产者已退役——不再消费
			// 信封投递；投递改由 deliver 事件投影驱动（drainDeliverEvents，见下）。
			if (mail.kind === "delivery") {
				// 总线统一单（2026-11-26）：tab 侧 settle 投递已纯事件化（writeDeliverEvent），
				// 信封不再是投递数据源；但扩展生产的系统通知（tombstone/watchdog/tab-error
				// 子类）仍经信封到达——这两类照常进事实管线，只有 tab 生产的
				//（kind 结论/提问/中间叙述）信封退役丢弃。
				if (mail.delivery?.kind === "系统通知") {
					const p = projectDeliverEvent(resolveStateRoot(), {
						v: 1,
						id: mail.id,
						at: mail.at,
						type: "deliver",
						tab: mail.from.label,
						project: mail.from.project,
						by: "system",
						deliveryId: mail.id,
						kind: mail.delivery.kind,
						settledAt: mail.at,
						sessionId: mail.delivery.tabSessionId || `system-${mail.id}`,
						system: mail.delivery.system,
					} as TabEvent);
					if (p) {
						if (!seenDeliveries.has(p.deliveryId)) {
							seenDeliveries.add(p.deliveryId);
							receiveDeliveryFacts(p, { system: mail.delivery.system });
						}
						try { deleteMail(s.mailboxDir, mail.id); } catch { /* 已消失：幂等 */ }
						return;
					}
				}
				notifyQuiet(s.lastCtx, `[mailbox] 旧式 delivery 信封已退役（总线统一单），丢弃 ${mail.id}（${mail.from.label}）`, "warning");
				return;
			}
			// tab 空闲自退留痕：生产者已退役（13d228a ⑤ 自退留痕=看板事件，
			// bus-mailbox-retire 删旧式解析与 kind 联合成员）；机械侧效果走
			// delivery 信封 tombstone 子类。旧文件残信由下方未知-kind 兖底
			// debugLog 留痕丢弃（防静默蒸发）。
			// P9 watchdog 告警：正文自带 [watchdog] 抬头与 event id，直接注入
			// （不走 [report from tab] 前缀，避免被台账误认为 tab 回执）。
			// 异常态暂停（角色修复单②）：本会话上一回合 LLM 失败且用户未再发话 →
			// watchdog 唤醒同样短路（事件留痕），错误滚屏不经 watchdog 通道继续灌。
			if (mail.kind === "watchdog") {
				const pauseReason = errorPauseRejectReason(s.mySessionId);
				if (pauseReason) {
					emitEvent(
						{ type: "wake-gate", reason: `error-pause:${pauseReason}`, source: "watchdog", by: "board" },
						{ stateRoot: resolveStateRoot() },
					);
					return;
				}
				piSend(() => pi.sendUserMessage(mail.report ?? "", { deliverAs: "followUp" }));
				return;
			}
			// 紧急唤醒通道（2026-11-12 讨论留痕落地）：tab 侧唯一允许直接唤醒 origin
			// 回合的通道——封闭理由码 + 一句话事实（isDeliverable 已验枚举/正文/路由），
			// 落 urgent-wake 事件留痕（节流/每日上限已在 tab 侧机械判定），直接唤醒。
			if (mail.kind === "urgent" && mail.urgent) {
				emitEvent(
					{
						type: "urgent-wake",
						tab: mail.from.label,
						project: mail.from.project,
						...(mail.urgent.tabSessionId ? { sessionId: mail.urgent.tabSessionId } : {}),
						deliveryId: mail.id,
						reason: mail.urgent.reason,
						fact: mail.urgent.fact,
						by: "tab",
					},
					{ stateRoot: resolveStateRoot() },
				);
				piSend(() =>
					pi.sendUserMessage(
						formatUrgentWakeBody(mail.from.label, mail.from.project, mail.urgent!),
						{ deliverAs: "followUp" },
					),
				);
				return;
			}
			// 补录四②：tab 侧源头错误邮件（携带错误原文），同样直接注入不起前置加工。
			if (mail.kind === "tab-error" && mail.error) {
				piSend(() =>
					pi.sendUserMessage(formatErrorMailBody(mail.from.label, mail.from.project, mail.error!), { deliverAs: "followUp" }),
				);
				return;
			}
			// 旧式报告/老 tombstone/未认 kind 信封统一兜底（2026-11-11 拍板 +
			// bus-mailbox-retire）：回执已机械化（deliver 事件），无生产者，丢弃；
			// debugLog 留痕防未来新 kind 静默蒸发。
			debugLog("[pi-tab-orchestra mailbox]", `未认 kind 信封丢弃（kind:${mail.kind ?? "report"}） ${mail.id}（${mail.from.label}）`);
			notifyQuiet(s.lastCtx, `[mailbox] 旧式报告邮件已退役（补录十三），丢弃 ${mail.id}（${mail.from.label}）`, "warning");
		},
		// §2.1/§8-9：本会话作为 tab 收到的下行消息（任务书/追加任务）
		// 立即注入为用户回合；上行投递仍在 onMail。
		onDownlink(dl) {
			// Dispatch-context echo unit: record the claimed downlink id (settle
			// receipts stamp inReplyTo).
			s.lastClaimedDownlinkId = dl.id;
			// A-fix (U2 follow-up): the poll claim runs through the SAME tx face as
			// the startup claim (claimDownlinkTx). Stale-ctx self-retire preserved:
			// a stale runtime must stop ticking instead of looping retries.
			let txState: "consumed" | "retry";
			try {
				txState = claimDownlinkTx(dl, s.mailboxDir, { by: "worker:poll-claim" });
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (msg.includes(STALE_CTX_MARK)) {
					// Self-retire beats event writes (unit ruling): stop first, then
					// emit best-effort. The file stays for the revived new instance.
					debugLog(
						"[pi-tab-orchestra mailbox]",
						`stale-ctx injected failure — retiring zombie poller (downlink ${dl.id} left for next runtime)`,
					);
					s.mailboxPoll?.stop();
					s.mailboxPoll = null;
					try {
						emitEvent(
							{ type: "downlink", subtype: "retry", sessionId: dl.targetSessionId, tab: dl.sender.label, downlinkId: dl.id, by: "origin-poll", error: msg, note: "stale-poller-retired" },
							{ stateRoot: resolveStateRoot() },
						);
					} catch (evErr) {
						debugLog("[pi-tab-orchestra mailbox]", `stale-retry event write failed: ${evErr instanceof Error ? evErr.message : String(evErr)}`);
					}
					return "retry";
				}
				throw err;
			}
			// Stale-process detectability (unit 40, in-process, no external probes):
			// compare the version fingerprint after the injection. Fire-and-forget.
			reportDownlinkVersionDrift(dl, {
				notify: (msg) => notifyQuiet(s.lastCtx, msg, "warning"),
			});
			// B-fix (U2 follow-up): the settle face runs IN THE SAME TICK. The old
			// agent_start scan keyed off an in-memory accept index - lost on reload,
			// so LANDED/SETTLED stopped advancing and chains stalled in ACCEPTED for
			// hours (first-night evidence). The ledger + session entries are both
			// durable facts here; never ahead of them (design DELIVERY-LOOP §2).
			settleLandedInTick(dl);
			return txState;
		},
		onTxEvent(ev) {
			emitEvent(ev as never, { stateRoot: resolveStateRoot() });
		},
		});
	};
	startMailboxPoll(); // 注册即首启（无会话时 getSessionId 为空，tick 空转，行为同旧版）

	// 机械摘要（2026-11-11 未读层）：正文首非空行截断 ~40 字，零 LLM。
	function mechanicalSummary(text: string): string {
		const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
		return line.length > 40 ? `${line.slice(0, 40)}…` : line;
	}
}
