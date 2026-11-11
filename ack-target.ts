/**
 * ack-target — 离线处置（offline ack，方案 D）的身份解析（2026-11-11 单 2）。
 *
 * 问题：`tab_ack` 原实现用「windowId → 活窗 registry」寻址，窗口一关 registry 记录
 * 被 reconcile 物理删除 → 「投递还在、tab 不在」这一合法状态被判成「目标不存在」。
 * 结论：写入路径（ackDelivery / ack 事件）从来不需要活窗，**唯一挡路的是寻址**。
 *
 * 本模块把寻址与活性解耦：
 *  - 候选 = 旧台账记录 ∪ 事件投影未处置投递（同一 id 合并，台账优先补 sessionId）；
 *  - 标识四选一：deliveryId（优先）/ label / sessionId / windowId（活窗路径，由调用方
 *    先解析成 label，语义保持旧行为）；
 *  - label / sessionId 命中多条**不做批量**：报错并列出候选 id（v2 逐条 ack）；
 *  - 解析结果自带 tab/sessionId，ack 事件据此落字段，不再依赖活窗记录。
 *
 * 纯函数（无 fs / 无 tmux），供单测直接覆盖。
 */

/** 一条可被处置的投递候选（账本或事件投影）。 */
export interface AckCandidate {
	id: string;
	tab: string;
	sessionId?: string;
	kind?: string;
	settledAt?: string;
	summary?: string;
	disposition?: string;
	voided?: boolean;
	/** 证据来源：台账 / 事件投影 / 两边都有。 */
	source: "ledger" | "event" | "both";
}

/** 台账侧输入（DeliveryRecord 的结构子集）。 */
export interface AckLedgerRecord {
	id: string;
	tab: string;
	sessionId?: string;
	kind?: string;
	settledAt?: string;
	summary?: string;
	disposition?: string;
	voided?: unknown;
}

/** 事件投影侧输入（projection 的 unacked 条目）。 */
export interface AckEventRecord {
	id: string;
	kind?: string;
	settledAt?: string;
	summary?: string;
}

/**
 * 候选并集：台账记录 ∪ 事件投影未处置投递。同 id 合并为一条（source=both），
 * 台账侧的 sessionId/kind/settledAt 优先，事件侧补空缺。
 */
export function mergeAckCandidates(
	tab: string,
	sessionId: string | undefined,
	ledgerRecords: readonly AckLedgerRecord[],
	eventRecords: readonly AckEventRecord[],
): AckCandidate[] {
	const out = new Map<string, AckCandidate>();
	for (const r of ledgerRecords) {
		if (!r?.id) continue;
		out.set(r.id, {
			id: r.id,
			tab: r.tab || tab,
			...(r.sessionId ?? sessionId ? { sessionId: r.sessionId ?? sessionId } : {}),
			...(r.kind ? { kind: r.kind } : {}),
			...(r.settledAt ? { settledAt: r.settledAt } : {}),
			...(r.summary ? { summary: r.summary } : {}),
			...(r.disposition ? { disposition: r.disposition } : {}),
			...(r.voided ? { voided: true } : {}),
			source: "ledger",
		});
	}
	for (const e of eventRecords) {
		if (!e?.id) continue;
		const cur = out.get(e.id);
		if (cur) {
			out.set(e.id, {
				...cur,
				source: "both",
				...(cur.kind ? {} : e.kind ? { kind: e.kind } : {}),
				...(cur.settledAt ? {} : e.settledAt ? { settledAt: e.settledAt } : {}),
				...(cur.summary ? {} : e.summary ? { summary: e.summary } : {}),
			});
			continue;
		}
		out.set(e.id, {
			id: e.id,
			tab,
			...(sessionId ? { sessionId } : {}),
			...(e.kind ? { kind: e.kind } : {}),
			...(e.settledAt ? { settledAt: e.settledAt } : {}),
			...(e.summary ? { summary: e.summary } : {}),
			source: "event",
		});
	}
	return [...out.values()];
}

