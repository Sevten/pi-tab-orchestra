/**
 * taskbook — 派遣上下文回带单（2026-11-25 拍板，BACKLOG「已决待实施」第一条）。
 *
 * 数据源（mailbox 退役为出发点）：任务书主源 = downlink 事件流
 *（writeDownlink 落行时同步 append 的 type:"downlink" 事件，正文外置 blob；
 * 事件带 originSessionId = 检索锚点），兜底 = 工人 session 首条消息。
 * mailbox 队列文件自此只是注入触发器，不再是任务书的权威存放处。
 *
 * 本模块全部纯读（事件日志 + blob + 会话文件），零写入、零 LLM。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getBlob, readEvents, DEGRADED_DIR_NAME, UNKNOWN_PROJECT_SLUG, type TabEvent } from "../core/events.ts";
import { readSessionReading } from "./session-reader.ts";

/** 一封任务书（downlink 事件投影）。 */
export interface TaskbookEntry {
	/** downlinkId（tab_history view=taskbook <id> 的取件键；支持唯一前缀）。 */
	id: string;
	/** 事件时间（ISO）。 */
	at: string;
	/** 首行摘要（【】优先，≤30 字）。 */
	summary: string;
	/** 任务书全文（blob 还原）。 */
	text: string;
	/** true = 任务书（task:true）；false = 追加任务。 */
	task: boolean;
	/** 检索锚点：派遣归属会话 id（事件 originSessionId；缺 = 未带）。 */
	originSessionId?: string;
	/** 对应回执数（deliver 事件 inReplyTo === 本 id）。 */
	deliveries: number;
}

