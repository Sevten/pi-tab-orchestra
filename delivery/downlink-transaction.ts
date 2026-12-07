/**
 * downlink-transaction.ts — downlink 注入事务化（2026-11-20 事故单）。
 *
 * 事故形态（真机实证 2026-11-20 19:26 route 信）：mailbox tick 里
 * `onDownlink(dl)` 返回后 `finally { discardDownlink }` 立即删文件——
 * 注入失败/被 compaction 吞 → 消息永久丢失且不可对账。
 *
 * 事务语义（替代「消费即删」）：
 *   ① 消费。文件在（恰好一次：删完即不再是待注入项）。
 *   ② 注入确认 = 本进程会话文件出现含 downlinkId 标记的用户消息条目。
 *      pi.sendUserMessage(followUp) 排队成功 ≠ 落地（实测排队的消息可被
 *      compaction 吞掉，prompt() 会话文件侧无「已排队」可同步观察的记录），
 *      故确认采用 marker 核销：注入时先 appendEntry 落 pending 自定义条目
 *      （会话文件持久化，compaction 不丢），消息落地后本扩展 turn_start
 *      核销。确认判据 = 会话 entries 里存在该 downlinkId 的核销标记。
 *   ③ 文件删除仅发生在确认成功后；未确认的下一 tick 重注入（downlinkId
 *      去重防双投）。补偿删除：会话里已有核销标记但文件还在的残留直接删。
 *
 * 事件（损失可对账）：consume(by:"origin-poll") = 注入成功；downlink-retry
 * （事件族 via type:"downlink" subtype:"retry"）= 注入失败/待确认重注入。
 */

import { randomUUID } from "node:crypto";
import { emitEvent } from "../core/events.ts";

/** 注入 pending 自定义条目类型（会话 entries 侧事务标记，先于注入落盘）。 */
export const DL_PENDING_ENTRY = "dl-pending";
/** 注入核销自定义条目类型（turn_start 确认消息已进入会话历史后落）。 */
export const DL_CONFIRM_ENTRY = "dl-confirm";
/**
 * Revoke custom entry type (revoke fourth-state fix, 2026-12-07): appended
 * (append-only) to the session entries when an unconsumed downlink is revoked,
 * pointing at the retracted pending marker. When the injected message still
 * sits in the followUp queue (injected but not landed), the landed-text check
 * (messageTextInEntries) never matches and confirm never fires; this marker
 * makes the injection-state check treat that pending as settled, blocking
 * tick reinjection / claim redelivery from breaking zero perception.
 */
export const DL_REVOKE_ENTRY = "dl-revoke";

/** 会话条目最小形状（本模块只关心 type/customType/data/message）。 */
export interface EntryLike {
	type?: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; content?: unknown };
	id?: string;
}

/** pending/confirm 条目的 data 形状。 */
export interface DlMarkerData {
	downlinkId: string;
	at: string;
	/** 注入正文（截断存证，confirm 只在会话真有该正文时才核销）。 */
	text?: string;
}

/** Revoke marker data shape (points at the retracted pending marker; downlinkId = the revoked downlink id). */
export interface DlRevokeMarkerData {
	downlinkId: string;
	at: string;
}

export function collectConfirmedIds(entries: readonly EntryLike[]): Set<string> {
	const out = new Set<string>();
	for (const e of entries) {
		if (e?.type === "custom" && e.customType === DL_CONFIRM_ENTRY) {
			const d = e.data as DlMarkerData | undefined;
			if (d && typeof d.downlinkId === "string") out.add(d.downlinkId);
		}
	}
	return out;
}

/** Set of downlinkIds revoked in session entries (dl-revoke markers); pure function. */
export function collectRevokedIds(entries: readonly EntryLike[]): Set<string> {
	const out = new Set<string>();
	for (const e of entries) {
		if (e?.type === "custom" && e.customType === DL_REVOKE_ENTRY) {
			const d = e.data as DlRevokeMarkerData | undefined;
			if (d && typeof d.downlinkId === "string") out.add(d.downlinkId);
		}
	}
	return out;
}

