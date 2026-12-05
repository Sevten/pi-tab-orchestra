/**
 * delivery-reconcile — 投递账目 ↔ 事件日志对账（单 1 必修 3，2026-11-11）。
 *
 * 背景：事件日志是单一事实来源，但写侧是 fire-and-forget（写失败不致命）。
 * 一旦漏写而无人核对，投影就静默少计——「ledger 有条目、卡片已渲染、事件没有」
 * 的 25 条投递就是这么丢的（见 单 1 调查报告）。本模块把这种「账实不符」
 * 变成**可发现、可计数、可回报**的事实：
 *
 *  1. 纯函数 `missingDeliveryEvents(ledger, eventIds)`：账本有 id、事件里却
 *     没有（deliver 事件或带 deliveryId 的 system 事件）→ 缺失清单。
 *  2. `reconcileDeliveryEvents({stateRoot})`：读盘核对；对新发现的缺失 id 发
 *     `reconcile` 事件（reason=delivery-event-missing，去重靠
 *     `<stateRoot>/degraded/reconcile-reported.json`，同 id 只报一次）；
 *     返回本轮缺失/新报计数，供 tab_board / tab_ledger 直接呈现。
 *
 * 只读账本（P3a：旧格式账本只读回放），只追加 reconcile 事件，绝不改写/删除
 * 投递记录；对账本身失败不抛（辅助面）。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadMergedDeliveryLedgerStrict, type DeliveryRecord } from "../domain/dispositions.ts";
import { emitEvent, fixedStateRoot, readEvents } from "../core/events.ts";
import { readProjection } from "../domain/projection.ts";
import { identityKeyOf } from "../domain/identity-key.ts"; // identity-key-unify 单：身份归一键唯一出处
import { assertNotProductionStateRoot } from "../core/test-guard.ts";

/** 一条“账有、事件没有”的投递。 */
export interface LostDelivery {
	id: string;
	tab: string;
	/** identity-key-unify 单：聚合键主键（无则回落 tab 字符串）。 */
	sessionId?: string;
	kind: string;
	settledAt: string;
}

/**
 * 纯：账本记录 vs 事件里出现过的 deliveryId → 缺事件者（按 settledAt 升序）。
 * 已作废（voided）记录不算缺失：它们本就不产生 deliver 事件（死信/无效来路）。
 */
export function missingDeliveryEvents(
	records: Iterable<Pick<DeliveryRecord, "id" | "tab" | "kind" | "settledAt"> & { voided?: unknown; sessionId?: string }>,
	eventIds: Iterable<string>,
): LostDelivery[] {
	const seen = new Set<string>();
	for (const id of eventIds) if (id) seen.add(id);
	const out: LostDelivery[] = [];
	for (const r of records) {
		if (!r?.id) continue;
		if (r.voided) continue;
		if (seen.has(r.id)) continue;
		out.push({ id: r.id, tab: r.tab ?? "?", kind: r.kind ?? "?", settledAt: r.settledAt ?? "", ...(r.sessionId ? { sessionId: r.sessionId } : {}) });
	}
	out.sort((a, b) => (a.settledAt < b.settledAt ? -1 : a.settledAt > b.settledAt ? 1 : 0));
	return out;
}

/**
 * 事件流里「这条投递自己落过账」的 id：只看 deliver / system 事件。
 * 刻意不算 ack/read/void/reconcile——那些恰恰可能引用一条从未落账的投递，
 * 把缺口当成「见过」会让对账自我消音。
 */
export function deliveryIdsFromEvents(events: Iterable<object>): Set<string> {
	const out = new Set<string>();
	for (const e of events) {
		const ev = e as { type?: unknown; deliveryId?: unknown };
		if (ev.type !== "deliver" && ev.type !== "system") continue;
		const id = ev.deliveryId;
		if (typeof id === "string" && id) out.add(id);
	}
	return out;
}

const REPORTED_FILE = "reconcile-reported.json";
/** 每轮最多补报多少条（防一次大洞刷爆事件日志；余下的下轮继续）。 */
export const MAX_REPORTS_PER_RUN = 20;

