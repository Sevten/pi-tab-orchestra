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
import { loadMergedDeliveryLedger, type DeliveryRecord } from "../domain/dispositions.ts";
import { emitEvent, fixedStateRoot, readEvents } from "../core/events.ts";
import { assertNotProductionStateRoot } from "../core/test-guard.ts";

/** 一条“账有、事件没有”的投递。 */
export interface LostDelivery {
	id: string;
	tab: string;
	kind: string;
	settledAt: string;
}

/**
 * 纯：账本记录 vs 事件里出现过的 deliveryId → 缺事件者（按 settledAt 升序）。
 * 已作废（voided）记录不算缺失：它们本就不产生 deliver 事件（死信/无效来路）。
 */
export function missingDeliveryEvents(
	records: Iterable<Pick<DeliveryRecord, "id" | "tab" | "kind" | "settledAt"> & { voided?: unknown }>,
	eventIds: Iterable<string>,
): LostDelivery[] {
	const seen = new Set<string>();
	for (const id of eventIds) if (id) seen.add(id);
	const out: LostDelivery[] = [];
	for (const r of records) {
		if (!r?.id) continue;
		if (r.voided) continue;
		if (seen.has(r.id)) continue;
		out.push({ id: r.id, tab: r.tab ?? "?", kind: r.kind ?? "?", settledAt: r.settledAt ?? "" });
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
		const ledger = loadMergedDeliveryLedger("unknown", stateRoot);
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
	const tabs = [...new Set(r.missing.map((m) => m.tab))].join(", ");
	return `账目核对：${r.missing.length} 条投递缺事件（${tabs}）${r.reported > 0 ? ` · 本轮补报 ${r.reported} 条 reconcile 事件` : " · 已报过（同 id 不重复报）"}`;
}