/** 会话条目列表里是否已含指定 downlinkId 的用户消息正文（落地证据）。 */
export function messageTextInEntries(entries: readonly EntryLike[], text: string): boolean {
	for (const e of entries) {
		if (e?.type !== "message" || e.message?.role !== "user") continue;
		const content = e.message.content;
		if (typeof content === "string" && content.includes(text)) return true;
		if (Array.isArray(content)) {
			for (const part of content) {
				if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string" && (part as { text: string }).text.includes(text)) {
					return true;
				}
			}
		}
	}
	return false;
}

/** 取会话文件里最后一个该 downlinkId 的 pending 标记；无则 null。 */
function lastPending(entries: readonly EntryLike[], downlinkId: string): DlMarkerData | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e?.type === "custom" && e.customType === DL_PENDING_ENTRY) {
			const d = e.data as DlMarkerData | undefined;
			if (d?.downlinkId === downlinkId && typeof d.at === "string") return d;
		}
	}
	return null;
}

/** 快照式 entries 供给（每 tick 现取，绝缓存 stale 引用）。 */
export type EntriesProvider = () => readonly EntryLike[];

/** 某条 downlink 在会话 entries 侧的注入痕迹（claim 与 poll 共用判定，2026-11-21 双投修复单）。 */
export interface DownlinkInjectionState {
	/** 已有 confirm 核销标记。 */
	confirmed: boolean;
	/** 注入正文已落地为用户消息。 */
	landed: boolean;
	/** 已有 pending 注入标记（上一 tick/上一实例已尝试注入、待核销）。 */
	pending: boolean;
	/** Revoked (dl-revoke marker present): the dispatch side voided this injection; no path may deliver it again (revoke fourth-state fix). */
	revoked: boolean;
}

/** 按会话 entries 判定某 downlink 的注入痕迹状态（claim/poll 两条路径共用）。 */
export function downlinkInjectionState(entries: readonly EntryLike[], downlinkId: string, text: string): DownlinkInjectionState {
	return {
		confirmed: collectConfirmedIds(entries).has(downlinkId),
		landed: messageTextInEntries(entries, text),
		pending: lastPending(entries, downlinkId) !== null,
		revoked: collectRevokedIds(entries).has(downlinkId),
	};
}

/** 是否已有同 downlinkId 的注入痕迹（pending/confirm/正文任一在即视为已注入，防双投）。 */
export function downlinkAlreadyInjected(entries: readonly EntryLike[], downlinkId: string, text: string): boolean {
	const st = downlinkInjectionState(entries, downlinkId, text);
	return st.confirmed || st.landed || st.pending || st.revoked;
}

/** 注入执行器（生产 = pi.sendUserMessage(followUp)）。抛错/拒绝即注入失败。 */
export type InjectFn = (dl: import("./downlink.ts").DownlinkEnvelope) => void;

export interface DownlinkTxOptions {
	/** 快照式取会话 entries（含 pending/confirm 标记与用户消息）。 */
	getEntries: EntriesProvider;
	/** 注入一条下行消息（pi.sendUserMessage(formatDownlinkMessage(dl), followUp)）。 */
	inject: InjectFn;
	/** 追加 pending 标记条目（生产 = pi.appendEntry；text 截断存证）。 */
	appendPending: (downlinkId: string, text?: string) => void;
	/** 追加 confirm 核销条目（生产 = pi.appendEntry）。 */
	appendConfirm: (downlinkId: string) => void;
	/** 消费（删除队列文件）。确认成功后调用。 */
	discard: (downlinkId: string) => void;
	/** 队列文件是否仍在（幂等重注入判据）。 */
	pending: (downlinkId: string) => boolean;
	/** 事件落点（生产 = emitEvent + stateRoot）。 */
	emit: (ev: Record<string, unknown>) => void;
	/**
	 * 重注入门（可选，生产 = isIdle && !hasPendingMessages）：首次注入后
	 * 仍有 pending 标记且正文未落地时，仅当本门放行才重注入——排队中的
	 * followUp 合法存在（回合在跑），只在「空闲且队列空」时才判定上一条
	 * 已被 compaction 吞掉，避免向队列重复灌副本。 */
	mayReinject?: () => boolean;
	/** 供测试/调用方观测，可缺省。 */
	now?: () => string;
}


