/**
 * revoke.ts — 下行消息作废（dispatch-revoke 单，2026-11-24 用户拍板「现在派」）。
 *
 * 语义（用户重定义原话要点：「完完全全的撤回……当还没有被消费时，可以无条件
 * 撤回，重新修改再发出或者干脆不发出」）——两种时态两种处置：
 *
 * ① **未消费**（队列文件还在，worker 未 claim/注入）：无条件**完全撤回**——
 *    物理移除队列条目（append-only 约束只适用于已投递邮件；未消费的排队条目
 *    从未进入投递语义，允许删除）。撤回后 PM 可重发新消息或干脆不发，
 *    worker 侧零感知。
 * ② **已消费**（已注入对话/已开工）：标记仍可达——作为一条普通 downlink
 *    （带 [revoke] 前缀）注入，由 worker 侧 LLM 判断半成品处置；机械层只
 *    保证标记可达，不做智能。
 *
 * 回执三态（工具文案口径）：已撤回（未消费，物理移除）/ 已通知（已消费，
 * 作废通知已入队）/ 无法作废（已消费且开工——与已通知同为通知路径，文案区分）。
 *
 * 幂等：同一 downlinkId 已有 revoke 事件时，重复 revoke 是 no-op（返回原 outcome）。
 *
 * append-only 纪律：本模块对 mailbox 只做「未消费下行队列条目的 unlink」，
 * 不改写任何已投递邮件（上行 delivery 邮件不在此管）。
 */

import { discardDownlink, writeDownlink, listDownlinksFor, type DownlinkEnvelope } from "./downlink.ts";
import { recordBirth } from "../domain/delivery/ledger.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";
import { getBlob } from "../core/events.ts";
import type { TabEvent } from "../core/events.ts";

/** 回执三态的机械两值：unconsumed = 已撤回（物理移除）；notified = 已通知。 */
export type RevokeOutcome = "unconsumed" | "notified";

/** 决策输入：目标会话当前队列 + 全量事件（幂等/已消费判定）。 */
export interface RevokeDecisionInput {
	/** 目标 tab 会话当前未消费下行队列（listDownlinksFor 现取）。 */
	pending: readonly DownlinkEnvelope[];
	/** 全量 tab 事件（readAllTabEvents；downlink/consume/revoke 三类被消费）。 */
	events: readonly TabEvent[];
	/** 显式目标 downlinkId；缺省 = 该 tab 最新一条未消费下行。 */
	deliveryId?: string;
	/** 目标会话 id（query 模式与报错分型用：事件按 session 过滤，防跨会话误判）。 */
	sessionId?: string;
}

export interface RevokeDecision {
	ok: boolean;
	/** 失败原因（ok=false 时）。 */
	error?: string;
	outcome?: RevokeOutcome;
	downlinkId?: string;
	/** true = 该 id 已有 revoke 事件，本次为幂等 no-op。 */
	idempotent?: boolean;
	/**
	 * true = 该 id 已有 downlink 事件（曾被注入过；unconsumed 决策附带）。
	 * revoke 第四态修复单：已注入未 landed 的副本仍可能在撤回后落地（pi 无
	 * 选择性清队列的 API），此时即使会话标记已落也不得声称完全撤回/零感知。
	 */
	injected?: boolean;
}

/**
 * 作废决策（纯函数，零 IO）：三时态判定 + 幂等短路。
 *   - deliveryId 显式给定：队列在 → unconsumed；队列不在但 downlink 事件在
 *     （已消费/注入中）→ notified；事件也无 → unknown-id 报错。
 *   - deliveryId 缺省：队列最新一条 → unconsumed；队列空 → 报错（提示显式
 *     传 deliveryId 走通知路径）。
 *   - 已有 revoke 事件的 id → 幂等 no-op（沿用原 outcome）。
 */
