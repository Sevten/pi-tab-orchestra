/**
 * projection — 读侧投影（BOARD-EVENTS-UNIFY.md §12 P2，§5 拍板）。
 *
 * 单一事实来源：TabView / DebtView 全部由事件日志 fold 得出，看板与
 * portfolio 切到投影读；旧 registry/ledger 本期保留为对照与回退（P3 退役）。
 *
 * 纪律（红线）：
 * - 渲染路径永不读 blob 正文——本模块只用事件元数据（§11-2）；
 * - 事件日志不可用 → degraded（保守降级：调用方回退旧读或明确报不可用，
 *   不虚计任何计数）；
 * - ack 蕴含 consume（§3.3 拍板）：ack 事件即上行投递终态，不要求 consume。
 *
 * 看板五态（§5，判定互斥取最高优先，序 = 在跑 > 待答 > 异常 > 挂账 > 已结束）：
 *   在跑  = 存活核对通过（窗口持有/活跃快照；由调用方注入 liveness）
 *   已结束 = 有回执且已处置（或 exit/close 终态），且无任何未决
 *   待答  = kind:提问 的投递未 ack
 *   异常  = watchdog 信号未标注 / error streak / 单命令超时（调用方注入异常集）
 *   挂账  = 处置=有欠账/需追问，或回执超 24h 未处置
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { readEvents, resolveEventsRoot, type TabEvent } from "./events.ts";
export type { TabEvent };

/* ------------------------------------------------------------------ */
/* 投影形状                                                            */
/* ------------------------------------------------------------------ */

export type BoardFiveState = "在跑" | "已结束" | "待答" | "异常" | "挂账";

/** DebtView 一条：一笔未决（未答/未处置/欠账/追问）。 */
export interface DebtItem {
	deliveryId: string;
	tab: string;
	kind: string;
	settledAt: string;
	debtType: "question-unanswered" | "receipt-unhandled" | "disposition-debt" | "disposition-followup";
}

/** TabView 一个 tab 的折叠状态（事件元数据，无正文）。 */
export interface ProjectionTab {
	tab: string;
	sessionId?: string;
	phase: "running" | "exited" | "closed";
	/** 未 ack 的 deliver，按 deliveryId 记（ack 蕴含 consume）。 */
	unacked: Map<string, { id: string; kind: string; settledAt: string }>;
	/** 最近一次 ack 的处置档位（per deliveryId 取最新）。 */
	lastDisposition: Map<string, string>;
	/** 死信作废的 deliveryId 集（§8 void：默认视图隐藏，记录仍在）。 */
	voidedIds: Set<string>;
	note?: string;
	deliverCount: number;
	ackCount: number;
	downlinkCount: number;
	consumeCount: number;
}

export interface Projection {
	tabs: Map<string, ProjectionTab>;
	debts: DebtItem[];
	degraded: false;
}

/** 事件日志不可用：保守降级（调用方回退旧读，不虚计）。 */
export interface DegradedProjection {
	degraded: true;
	reason: string;
}

export type ProjectionResult = Projection | DegradedProjection;

/* ------------------------------------------------------------------ */
/* fold（纯函数：事件流 → 投影）                                        */
/* ------------------------------------------------------------------ */

export const RECEIPT_STALE_MS_DEFAULT = 24 * 3600 * 1000;

export interface FoldOptions {
	now?: number;
	/** 回执未处置超时（挂账判据），默认 24h。 */
	receiptStaleMs?: number;
}