function reportedPath(stateRoot: string): string {
	return join(stateRoot, "degraded", REPORTED_FILE);
}

function loadReported(stateRoot: string): Record<string, string> {
	try {
		const parsed = JSON.parse(readFileSync(reportedPath(stateRoot), "utf8")) as { ids?: Record<string, string> };
		return parsed?.ids && typeof parsed.ids === "object" ? parsed.ids : {};
	} catch {
		return {};
	}
}

function saveReported(stateRoot: string, ids: Record<string, string>): void {
	assertNotProductionStateRoot(join(stateRoot, "degraded"));
	try {
		mkdirSync(join(stateRoot, "degraded"), { recursive: true });
		writeFileSync(reportedPath(stateRoot), JSON.stringify({ v: 1, ids }, null, "\t"));
	} catch {
		/* 去重文件写不进去：下轮会重复补报，但绝不因此不报 */
	}
}

export interface DeliveryReconcileResult {
	/** 本轮发现的缺失投递（全部，未截断）。 */
	missing: LostDelivery[];
	/** 本轮新报（发 reconcile 事件）的条数。 */
	reported: number;
	/** 失败原因（读盘不可用等）；有值表示本轮未做完。 */
	skipped?: string;
}

/**
 * 一轮投递对账。新发现的缺失 → 每条一个 reconcile 事件（tab/deliveryId/
 * settledAt/reason=delivery-event-missing，by=reconcile），去重文件按 id 记账。
 */
export function reconcileDeliveryEvents(opts: { stateRoot?: string; now?: string } = {}): DeliveryReconcileResult {
	const stateRoot = opts.stateRoot ?? fixedStateRoot();
	const now = opts.now ?? new Date().toISOString();
	let missing: LostDelivery[];
	try {
		const ledger = loadMergedDeliveryLedgerStrict("unknown", stateRoot);
		const eventsDir = join(stateRoot, "events");
		const ids = new Set<string>();
		if (existsSync(eventsDir)) {
			for (const entry of readdirSync(eventsDir, { withFileTypes: true })) {
				if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
				for (const id of deliveryIdsFromEvents(readEvents(join(eventsDir, entry.name)))) ids.add(id);
			}
		}
		missing = missingDeliveryEvents(Object.values(ledger.deliveries), ids);
	} catch (err) {
		return { missing: [], reported: 0, skipped: err instanceof Error ? err.message : String(err) };
	}
	if (missing.length === 0) return { missing, reported: 0 };
	const reported = loadReported(stateRoot);
	const fresh = missing.filter((m) => !reported[m.id]).slice(0, MAX_REPORTS_PER_RUN);
	for (const m of fresh) {
		emitEvent(
			{
				type: "reconcile",
				tab: m.tab,
				deliveryId: m.id,
				reason: "delivery-event-missing",
				settledAt: m.settledAt,
				at: now,
				by: "reconcile",
			},
			{ stateRoot },
		);
		reported[m.id] = now;
	}
	if (fresh.length > 0) saveReported(stateRoot, reported);
	return { missing, reported: fresh.length };
}

/** 一行供看板/tab_ledger 直接渲染的结论（无缺失 → undefined，不刷行）。 */
export function deliveryReconcileLine(r: DeliveryReconcileResult): string | undefined {
	if (r.skipped) return `账目核对不可用：${r.skipped}`;
	if (r.missing.length === 0) return undefined;
	// identity-key-unify 单（2026-12-05）：聚合键 = identityKey（sessionId 主键，tab
	// 字符串回落）——同 sessionId 双名不再渲染两个 tab 名，按身份一行计数；身份键
	// 为 sessionId 时附首个 tab 名（显示别名，人读可辨）。
	const byKey = new Map<string, string>();
	for (const m of r.missing) {
		const key = identityKeyOf({ sessionId: m.sessionId, tab: m.tab });
		if (!byKey.has(key) && m.tab) byKey.set(key, m.tab);
		else byKey.set(key, byKey.get(key) ?? key);
	}
	const tabs = [...byKey.values()].join(", ");
	return `账目核对：${r.missing.length} 条投递缺事件（${tabs}）${r.reported > 0 ? ` · 本轮补报 ${r.reported} 条 reconcile 事件` : " · 已报过（同 id 不重复报）"}`;
}