/** 事务状态：consumed = 已确认+删除；retry = 本轮注入失败/待确认。 */
export interface DownlinkTxResult {
	downlinkId: string;
	state: "consumed" | "retry";
	reason?: string;
}

/**
 * 逐条执行 downlink 注入事务。**不吞错**：调用方（mailbox tick）对本次
 * tick 整体兜错——tick 吞错的既有行为只该保护「目录消失」类场地故障，
 * 不该把注入失败也藏掉（那正是本次事故的对账盲区）。
 */
export function processDownlinkTx(
	dl: import("./downlink.ts").DownlinkEnvelope,
	opts: DownlinkTxOptions,
): DownlinkTxResult {
	const entries = opts.getEntries();
	// 注入痕迹一次判定（claim/poll 共用判定，2026-11-21 双投修复单）。
	const inj = downlinkInjectionState(entries, dl.id, dl.text);
	// ③ 补偿删除：已确认但文件残留（确认与删除之间崩溃的窗口）。
	if (inj.confirmed) {
		if (opts.pending(dl.id)) opts.discard(dl.id);
		return { downlinkId: dl.id, state: "consumed", reason: "already-confirmed" };
	}
	// Revoked (fourth state): the dispatch side voided this downlink - the tick
	// discards the queue file (if still present), never injects or reinjects
	// (zero perception); the leftover pending marker is closed by the dl-revoke entry.
	if (inj.revoked) {
		if (opts.pending(dl.id)) opts.discard(dl.id);
		opts.emit({
			type: "downlink",
			subtype: "skip",
			sessionId: dl.targetSessionId,
			tab: dl.sender.label,
			downlinkId: dl.id,
			by: "origin-poll",
			note: "revoked-skip",
		});
		return { downlinkId: dl.id, state: "consumed", reason: "revoked" };
	}
	if (inj.landed) {
		// 消息已落地但核销标记缺失（注入后进程在 turn 核销前重启）：
		// 补核销 + 补偿删除，不重注入（downlinkId/正文去重防双投）。
		opts.appendConfirm(dl.id);
		if (opts.pending(dl.id)) opts.discard(dl.id);
		opts.emit({
			type: "consume",
			sessionId: dl.targetSessionId,
			tab: dl.sender.label,
			messageId: dl.id,
			by: "origin-poll",
			downlinkId: dl.id,
			confirmed: "landed-text",
		});
		return { downlinkId: dl.id, state: "consumed", reason: "landed" };
	}
	// 注入：pending 标记先落盘（消息排队被吞也有线索），再交 sendUserMessage。
	// 重复 tick 去重：已有 pending 标记 = 上一 tick 已尝试注入，仅当
	// mayReinject() 放行（空闲且队列空 = 排队的消息已被 compaction 吞掉）
	// 才重注入；回合在跑/队列非空时保持待确认，不向队列重复灌副本。
	const alreadyAttempted = inj.pending;
	if (alreadyAttempted && !(opts.mayReinject?.() ?? true)) {
		return { downlinkId: dl.id, state: "retry", reason: "awaiting-confirm" };
	}
	try {
		opts.appendPending(dl.id, dl.text.length > 200 ? `${dl.text.slice(0, 200)}…` : dl.text);
		opts.inject(dl);
	} catch (err) {
		opts.emit({
			type: "downlink",
			subtype: "retry",
			sessionId: dl.targetSessionId,
			tab: dl.sender.label,
			downlinkId: dl.id,
			by: "origin-poll",
			error: err instanceof Error ? err.message : String(err),
		});
		// 文件保留：下一 tick 重注入。
		return { downlinkId: dl.id, state: "retry", reason: "inject-threw" };
	}
	// 队列接受 ≠ 落地（实测 compaction 可吞排队的 followUp）。判定口径：
	// 本进程 sendUserMessage 走 prompt()（agent-session.js:1848，扩展调用
	// fire-and-forget），会话文件侧没有「已排队」可同步观察的记录；故
	// 注入后立即判 entries 增量不可靠，留待下一 tick 按 confirm 核销。
	// 本轮视为「已注入待确认」：文件保留 + retry 事件留痕（by origin-poll），
	// 下一 tick 由本函数的 landed/confirmed 分支收口（consume 事件）。
	opts.emit({
		type: "downlink",
		subtype: alreadyAttempted ? "reinjected" : "retry",
		sessionId: dl.targetSessionId,
		tab: dl.sender.label,
		downlinkId: dl.id,
		by: "origin-poll",
		note: alreadyAttempted ? "reinject-after-loss" : "injected-await-confirm",
	});
	return { downlinkId: dl.id, state: "retry", reason: "injected-await-confirm" };
}