export function planRevoke(i: RevokeDecisionInput): RevokeDecision {
	const emittedDownlinkIds = new Set<string>();
	const revokedIds = new Set<string>();
	for (const e of i.events) {
		// sessionId 在场时事件按会话过滤（报错分型/幂等判定不跨会话误吸）。
		if (i.sessionId !== undefined && e.sessionId !== i.sessionId) continue;
		if (e.type === "downlink" && typeof e["downlinkId"] === "string") emittedDownlinkIds.add(e["downlinkId"] as string);
		else if (e.type === "revoke" && typeof e["downlinkId"] === "string") revokedIds.add(e["downlinkId"] as string);
	}
	const id = i.deliveryId;
	if (id) {
		if (revokedIds.has(id)) {
			return { ok: true, outcome: "notified", downlinkId: id, idempotent: true };
		}
		if (i.pending.some((d) => d.id === id))
			return { ok: true, outcome: "unconsumed", downlinkId: id, injected: emittedDownlinkIds.has(id) };
		if (emittedDownlinkIds.has(id)) return { ok: true, outcome: "notified", downlinkId: id };
		return {
			ok: false,
			error:
				`no downlink with id ${id} (unknown deliveryId)。结论：未找到该下行，未产生任何撤回动作。下一步：` +
				// 报错分型（revoke-query-mode 单，2026-11-27）：steer 注入不经下行队列索引，
				// 每个报错告诉调用者下一步怎么走。
				"若为 tab_steer 注入的消息，其不经下行队列索引，无法通过本工具撤回——请直接派发替换任务书；否则先 query:true 查下行三态清单核对 id",
		};
	}
	// 缺省语义：该 tab 最新一条未消费下行（队列按文件名排序，末尾 = 最新）。
	if (i.pending.length === 0) {
		// 报错分型（revoke-query-mode 单，2026-11-27）：说结论不说「撤不了」。
		// 有 downlink 事件（最新任务书已消费注入）→ 引导通知路径；完全无下行记录 → 如实说。
		if (emittedDownlinkIds.size > 0) {
			return {
				ok: false,
				error:
					"该 tab 无未消费下行（最新任务书已消费注入），物理撤回不可用。下一步：如需作废已注入消息请传 deliveryId 发 [revoke] 通知（不构成停止指令；要停工请用 tab_steer/tab_abort），或先 query:true 查下行三态清单",
			};
		}
		return { ok: false, error: "该 tab 无下行记录，未产生任何撤回动作。下一步：先用 tab_message 派任务书建立下行，再谈撤回" };
	}
	const latest = i.pending[i.pending.length - 1]!;
	if (revokedIds.has(latest.id)) return { ok: true, outcome: "unconsumed", downlinkId: latest.id, idempotent: true };
	return { ok: true, outcome: "unconsumed", downlinkId: latest.id, injected: emittedDownlinkIds.has(latest.id) };
}

export interface RevokeExecutionInput {
	/** mailbox/下行队列目录。 */
	dir: string;
	/** 目标 tab 会话 id（寻址）。 */
	sessionId: string;
	decision: RevokeDecision;
	/** 通知路径的发方（[revoke] downlink 的 sender）。 */
	sender: DownlinkEnvelope["sender"];
	/** 可选作废原因（注入通知正文）。 */
	reason?: string;
	/**
	 * Fourth-state close outcome (revoke fourth-state fix, 2026-12-07;
	 * unconsumed path only). cleared = the dl-revoke session marker is
	 * confirmed (tab-side ctl ack); unreachable = the tab's control plane is
	 * unreachable (older extension build / process exited) so the session-side
	 * pending trace cannot be closed; unknown = unknown outcome.
	 */
	sessionCopy?: "cleared" | "unreachable" | "unknown";
	now?: () => Date;
}

export interface RevokeExecution {
	/** unconsumed = 队列条目已物理移除；notified = [revoke] 通知已入队（返回信封）。 */
	outcome: RevokeOutcome;
	downlinkId: string;
	/** notified 路径入队的通知信封（unconsumed 无）。 */
	notice?: DownlinkEnvelope;
	/** Fourth-state close outcome (unconsumed path; absent = not attempted, reported honestly as unreachable). */
	sessionCopy?: "cleared" | "unreachable" | "unknown" | "injected-not-landed";
}