/** 全 slug 合并读 downlink 事件（与 readAllTabEvents 同口径；单 slug 损坏跳过）。 */
export function readAllDownlinkEvents(stateRoot: string): TabEvent[] {
	const eventsDir = join(stateRoot, "events");
	if (!existsSync(eventsDir)) return [];
	const out: TabEvent[] = [];
	for (const d of readdirSync(eventsDir, { withFileTypes: true })) {
		if (!d.isDirectory() || d.name === DEGRADED_DIR_NAME) continue;
		try {
			for (const e of readEvents(join(eventsDir, d.name))) {
				if (e.type === "downlink" && e.subtype === undefined) out.push(e);
			}
		} catch {
			/* 单 slug 读失败：跳过（宁缺勿假） */
		}
	}
	return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** 全 slug 合并读 deliver 事件（回执关联计数用；同上口径）。 */
export function readAllDeliverEvents(stateRoot: string): TabEvent[] {
	const eventsDir = join(stateRoot, "events");
	if (!existsSync(eventsDir)) return [];
	const out: TabEvent[] = [];
	for (const d of readdirSync(eventsDir, { withFileTypes: true })) {
		if (!d.isDirectory() || d.name === DEGRADED_DIR_NAME) continue;
		try {
			for (const e of readEvents(join(eventsDir, d.name))) {
				if (e.type === "deliver") out.push(e);
			}
		} catch {
			/* 单 slug 读失败：跳过 */
		}
	}
	return out;
}

/** blob 还原：事件 project slug 优先，缺失/读不到时全 slug 兜底扫（读失败 → 空，诚实降级）。 */
export function textOf(stateRoot: string, e: TabEvent): string {
	const ref = typeof e.bodyRef === "string" ? e.bodyRef : "";
	if (!ref) return "";
	const trySlug = (slug: string): string | null => {
		try {
			return getBlob(join(stateRoot, "events", slug), ref);
		} catch {
			return null;
		}
	};
	if (typeof e.project === "string" && e.project) {
		const hit = trySlug(e.project);
		if (hit !== null) return hit;
	}
	try {
		for (const d of readdirSync(join(stateRoot, "events"), { withFileTypes: true })) {
			if (!d.isDirectory() || d.name === DEGRADED_DIR_NAME || d.name === UNKNOWN_PROJECT_SLUG) continue;
			const hit = trySlug(d.name);
			if (hit !== null) return hit;
		}
	} catch {
		/* events 目录不可读：空 */
	}
	return "";
}

/**
 * 任务书首行摘要（纯函数）：首非空行里取首个【…】（≤30 字）；
 * 无【】取首非空行截 30 字。零 LLM。
 */
export function taskbookSummary(text: string, max = 30): string {
	const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
	const m = /【[^】]{1,40}】/.exec(line);
	if (m) return m[0].length > max ? `${m[0].slice(0, max - 1)}…` : m[0];
	const one = line.replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** id 精确或唯一前缀匹配；多义/零命中返回明确错误。 */
export function matchTaskbookId(entries: TaskbookEntry[], id: string): { entry: TaskbookEntry } | { error: string } {
	const exact = entries.filter((e) => e.id === id);
	if (exact.length === 1) return { entry: exact[0] };
	const prefixed = entries.filter((e) => e.id.startsWith(id));
	if (prefixed.length === 1) return { entry: prefixed[0] };
	if (prefixed.length > 1) return { error: `taskbook id "${id}" 匹配 ${prefixed.length} 封（前缀多义）：${prefixed.map((e) => e.id).join(" · ")}` };
	return { error: `no taskbook matches "${id}"（tab_history view=taskbook 不带参列出全部任务书）` };
}

/**
 * 收集某 tab（按收方 sessionId 寻址，多管家口子 = 行上 originSessionId）的全部
 * 任务书：主源 = downlink 事件流（含 blob 全文），回执数 = deliver.inReplyTo 配对。
 * sessionId 为空 → 空（如实，不猜）。
 */
export function collectTaskbooks(stateRoot: string, sessionId: string): TaskbookEntry[] {
	if (!sessionId) return [];
	const downs = readAllDownlinkEvents(stateRoot).filter((e) => e.sessionId === sessionId);
	if (downs.length === 0) return [];
	const delivers = readAllDeliverEvents(stateRoot).filter((e) => e.sessionId === sessionId);
	return downs.map((e) => {
		const id = typeof e.downlinkId === "string" ? e.downlinkId : e.id;
		const text = textOf(stateRoot, e);
		return {
			id,
			at: e.at,
			summary: taskbookSummary(text),
			text,
			task: e.task === true,
			...(typeof e.originSessionId === "string" ? { originSessionId: e.originSessionId } : {}),
			deliveries: delivers.filter((d) => d.inReplyTo === id).length,
		};
	});
}

/**
 * 兜底源：工人 session 首条消息（事件流缺失时的降级重建，只此一条、id 带
 * 「(session 兜底)」标记不可作取件键）。会话文件读不到 → null。
 */
export function fallbackTaskbookFromSession(sessionFile: string): TaskbookEntry | null {
	try {
		const reading = readSessionReading(sessionFile);
		for (const t of reading.turns) {
			for (const m of t.messages) {
				if (m.role !== "user" || !m.text.trim()) continue;
				return {
					id: "(session 兜底)",
					at: m.at ?? "",
					summary: taskbookSummary(m.text),
					text: m.text,
					task: true,
					deliveries: 0,
				};
			}
		}
	} catch {
		return null;
	}
	return null;
}

/** 任务书列表视图（tab_history view=taskbook 不带参）。 */
export function renderTaskbookList(entries: TaskbookEntry[], sessionId: string): string {
	if (entries.length === 0) return `（该 tab 无任务书记录：sessionId=${sessionId || "?"}；事件流无 downlink 且无会话兜底）`;
	const lines = [`任务书 ${entries.length} 封（sessionId=${sessionId}；单封全文：view=taskbook <id>）：`];
	for (const e of entries) {
		lines.push(
			`  ${e.id} · ${e.at}${e.task ? " · 任务书" : " · 追加任务"}${e.originSessionId ? ` · origin=${e.originSessionId.slice(0, 8)}` : ""} · 回执 ${e.deliveries} · ${e.summary}`,
		);
	}
	return lines.join("\n");
}

/** 单封全文视图（tab_history view=taskbook <id>）。 */
export function renderTaskbookFull(entry: TaskbookEntry): string {
	const head = [
		`任务书 ${entry.id}（${entry.at}${entry.task ? " · 任务书" : " · 追加任务"}${entry.originSessionId ? ` · originSessionId=${entry.originSessionId}` : ""} · 回执 ${entry.deliveries}）`,
		"----",
	];
	return [...head, entry.text || "（blob 已不可还原：正文缺失，列表摘要仍在）"].join("\n");
}

/** 时间段（提醒行用）：ISO 取 `YYYY-MM-DDTHH:MM`。 */
function atShort(at: string | undefined): string {
	return typeof at === "string" && at.length >= 16 ? at.slice(0, 16) : (at ?? "?");
}

/**
 * 某会话最近一封回执的关联信息（④回执头提醒行取数）：最新 deliver 事件的
 * inReplyTo/at/summary。无回执 → null。纯读。
 */
export function latestDeliverInfo(
	stateRoot: string,
	sessionId: string,
): { inReplyTo?: string | null; at?: string; summary?: string } | null {
	if (!sessionId) return null;
	const ds = readAllDeliverEvents(stateRoot).filter((e) => e.sessionId === sessionId);
	if (ds.length === 0) return null;
	const last = ds[ds.length - 1];
	return {
		inReplyTo: typeof last.inReplyTo === "string" && last.inReplyTo ? last.inReplyTo : null,
		...(last.at ? { at: last.at } : {}),
		...(typeof last.summary === "string" ? { summary: last.summary } : {}),
	};
}

/**
 * 回执头提醒行（④）：取回执正文时机械前置。有关联 = 全形态
 * `📋 派遣任务书 <id>·<时间>（<目标首句>）——tab_history view=taskbook <id> 取全文`；
 * 无 inReplyTo = 降级形态「未关联」。零 LLM，纯函数。
 */
export function taskbookReminderLine(
	info: { inReplyTo?: string | null; at?: string; summary?: string },
	lookup?: (id: string) => { id: string; at?: string; summary: string } | undefined,
): string {
	const rid = info.inReplyTo;
	if (!rid) {
		return "📋 派遣任务书：未关联（该回执早于关联机制或出自非派遣回合；tab_history view=taskbook 可列出该 tab 全部任务书）";
	}
	const entry = lookup?.(rid);
	const summary = entry?.summary ?? info.summary ?? "";
	return `📋 派遣任务书 ${entry?.id ?? rid}·${atShort(entry?.at ?? info.at)}${summary ? `（${summary}）` : ""}——tab_history view=taskbook ${entry?.id ?? rid} 取全文`;
}
