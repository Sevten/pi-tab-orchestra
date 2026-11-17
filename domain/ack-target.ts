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
 *    批量走显式入口：deliveryIds（逐笔 id 列表）或 from=<label>（同判一键，
 *    补录二十九），寻址复用本模块，写路径逐笔照旧；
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

/* ----------------------------------------------------------------
 * 批量处置（补录二十九，2026-11-17「批量销账工具」单）：
 *  - gatherAllCandidates：全库候选（台账 ∪ 事件投影全部 tab），按 id 合并，
 *    供 deliveryIds 逐笔寻址；
 *  - resolveAckBatchFrom：from=<label> 一键同判——取该 label 名下全部
 *    **待处置**候选（死信与已处置不在列），空则明确报错。
 *  批量只改寻址入口；逐笔写路径（ackDelivery / ack 事件 / open item 联动 / 幂等）
 *  与单笔完全同一套，单笔无效不阻断其余笔由调用方逐笔回报。
 * ---------------------------------------------------------------- */

/** 全库候选：台账记录（可跨 tab）∪ 事件投影各 tab 的未处置投递，同 id 合并。 */
export function gatherAllCandidates(
	ledgerRecords: readonly AckLedgerRecord[],
	projTabs: Iterable<{ tab: string; unacked: Map<string, AckEventRecord> }>,
): AckCandidate[] {
	// 按 tab 分组台账记录，与各 tab 事件侧候选走同一 mergeAckCandidates 合并口径
	const ledgerByTab = new Map<string, AckLedgerRecord[]>();
	for (const r of ledgerRecords) {
		if (!r?.id) continue;
		const key = r.tab || "";
		const list = ledgerByTab.get(key);
		if (list) list.push(r);
		else ledgerByTab.set(key, [r]);
	}
	const tabs = new Set([...ledgerByTab.keys(), ...[...projTabs].map((t) => t.tab)]);
	const eventByTab = new Map([...projTabs].map((t) => [t.tab, t]));
	const out: AckCandidate[] = [];
	for (const tab of tabs) {
		out.push(...mergeAckCandidates(tab, undefined, ledgerByTab.get(tab) ?? [], eventByTab.get(tab)?.unacked ? [...eventByTab.get(tab)!.unacked.values()] : []));
	}
	return out;
}

export type AckBatchFromResolution = { ok: true; targets: AckCandidate[] } | { ok: false; error: string };

/**
 * from=<label> 一键同判：该 label 名下全部**待处置**（死信、已处置不在列）。
 * 空 → 明确报错（不空转）；按 settledAt 倒序逐笔处置（新账先销）。
 */
export function resolveAckBatchFrom(label: string, candidates: readonly AckCandidate[]): AckBatchFromResolution {
	const of = candidates.filter((c) => c.tab === label && !c.voided);
	const pool = pendingOnly(of).sort(bySettledDesc);
	if (pool.length === 0) {
		return { ok: false, error: `no pending deliveries for tab ${label}（已处置/死信不在 from= 批量范围；逐笔重判请用 deliveryId）` };
	}
	return { ok: true, targets: pool };
}