/**
 * 执行作废（IO 层）：unconsumed → 队列文件 unlink（未消费条目允许物理移除，
 * worker 零感知）；notified → 追加一条 [revoke] 前缀 downlink（原消息不动，
 * 机械层只保证标记可达）。幂等决策（idempotent）不产生任何副作用。
 *
 * Fourth-state close (revoke fourth-state fix, 2026-12-07): the unconsumed
 * path additionally accepts the sessionMarker outcome (whether the tab wrote
 * the dl-revoke session marker via ctl), and the receipt distinguishes
 * fully/partially-retracted accordingly - honest wording; never claim
 * "fully retracted / zero perception" while a live copy may persist.
 */
export function executeRevoke(i: RevokeExecutionInput): RevokeExecution {
	const { decision } = i;
	if (!decision.ok || !decision.downlinkId || !decision.outcome) {
		throw new Error(`executeRevoke on failed decision: ${decision.error ?? "unknown"}`);
	}
	if (decision.idempotent) {
		return { outcome: decision.outcome, downlinkId: decision.downlinkId };
	}
	if (decision.outcome === "unconsumed") {
		// 未消费 = 无条件完全撤回：物理移除队列条目（append-only 约束不适用于
		// 从未投递的排队条目）。discardDownlink 幂等（文件已消失也无害）。
		discardDownlink(i.dir, decision.downlinkId);
		// Injected-but-not-landed (fourth state): pi has no API to selectively
		// drop one queued message, so even with the session marker cleared the
		// copy may still land after the revoke. Zero perception can only be
		// claimed when the downlink was never injected (no downlink event).
		const sessionCopy =
			decision.injected === true
				? ("injected-not-landed" as const)
				: i.sessionCopy;
		return {
			outcome: "unconsumed",
			downlinkId: decision.downlinkId,
			...(sessionCopy ? { sessionCopy } : {}),
		};
	}
	const notice = writeDownlink(i.dir, {
		targetSessionId: i.sessionId,
		sender: i.sender,
		text: formatRevokeNotice(decision.downlinkId, i.reason),
		at: (i.now ?? (() => new Date()))().toISOString(),
	});
	// Birth discipline (single writer, generalized birth rule U2): revoke notices are
	// downlinks too - they claim the same birth event (direct path reaches WRITTEN).
	recordBirth(notice.id, "message", i.sender.sessionId ? `agent:dispatch(${i.sender.sessionId})` : "agent:dispatch", { stateRoot: resolveStateRoot(), reached: "WRITTEN" });
	return { outcome: "notified", downlinkId: decision.downlinkId, notice };
}

/** [revoke] 通知正文（已消费路径：worker 侧 LLM 据此处置半成品）。 */
export function formatRevokeNotice(downlinkId: string, reason?: string): string {
	const head = `[revoke] 已发出的下行消息 ${downlinkId} 已被派方作废`;
	const tail = reason ? `：${reason}` : "。";
	const guide =
		" 若该消息尚未动手：忽略即可；若已开工：停手并清理半成品，在下次回报中交残留报告（机械层只保证本标记可达，处置由你判断）。";
	return `${head}${tail}${guide}`;
}

/** Receipt text (tool return): the unconsumed path distinguishes fully /
 * partially-retracted by the fourth-state close outcome - never claims zero
 * perception while a live session-side trace (injected but not landed) may exist. */