/* --------------------------------------------------------------------------- */
/** 一条「一侧有一侧无」的互核缺口。 */
/* --------------------------------------------------------------------------- */
/* 计数一路化后台账是唯一计数源，投影退役出计数职责、只留唤醒指纹/考古/互核。     */
/* 互核从可选对账升格为必留哨兵：两侧缺口必须报警（reconcile 事件 + watchdog      */
/* 反馈记录），不许静默；互核通过 → 零留痕（正常启动零留痕纪律）。               */

/* 哨兵：投影 ↔ 台账互核（ledger-single-source-counting 单③，2026-11-29 拍板）   */
export interface LedgerGap {
	id: string;
	tab: string;
	kind: string;
	/** 缺口方向：ledger-only = 台账有事件无；projection-only = 投影有台账无。 */
	direction: "ledger-only" | "projection-only";
}

export interface SentinelResult {
	/** 全部缺口（未截断）。空数组 = 互核一致（零留痕）。 */
	gaps: LedgerGap[];
	/** 本轮新报警的缺口数（去重后）。 */
	alerted: number;
	/** 互核本身没做完（读失败等）；哨兵失败不得静默，调用方如实呈现。 */
	skipped?: string;
}

const SENTINEL_REPORTED_FILE = "sentinel-reported.json";

function sentinelReportedPath(stateRoot: string): string {
	return join(stateRoot, "degraded", SENTINEL_REPORTED_FILE);
}

function loadSentinelReported(stateRoot: string): Record<string, string> {
	try {
		const parsed = JSON.parse(readFileSync(sentinelReportedPath(stateRoot), "utf8")) as { ids?: Record<string, string> };
		return parsed?.ids && typeof parsed.ids === "object" ? parsed.ids : {};
	} catch {
		return {};
	}
}

function saveSentinelReported(stateRoot: string, ids: Record<string, string>): void {
	assertNotProductionStateRoot(join(stateRoot, "degraded"));
	try {
		mkdirSync(join(stateRoot, "degraded"), { recursive: true });
		writeFileSync(sentinelReportedPath(stateRoot), JSON.stringify({ v: 1, ids }, null, "\t"));
	} catch {
		/* 去重文件写不进：下轮重复报警（多报不漏报，方向正确） */
	}
}

/**
 * 纯函数：投影 unacked id 集 vs 台账待处置 id 集 → 缺口清单（按 id 归一方向）。
 * 已处置/voided 的台账记录不算缺口（投影侧也只看 unacked——口径对称）；
 * 投影侧 manual 投递不进台账也不算缺口（件三口径：manual 不入账）。
 */