export function foldProjection(events: TabEvent[], opts: FoldOptions = {}): Projection {
	const now = opts.now ?? Date.now();
	const staleMs = opts.receiptStaleMs ?? RECEIPT_STALE_MS_DEFAULT;
	const keyOf = (e: TabEvent) => e.tab ?? "_";
	const tabs = new Map<string, ProjectionTab>();
	const ensure = (e: TabEvent): ProjectionTab => {
		const k = keyOf(e);
		let t = tabs.get(k);
		if (!t) {
			t = {
				tab: e.tab ?? "_",
				...(e.sessionId ? { sessionId: e.sessionId } : {}),
				phase: "running",
				unacked: new Map(),
				lastDisposition: new Map(),
				voidedIds: new Set(),
				deliverCount: 0,
				ackCount: 0,
				downlinkCount: 0,
				consumeCount: 0,
			};
			tabs.set(k, t);
		}
		if (e.sessionId) t.sessionId = e.sessionId;
		return t;
	};
	for (const e of events) {
		const t = ensure(e);
		switch (e.type) {
			case "exit":
				t.phase = "exited";
				break;
			case "close":
				t.phase = "closed";
				break;
			case "deliver": {
				t.deliverCount++;
				const id = (e["deliveryId"] as string) ?? e.id;
				t.unacked.set(id, {
					id,
					kind: (e["kind"] as string) ?? "结论",
					settledAt: (e["settledAt"] as string) ?? e.at,
				});
				break;
			}
			case "ack": {
				// ack 蕴含 consume：一条 ack 即该投递的终态
				t.ackCount++;
				const id = (e["deliveryId"] as string) ?? "";
				t.lastDisposition.set(id, (e["disposition"] as string) ?? "待处置");
				t.unacked.delete(id);
				break;
			}
			case "note":
				t.note = e["text"] as string;
				break;
			case "downlink":
				t.downlinkCount++;
				break;
			case "consume":
				// 上行消费只经 ack 蕴含；consume 事件属下行注入（防御性也算已读）
				t.consumeCount++;
				t.unacked.delete((e["messageId"] as string) ?? "");
				break;
			case "void":
				// 死信逻辑作废（BOARD-EVENTS-UNIFY §8）：默认视图隐藏，记录仍在
				t.voidedIds.add((e["recordId"] as string) ?? "");
				t.unacked.delete((e["recordId"] as string) ?? "");
				break;
			default:
				break; // spawn/adopt/reopen/reconcile/system：不改相位（system 另算）
		}
	}
	// DebtView：未答提问 / 回执超 24h 未处置 / 有欠账 / 需追问（取每个投递的最新处置）
	const debts: DebtItem[] = [];
	for (const t of tabs.values()) {
		const ids = new Set([...t.unacked.keys(), ...t.lastDisposition.keys()]);
		for (const id of ids) {
			if (t.voidedIds.has(id)) continue; // 死信作废：默认视图隐藏（记录仍在）
			const unackedInfo = t.unacked.get(id);
			const disposition = t.lastDisposition.get(id);
			if (unackedInfo) {
				if (unackedInfo.kind === "提问") {
					debts.push({ deliveryId: id, tab: t.tab, kind: unackedInfo.kind, settledAt: unackedInfo.settledAt, debtType: "question-unanswered" });
				}
				const at = Date.parse(unackedInfo.settledAt);
				if (Number.isFinite(at) && now - at > staleMs) {
					debts.push({ deliveryId: id, tab: t.tab, kind: unackedInfo.kind, settledAt: unackedInfo.settledAt, debtType: "receipt-unhandled" });
				}
			} else if (disposition === "有欠账") {
				debts.push({ deliveryId: id, tab: t.tab, kind: "?", settledAt: "", debtType: "disposition-debt" });
			} else if (disposition === "需追问") {
				debts.push({ deliveryId: id, tab: t.tab, kind: "?", settledAt: "", debtType: "disposition-followup" });
			}
		}
	}
	return { tabs, debts, degraded: false };
}

/* ------------------------------------------------------------------ */
/* 五态判定（互斥取最高优先）                                           */
/* ------------------------------------------------------------------ */

export interface StateContext {
	/** 存活核对结论：true=在跑判据成立；false=核对确认不在跑；undefined=不可判定。 */
	alive?: boolean;
	/** 异常信号（watchdog 未标注 / error streak / 单命令超时）。 */
	anomaly?: boolean;
}

export function stateOf(tab: ProjectionTab, ctx: StateContext = {}, opts: FoldOptions = {}): BoardFiveState {
	if (ctx.alive) return "在跑";
	if (unansweredQuestions(tab) > 0) return "待答";
	if (ctx.anomaly) return "异常";
	if (debtsOf(tab, opts).length > 0) return "挂账";
	if (tab.phase !== "running") return "已结束";
	if (tab.deliverCount > 0 && tab.unacked.size === 0) return "已结束";
	// 事件流说 running 但存活不可判定：保守按在跑（调用方可用 alive=false 压下）
	return "在跑";
}

/** 该 tab 未答提问数（kind:提问 未 ack）。 */
export function unansweredQuestions(tab: ProjectionTab): number {
	let n = 0;
	for (const d of tab.unacked.values()) if (d.kind === "提问") n++;
	return n;
}