export function revokeResultText(r: RevokeExecution, opts: { label: string; reason?: string; idempotent?: boolean }): string {
	const prefix = opts.idempotent ? "(no-op; already revoked) " : "";
	if (r.outcome === "unconsumed") {
		const queuePart =
			`${prefix}Revoked ${r.downlinkId} from ${opts.label}: the unconsumed downlink was removed from the queue physically. `;
		// Fourth-state close: cleared + never-injected = the only fully-retracted
		// case (queue gone, session marker closed, zero perception). A copy that
		// was already injected but not landed may still land after the revoke (pi
		// cannot selectively drop one queued message) - reported honestly as
		// partially retracted, never fake zero perception.
		const sessionPart =
			r.sessionCopy === "cleared"
				? "fully-retracted: the session-side dl-revoke marker is confirmed (injection state closed; the tab will never see or re-inject it - zero perception). "
				: r.sessionCopy === "injected-not-landed"
					? "partially-retracted: the message was already injected (it may sit in the tab's follow-up queue and will still land; the tab-side agent will see it). The queue entry is gone and the session-side injection marker is closed, so it will not be re-injected or re-delivered afterwards - treat it as delivered-and-voided, not zero perception. "
					: r.sessionCopy === "unknown"
						? "partially-retracted: the session-side marker could not be confirmed (unknown ctl outcome). If the message was already injected but not yet landed, a live copy may persist until it lands; a subsequent poll tick will close it via the revoked marker only after the tab is reachable. "
						: "partially-retracted: the tab's control plane was unreachable, so the session-side injection marker could not be closed. If the message was already injected but not yet landed, a live copy may persist (the UI may still show it and it may land once the tab reaches the mailbox boundary); zero perception is NOT guaranteed. You may re-dispatch a replacement via tab_message. ";
		return queuePart + sessionPart +
			"You may send a revised message via tab_message or nothing at all." +
			(opts.reason ? ` Reason: ${opts.reason}` : "");
	}
	return (
		`${prefix}已消费，无法物理撤回。[revoke] 通知已入队（仅供参考，工人自行解读，不构成停止指令）。下一步按意图选择：①停止工人 → tab_steer「停止当前工作」或 tab_abort；②改指令 → tab_message 派替换任务书（不要指望 revoke）；③仅撤销未消费消息 → 已不可能，无需动作。` +
		(opts.reason ? ` Reason: ${opts.reason}` : "")
	);
}

/** listDownlinksFor 转出口（工具层 import 收敛；测试/调用方也可直用）。 */
export { listDownlinksFor };

/* ------------------------------------------------------------------ */
/* query 只读模式（revoke-query-mode 单，2026-11-27 用户拍板）          */
/* ------------------------------------------------------------------ */

/** 三态清单单条形态。 */
export interface DownlinkQueryItem {
	id: string;
	/** 任务书（task:true）标记。 */
	task?: boolean;
	/** 机械摘要（正文首非空行 ≤40 字，零 LLM）。 */
	summary?: string;
	/** 事件时刻（ISO）；pending 态为队列序位 `#N`。 */
	at?: string;
	/** revoke 事件附带 outcome。 */
	outcome?: string;
	/** revoke 事件附带 reason。 */
	reason?: string;
}

export interface DownlinkQueryInput {
	/** 目标会话 id（事件过滤键）。 */
	sessionId: string;
	/** 当前未消费下行队列（listDownlinksFor 现取后按会话过滤，调用方传入）。 */
	pending: readonly DownlinkEnvelope[];
	/** 全量 tab 事件（readAllTabEvents）。 */
	events: readonly TabEvent[];
	/** blob 还原根（stateRoot；缺省不做摘要还原）。 */
	blobRoot?: string;
	/** blob 读取函数（可注入替身；缺省 core/events getBlob）。 */
	blobRead?: (root: string, ref: string) => string;
	/** 已消费清单条数上限（默认 5，最新在后）。 */
	consumedLimit?: number;
}

export interface DownlinkQueryResult {
	/** 排队中（未消费，按队列序）。 */
	pending: DownlinkQueryItem[];
	/** 已消费（downlink 事件投影 − 当前 pending，最近 K 条）。 */
	consumed: DownlinkQueryItem[];
	/** 已撤回（revoke 事件标记）。 */
	revoked: DownlinkQueryItem[];
}

