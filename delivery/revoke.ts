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
}

export interface RevokeDecision {
	ok: boolean;
	/** 失败原因（ok=false 时）。 */
	error?: string;
	outcome?: RevokeOutcome;
	downlinkId?: string;
	/** true = 该 id 已有 revoke 事件，本次为幂等 no-op。 */
	idempotent?: boolean;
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
		if (e.type === "downlink" && typeof e["downlinkId"] === "string") emittedDownlinkIds.add(e["downlinkId"] as string);
		else if (e.type === "revoke" && typeof e["downlinkId"] === "string") revokedIds.add(e["downlinkId"] as string);
	}
	const id = i.deliveryId;
	if (id) {
		if (revokedIds.has(id)) {
			return { ok: true, outcome: "notified", downlinkId: id, idempotent: true };
		}
		if (i.pending.some((d) => d.id === id)) return { ok: true, outcome: "unconsumed", downlinkId: id };
		if (emittedDownlinkIds.has(id)) return { ok: true, outcome: "notified", downlinkId: id };
		return { ok: false, error: `no downlink with id ${id} (unknown deliveryId)` };
	}
	// 缺省语义：该 tab 最新一条未消费下行（队列按文件名排序，末尾 = 最新）。
	if (i.pending.length === 0) {
		return {
			ok: false,
			error:
				"no unconsumed downlink in this tab's queue (nothing to fully retract); " +
				"pass deliveryId to send a revoke notice for an already-consumed downlink",
		};
	}
	const latest = i.pending[i.pending.length - 1]!;
	if (revokedIds.has(latest.id)) return { ok: true, outcome: "unconsumed", downlinkId: latest.id, idempotent: true };
	return { ok: true, outcome: "unconsumed", downlinkId: latest.id };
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
	now?: () => Date;
}

export interface RevokeExecution {
	/** unconsumed = 队列条目已物理移除；notified = [revoke] 通知已入队（返回信封）。 */
	outcome: RevokeOutcome;
	downlinkId: string;
	/** notified 路径入队的通知信封（unconsumed 无）。 */
	notice?: DownlinkEnvelope;
}

/**
 * 执行作废（IO 层）：unconsumed → 队列文件 unlink（未消费条目允许物理移除，
 * worker 零感知）；notified → 追加一条 [revoke] 前缀 downlink（原消息不动，
 * 机械层只保证标记可达）。幂等决策（idempotent）不产生任何副作用。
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
		return { outcome: "unconsumed", downlinkId: decision.downlinkId };
	}
	const notice = writeDownlink(i.dir, {
		targetSessionId: i.sessionId,
		sender: i.sender,
		text: formatRevokeNotice(decision.downlinkId, i.reason),
		at: (i.now ?? (() => new Date()))().toISOString(),
	});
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

/** 回执文案（工具返回；三态口径：已撤回 / 已通知 / 已无法作废仅通知）。 */
export function revokeResultText(r: RevokeExecution, opts: { label: string; reason?: string; idempotent?: boolean }): string {
	const prefix = opts.idempotent ? "(no-op; already revoked) " : "";
	if (r.outcome === "unconsumed") {
		return (
			`${prefix}Revoked ${r.downlinkId} from ${opts.label}: the unconsumed downlink was removed from the queue ` +
			"physically — the tab will never see it (zero perception). You may send a revised message via tab_message or nothing at all." +
			(opts.reason ? ` Reason: ${opts.reason}` : "")
		);
	}
	return (
		`${prefix}Revoked ${r.downlinkId} from ${opts.label}: it was already consumed (injected/started), so it cannot be fully retracted — ` +
		"a [revoke] notice was queued instead; the tab-side agent decides how to handle any work in progress." +
		(opts.reason ? ` Reason: ${opts.reason}` : "")
	);
}

/** listDownlinksFor 转出口（工具层 import 收敛；测试/调用方也可直用）。 */
export { listDownlinksFor };