/** 该 tab 的 DebtView（挂账判据：有欠账/需追问/回执超 24h 未处置）。 */
export function debtsOf(tab: ProjectionTab, opts: FoldOptions = {}): DebtItem[] {
	const now = opts.now ?? Date.now();
	const staleMs = opts.receiptStaleMs ?? RECEIPT_STALE_MS_DEFAULT;
	const out: DebtItem[] = [];
	const ids = new Set([...tab.unacked.keys(), ...tab.lastDisposition.keys()]);
	for (const id of ids) {
		if (tab.voidedIds?.has(id)) continue; // 死信作废：默认视图隐藏（记录仍在）
		const un = tab.unacked.get(id);
		const disp = tab.lastDisposition.get(id);
		if (disp === "有欠账") out.push({ deliveryId: id, tab: tab.tab, kind: "?", settledAt: "", debtType: "disposition-debt" });
		else if (disp === "需追问") out.push({ deliveryId: id, tab: tab.tab, kind: "?", settledAt: "", debtType: "disposition-followup" });
		else if (un) {
			const at = Date.parse(un.settledAt);
			if (Number.isFinite(at) && now - at > staleMs) {
				out.push({ deliveryId: id, tab: tab.tab, kind: un.kind, settledAt: un.settledAt, debtType: "receipt-unhandled" });
			}
		}
	}
	return out;
}

/** 五态总计（页脚一行口径）：`在跑 N · 待答 N · 异常 N · 挂账 N`（已结束不进页脚）。 */
export function stateCounts(states: BoardFiveState[]): { running: number; pending: number; anomaly: number; debt: number } {
	const c = { running: 0, pending: 0, anomaly: 0, debt: 0 };
	for (const s of states) {
		if (s === "在跑") c.running++;
		else if (s === "待答") c.pending++;
		else if (s === "异常") c.anomaly++;
		else if (s === "挂账") c.debt++;
	}
	return c;
}

export function stateCountsLine(states: BoardFiveState[]): string {
	const c = stateCounts(states);
	return `在跑 ${c.running} · 待答 ${c.pending} · 异常 ${c.anomaly} · 挂账 ${c.debt}`;
}

/* ------------------------------------------------------------------ */
/* 拉模式消费端（拍板 §8）：直通渲染只留 提问 / 系统通知 一行唤起          */
/* ------------------------------------------------------------------ */

export type DeliveryRenderMode =
	/** 只落事件+计数：不渲染卡片、不注入、不通知。 */
	| "silent"
	/** 一行唤起（不带正文）：卡片/通知只有抬头行。 */
	| "oneline";

/** 拉模式判定（纯函数）：结论/中间叙述 → silent；提问/系统通知 → oneline。 */
export function deliveryRenderMode(kind: string, isSystem: boolean): DeliveryRenderMode {
	return kind === "提问" || isSystem ? "oneline" : "silent";
}

/* ------------------------------------------------------------------ */
/* IO：读全部项目的事件日志并 fold（跨项目合并：tab 生命周期机器全局）    */
/* ------------------------------------------------------------------ */

/**
 * 读 stateRoot/events/<slug>/events.jsonl 全部项目合并 fold。按事件 at 稳定
 * 排序（事件 id 带毫秒时间戳，跨日志并发写入仍可回放）。任一目录读失败 →
 * degraded（保守降级，不虚计）；无任何事件 = 正常空投影。
 */
export function readProjection(stateRoot?: string, opts: FoldOptions = {}): ProjectionResult {
	const root = join(resolveEventsRoot(undefined, stateRoot), "..");
	let slugs: string[] = [];
	try {
		slugs = existsSync(root) ? readdirSync(root).filter((s) => !s.startsWith(".")) : [];
	} catch (e) {
		return { degraded: true, reason: `events dir unreadable: ${e instanceof Error ? e.message : String(e)}` };
	}
	const all: TabEvent[] = [];
	for (const slug of slugs) {
		const dirPath = join(root, slug);
		let isDir = false;
		try {
			isDir = statSync(dirPath).isDirectory();
		} catch (e) {
			return { degraded: true, reason: `events/${slug} unreadable: ${e instanceof Error ? e.message : String(e)}` };
		}
		if (!isDir) return { degraded: true, reason: `events/${slug} not a directory` };
		try {
			all.push(...readEvents(dirPath));
		} catch (e) {
			return { degraded: true, reason: `events/${slug} unreadable: ${e instanceof Error ? e.message : String(e)}` };
		}
	}
	all.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
	return foldProjection(all, opts);
}