/** 机械摘要：正文首非空行 ≤40 字（零 LLM）。 */
export function firstLineSummary(text: string | undefined): string {
	const line = (text ?? "").split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
	return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

const summaryFromBlob = (
	root: string | undefined,
	read: ((r: string, ref: string) => string) | undefined,
	ref: unknown,
): string | undefined => {
	if (!root || !read || typeof ref !== "string" || !ref) return undefined;
	try {
		return firstLineSummary(read(root, ref));
	} catch {
		return undefined; // 宁缺勿假
	}
};

/**
 * 下行三态清单（query 只读模式，纯读零副作用零 LLM）：数据源 =
 * listDownlinksFor（pending，队列序）+ 事件流 downlink/revoke 投影（consumed/revoked）。
 * 不碰队列不写事件——撤回通道选择序（CHARTER-PM §四）的先查一步。
 * 判定链与 planRevoke 同源：downlink 事件在场 = 已入队过；revoke 事件在场 =
 * 已撤回（revoked 优先呈现）；仍挂当前 pending 队列 = 未消费。
 */
export function planDownlinkQuery(i: DownlinkQueryInput): DownlinkQueryResult {
	const read = i.blobRead ?? getBlob;
	const pendingIds = new Set(i.pending.map((d) => d.id));
	const revoked = new Map<string, DownlinkQueryItem>();
	const consumed = new Map<string, DownlinkQueryItem>();
	for (const e of i.events) {
		if (e.sessionId !== i.sessionId) continue;
		if (e.type === "revoke" && typeof e["downlinkId"] === "string") {
			revoked.set(e["downlinkId"] as string, {
				id: e["downlinkId"] as string,
				at: e.at,
				...(typeof e["outcome"] === "string" ? { outcome: e["outcome"] as string } : {}),
				...(typeof e["reason"] === "string" ? { reason: e["reason"] as string } : {}),
			});
		} else if (e.type === "downlink" && typeof e["downlinkId"] === "string") {
			const id = e["downlinkId"] as string;
			consumed.set(id, {
				id,
				at: e.at,
				...(e["task"] === true ? { task: true } : {}),
				...(summaryFromBlob(i.blobRoot, read, e["bodyRef"]) !== undefined
					? { summary: summaryFromBlob(i.blobRoot, read, e["bodyRef"]) }
					: {}),
			});
		}
	}
	const pendingEnvelopes: DownlinkQueryItem[] = i.pending.map((d, idx) => ({
		id: d.id,
		...(d.task === true ? { task: true } : {}),
		summary: firstLineSummary(d.text),
		at: `#${idx + 1}`,
	}));
	// 已消费 = downlink 事件投影 − 当前 pending − 已撤回（revoked 优先，未消费撤回的条目不会真正消费）。
	const consumedList = [...consumed.values()].filter((c) => !pendingIds.has(c.id) && !revoked.has(c.id));
	const limit = i.consumedLimit ?? 5;
	return {
		pending: pendingEnvelopes,
		consumed: consumedList.slice(Math.max(0, consumedList.length - limit)),
		revoked: [...revoked.values()],
	};
}

/** query 回执文案（人读三态清单；每态可空）。 */
export function formatDownlinkQueryText(r: DownlinkQueryResult, label: string): string {
	const line = (it: DownlinkQueryItem) =>
		`  - ${it.id}${it.task ? " [任务书]" : ""}${it.summary ? ` · ${it.summary}` : ""}` +
		`${it.at && !it.at.startsWith("#") ? ` · ${it.at}` : ""}${it.reason ? ` · reason: ${it.reason}` : ""}`;
	const parts: string[] = [`下行三态清单（${label}，只读查询，零副作用）：`];
	parts.push(`排队中 ${r.pending.length} 条（未消费，物理撤回可用）：`);
	parts.push(...(r.pending.length ? r.pending.map(line) : ["  （无）"]));
	parts.push(`已消费（最近 ${r.consumed.length} 条）：`);
	parts.push(...(r.consumed.length ? r.consumed.map(line) : ["  （无）"]));
	parts.push(`已撤回 ${r.revoked.length} 条（revoke 事件标记）：`);
	parts.push(...(r.revoked.length ? r.revoked.map(line) : ["  （无）"]));
	parts.push("改已发指令前先看此单：未消费 → 直接 revoke（物理撤回零污染）；已消费 → 派替换任务书，不试 revoke。");
	return parts.join("\n");
}