export function ledgerProjectionGaps(
	projectionIds: Iterable<{ id: string; manual?: boolean; kind?: string }>,
	ledgerIds: Iterable<string>,
): LedgerGap[] {
	const ledged = new Set<string>();
	for (const id of ledgerIds) if (id) ledged.add(id);
	const out: LedgerGap[] = [];
	const seenP = new Set<string>();
	for (const p of projectionIds) {
		if (!p?.id || seenP.has(p.id)) continue;
		seenP.add(p.id);
		if (p.manual === true) continue; // 件三：manual 不入台账，非缺口
		if (!ledged.has(p.id)) out.push({ id: p.id, tab: "?", kind: p.kind ?? "?", direction: "projection-only" });
	}
	for (const id of ledged) {
		if (seenP.has(id)) continue;
		out.push({ id, tab: "?", kind: "?", direction: "ledger-only" });
	}
	return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * 一轮哨兵互核：读台账（严格版）+ 读事件投影 unacked，两侧 id 差集 → 缺口。
 * 新缺口 → 每条 reconcile 事件（reason=ledger-projection-gap）+ watchdog 反馈
 * 记录一条 kind=ledger-gap 事件（watchdog_events 可标注 real/false-alarm）；
 * 互核一致 → 零留痕（不写任何文件/事件）。
 */
export function reconcileLedgerSentinel(opts: { stateRoot?: string; now?: string } = {}): SentinelResult {
	const stateRoot = opts.stateRoot ?? fixedStateRoot();
	const now = opts.now ?? new Date().toISOString();
	let gaps: LedgerGap[];
	try {
		const ledger = loadMergedDeliveryLedgerStrict("unknown", stateRoot);
		const ledgerIds: string[] = [];
		for (const rec of Object.values(ledger.deliveries)) {
			if (rec.voided) continue; // 死信不参与互核（投影侧已从 unacked 剔除）
			if (rec.disposition !== "待处置") continue; // 已处置：两侧口径对称
			ledgerIds.push(rec.id);
		}
		// 投影面：全部项目事件日志 fold 出 unacked（互核是全局账目面，不限本会话域）。
		// 投影不可用（事件目录读不了）→ 单向核对（台账有、投影缺）照跑——事件流
		// 丢账正是哨兵要抓的方向；台账读失败才是 skipped（fail-closed 不猜）。
		const projectionIds: { id: string; manual?: boolean; kind?: string }[] = [];
		const proj = readProjection(stateRoot);
		if (!proj.degraded) {
			for (const t of proj.tabs.values()) {
				for (const [id, u] of t.unacked) {
					projectionIds.push({ id, ...(u.manual ? { manual: true } : {}), kind: u.kind });
				}
			}
		}
		gaps = ledgerProjectionGaps(projectionIds, ledgerIds);
	} catch (err) {
		return { gaps: [], alerted: 0, skipped: err instanceof Error ? err.message : String(err) };
	}
	if (gaps.length === 0) return { gaps: [], alerted: 0 }; // 互核一致：零留痕
	const reported = loadSentinelReported(stateRoot);
	const fresh = gaps.filter((g) => !reported[g.id]).slice(0, MAX_REPORTS_PER_RUN);
	for (const g of fresh) {
		emitEvent(
			{
				type: "reconcile",
				tab: g.tab,
				deliveryId: g.id,
				reason: "ledger-projection-gap",
				note: `${g.direction} ${g.kind}`,
				at: now,
				by: "sentinel",
			},
			{ stateRoot },
		);
		reported[g.id] = now;
	}
	if (fresh.length > 0) {
		saveSentinelReported(stateRoot, reported);
		// watchdog 反馈记录：kind=ledger-gap 落 watchdog-events.json（可标注）。
		// 宽限哨兵事件形状复用 WatchdogEvent；写失败不致命（事件面已报警）。
		try {
			assertNotProductionStateRoot(join(stateRoot, "watchdog"));
			const wdDir = join(stateRoot, "watchdog");
			mkdirSync(wdDir, { recursive: true });
			const wdEventsPath = join(wdDir, "events.json");
			let events: unknown[] = [];
			try {
				events = JSON.parse(readFileSync(wdEventsPath, "utf8")) as unknown[];
				if (!Array.isArray(events)) events = [];
			} catch { /* 无记录：空 */ }
			const stamp = now.replace(/[^0-9]/g, "");
			const created = fresh.map((g, i) => ({
				id: `sent-${stamp}-${i}`,
				kind: "ledger-gap",
				originSessionId: "",
				tabLabel: g.tab,
				tabProject: "?",
				deliveryId: g.id,
				detail: `台账↔投影缺口：${g.direction} ${g.id}（${g.kind}）`,
				at: now,
			}));
			writeFileSync(wdEventsPath, JSON.stringify([...events, ...created].slice(-200), null, "\t"));
		} catch {
			/* 反馈记录写失败：事件面报警已在，不再放大 */
		}
	}
	return { gaps, alerted: fresh.length };
}