/* ------------------------------------------------------------------ */
/* 会话条目侧标记（pi.appendEntry 的薄封装，供 handlers 用）            */
/* ------------------------------------------------------------------ */

/** 生产 appendEntry 依赖的最小 pi 形状。 */
export interface AppendEntryLike {
	appendEntry(customType: string, data?: unknown): void;
}

export function writePendingMarker(
	pi: AppendEntryLike,
	downlinkId: string,
	text?: string,
	now = new Date(),
): void {
	pi.appendEntry(DL_PENDING_ENTRY, { downlinkId, at: now.toISOString(), ...(text ? { text } : {}) } satisfies DlMarkerData);
}

export function writeConfirmMarker(pi: AppendEntryLike, downlinkId: string, now = new Date()): void {
	pi.appendEntry(DL_CONFIRM_ENTRY, { downlinkId, at: now.toISOString() } satisfies DlMarkerData);
}

/**
 * Persist a revoke (revoke fourth-state fix, 2026-12-07): the unconsumed
 * revoke path appends a dl-revoke entry to the session entries so the
 * injection-state check treats that pending as settled - if the message still
 * sits in the followUp queue (injected but not landed), confirm never fires
 * and without this marker the tick would reinject (zero perception broken).
 * Idempotent: duplicate appends are just harmless duplicate evidence.
 */
export function writeRevokeMarker(pi: AppendEntryLike, downlinkId: string, now = new Date()): void {
	pi.appendEntry(DL_REVOKE_ENTRY, { downlinkId, at: now.toISOString() } satisfies DlRevokeMarkerData);
}

/**
 * agent_start / turn_start mechanical reconcile: only when the pending
 * marker's recorded text actually appears as a user message in the session
 * entries is confirm written (idempotent). Zero LLM. Swallowed messages are
 * NOT confirmed - they stay pending for the tick's mayReinject gate.
 * Revoked pendings (dl-revoke present) are skipped: never landing after a
 * revoke is the expected shape - no confirm, no reinjection.
 */
export function reconcilePendingMarkers(
	pi: AppendEntryLike,
	getEntries: EntriesProvider,
): number {
	const entries = getEntries();
	const confirmed = collectConfirmedIds(entries);
	let n = 0;
	for (const e of entries) {
		if (e?.type !== "custom" || e.customType !== DL_PENDING_ENTRY) continue;
		const d = e.data as DlMarkerData | undefined;
		if (!d || typeof d.downlinkId !== "string" || confirmed.has(d.downlinkId)) continue;
		// Revoked pending: never confirmed (the text must not land); reconcile treats it as closed.
		if (collectRevokedIds(entries).has(d.downlinkId)) continue;
		// 落地判据：会话里有含存证正文的用户消息。无 text 存证的旧标记
		// （理论不存在，保守跳过）不核销，交给 tick 主路径收口。
		if (d.text && messageTextInEntries(entries, d.text)) {
			writeConfirmMarker(pi, d.downlinkId);
			confirmed.add(d.downlinkId);
			n++;
		}
	}
	return n;
}

/** 测试辅助：临时条目收集器（生产不使用）。 */
export function makeTestMarkerSink(): { pi: AppendEntryLike; entries: EntryLike[] } {
	const entries: EntryLike[] = [];
	return {
		entries,
		pi: {
			appendEntry(customType: string, data?: unknown) {
				entries.push({ type: "custom", customType, data, id: randomUUID() });
			},
		},
	};
}

/** stateRoot 事件落点（emitEvent 薄封装，供 handlers 组装 opts.emit）。 */
export function makeEmitEventFn(stateRoot: string): (ev: Record<string, unknown>) => void {
	return (ev) => emitEvent(ev as never, { stateRoot });
}
