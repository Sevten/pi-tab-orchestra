/**
 * deliver-projection — 通信总线统一单（2026-11-26 终态）：PM 侧读投影。
 *
 * 事件日志唯一总线后，上行投递的权威源 = deliver 事件流（tab 侧
 * writeDeliverEvent 直写，正文外置 blob）。本模块做纯投影：
 *
 *   - collectDeliverEvents(stateRoot, sessionId?)：全 slug 合并读 deliver
 *     事件（blob 还原全文），按 at+id 排序；单 slug 读失败跳过（宁缺勿假）。
 *   - eventToDeliveryDetails(e, opts)：事件 → DeliveryDetails（PM 卡渲染/
 *     提问看板路由的形状），缺字段诚实留 —。
 *
 * 零写入、零 LLM；mailbox 信封文件不再是投递的数据源。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readEvents, DEGRADED_DIR_NAME, UNKNOWN_PROJECT_SLUG, type TabEvent } from "../core/events.ts";
import { textOf } from "./taskbook.ts";
import type { DeliveryDetails } from "../questions/questions.ts";

/** 全 slug 合并读 deliver 事件（正文外置 blob 已还原为 text；单 slug 损坏跳过）。 */
export function collectDeliverEvents(stateRoot: string, sessionId?: string): TabEvent[] {
	const eventsDir = join(stateRoot, "events");
	if (!existsSync(eventsDir)) return [];
	const out: TabEvent[] = [];
	for (const d of readdirSync(eventsDir, { withFileTypes: true })) {
		if (!d.isDirectory() || d.name === DEGRADED_DIR_NAME || d.name === UNKNOWN_PROJECT_SLUG) continue;
		try {
			for (const e of readEvents(join(eventsDir, d.name))) {
				if (e.type !== "deliver") continue;
				if (sessionId && e.sessionId !== sessionId) continue;
				out.push(e);
			}
		} catch {
			/* 单 slug 读失败：跳过（宁缺勿假） */
		}
	}
	return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** deliver 事件 → 投影行（PM 卡/待处置条目的形状）。 */
export interface DeliverProjection {
	deliveryId: string;
	kind: string;
	unclassified: boolean;
	text: string;
	summary?: string;
	tabSessionId: string;
	tabLabel: string;
	tabProject: string;
	/** 正文所在轮次。 */
	turn?: number;
	/** 关联的任务书 downlink id。 */
	inReplyTo?: string;
	/** tab 侧机械取的 git head。 */
	commit?: string;
	/** settle 时刻（ISO）。 */
	settledAt: string;
	/** 事件时刻（ISO）。 */
	at: string;
}

/** 单条 deliver 事件投影（blob 还原失败 → text 空，诚实降级不猜）。 */
export function projectDeliverEvent(stateRoot: string, e: TabEvent): DeliverProjection | null {
	const deliveryId = typeof e.deliveryId === "string" ? e.deliveryId : e.id;
	const tabSessionId = typeof e.sessionId === "string" ? e.sessionId : "";
	if (!deliveryId || !tabSessionId) return null;
	const text = textOf(stateRoot, e);
	return {
		deliveryId,
		kind: typeof e.kind === "string" ? e.kind : "结论",
		unclassified: e.unclassified === true,
		text,
		...(typeof e.summary === "string" ? { summary: e.summary } : {}),
		tabSessionId,
		tabLabel: typeof e.tab === "string" ? e.tab : "",
		tabProject: typeof e.project === "string" ? e.project : "",
		...(typeof e.turn === "number" ? { turn: e.turn } : {}),
		...(typeof e.inReplyTo === "string" ? { inReplyTo: e.inReplyTo } : {}),
		...(typeof e.commit === "string" ? { commit: e.commit } : {}),
		settledAt: typeof e.settledAt === "string" ? e.settledAt : e.at,
		at: e.at,
	};
}

/** 事件投影 → PM 卡片 DeliveryDetails（渲染面同构；信封结构化字段缺省留 —）。 */
export function projectionToDeliveryDetails(p: DeliverProjection, opts: { n: number; seq?: number }): DeliveryDetails {
	return {
		n: opts.n,
		mailId: p.deliveryId,
		kind: p.kind as DeliveryDetails["kind"],
		unclassified: p.unclassified,
		text: p.text,
		tabSessionId: p.tabSessionId,
		tabLabel: p.tabLabel,
		tabProject: p.tabProject,
		at: p.settledAt,
		...(p.turn != null ? { turn: p.turn } : {}),
		...(p.commit ? { commit: p.commit } : {}),
		...(opts.seq != null ? { seq: opts.seq } : {}),
		totalLines: p.text.split("\n").length,
	};
}