export interface AckQuery {
	/** 精确投递 id（首选标识）。 */
	deliveryId?: string;
	/** tab 展示标签（已退 tab 也有效）。 */
	label?: string;
	/** tab 会话 id。 */
	sessionId?: string;
	/** 活窗路径解析出的 label（windowId 语义：取该 tab 最新待处置——旧行为兼容）。 */
	liveLabel?: string;
}

export type AckResolution = { ok: true; target: AckCandidate } | { ok: false; error: string };

const bySettledDesc = (a: AckCandidate, b: AckCandidate): number =>
	(a.settledAt ?? "") < (b.settledAt ?? "") ? 1 : (a.settledAt ?? "") > (b.settledAt ?? "") ? -1 : 0;

function pendingOnly(list: AckCandidate[]): AckCandidate[] {
	return list.filter((c) => !c.voided && (c.disposition === undefined || c.disposition === "待处置"));
}

function describe(c: AckCandidate): string {
	return `${c.id}（${c.tab}${c.kind ? ` · ${c.kind}` : ""}${c.settledAt ? ` · ${c.settledAt}` : ""}）`;
}

/**
 * 解析处置目标。优先级：deliveryId → liveLabel（活窗旧行为）→ label → sessionId。
 * 多候选一律报错列候选（不批量、不猜）；未找到明确报错（含未知 windowId 的活窗文案）。
 */
export function resolveAckTarget(q: AckQuery, candidates: readonly AckCandidate[]): AckResolution {
	if (q.deliveryId) {
		const hit = candidates.find((c) => c.id === q.deliveryId);
		if (!hit) return { ok: false, error: `no delivery with id ${q.deliveryId}` };
		if (hit.voided) return { ok: false, error: `delivery ${q.deliveryId} is voided (dead-letter); ack would mix void and disposition` };
		return { ok: true, target: hit };
	}
	if (q.liveLabel) {
		const of = candidates.filter((c) => c.tab === q.liveLabel && !c.voided).sort(bySettledDesc);
		const target = of.find((c) => c.disposition === "待处置" || c.disposition === undefined) ?? of[0];
		if (!target) return { ok: false, error: `no delivery recorded for tab ${q.liveLabel}` };
		return { ok: true, target };
	}
	if (q.label) {
		// 死信（voided）永不可处置——不混用 void 与 ack 语义
		const of = candidates.filter((c) => c.tab === q.label && !c.voided);
		const pool = pendingOnly(of);
		const usable = pool.length > 0 ? pool : of;
		if (usable.length === 0) return { ok: false, error: `no delivery recorded for tab ${q.label}` };
		if (usable.length > 1) {
			return {
				ok: false,
				error:
					`${usable.length} deliveries for ${q.label} — pass deliveryId (one at a time, no batch):\n` +
					usable.sort(bySettledDesc).map((c) => `  - ${describe(c)}${c.summary ? ` · ${c.summary}` : ""}`).join("\n"),
			};
		}
		return { ok: true, target: usable[0]! };
	}
	if (q.sessionId) {
		const of = candidates.filter((c) => c.sessionId === q.sessionId && !c.voided);
		const pool = pendingOnly(of);
		const usable = pool.length > 0 ? pool : of;
		if (usable.length === 0) return { ok: false, error: `no delivery recorded for session ${q.sessionId}` };
		if (usable.length > 1) {
			return {
				ok: false,
				error:
					`${usable.length} deliveries for session ${q.sessionId} — pass deliveryId (one at a time, no batch):\n` +
					usable.sort(bySettledDesc).map((c) => `  - ${describe(c)}`).join("\n"),
			};
		}
		return { ok: true, target: usable[0]! };
	}
	return { ok: false, error: "pass one of: deliveryId (preferred), windowId, label, sessionId" };
}
