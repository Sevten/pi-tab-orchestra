/**
 * reconcile-core — 台账对账 GC 的纯逻辑（补录十六）。
 *
 * 触发 = ①看板渲染时 ②session_start（无周期 tick）。取 tmux list-windows 的
 * windowId 集合，扫台账相位=running 行；windowId 不在存活集合且无存活进程
 * → 相位改「已消亡(推断)」并记时间与理由。行保留（审计/portfolio 复盘需要），
 * 只是不再计入「在跑」。对账不得改写已回执/已自退/已关闭相位；不做硬删除
 * （删除记录等实践观察后再议）。
 *
 * 存活判定单一来源：isTabAliveByLabel 同时供本模块（B 标记消亡）与
 * watchdog（C 告警前核对）使用——两个消费方共享同一函数，口径不漂移。
 */

import { noteStale, type TabRecord, type TabStatus } from "./board-core.ts";

export const DEAD_REASON_DEFAULT =
	"窗口不在 tmux list-windows 且无存活进程（GC 对账推断）";

/** 无 windowId 历史行的消亡依据（补录十八第二条存活判定路径）。 */
export const LEGACY_DEAD_REASON =
	"无 windowId：label 不在 tmux 窗口名且会话近期无活动（no-window-no-match）";

/** label → windowId（registry/tabs.json 供；台账行本身不持 windowId）。 */
export type WindowIdByLabel = Map<string, string>;

/**
 * 历史行第二条存活判定路径的上下文（补录十八）：仅对无 windowId 的行生效。
 * windowNames = tmux list-windows 全部 window_name（label 即窗口名）；
 * freshLabels = 会话近期有活动的 label（快照 mtime/lastEventAt 在阈值内，
 * 等价「进程存在」的机械代理——活跃 tab 每个事件都会刷新快照）。
 */
export interface LegacyAliveContext {
	windowNames: Set<string>;
	freshLabels: Set<string>;
}

/**
 * 存活判定（B/C 共享）：
 * ① 已知 label→windowId 映射且 windowId 在 tmux 存活集合内 → 存活；
 * ② 映射缺失时走 legacy 上下文：label 匹配到窗口名 → 存活；会话近期有
 *    活动 → 存活；两者皆不满足 → 消亡（no-window-no-match）；
 * ③ 映射缺失且无 legacy 上下文（tmux 不可用/调用方未供）→ 保守存活
 *    （宁可漏杀不误杀，整轮跳过语义由接线层保证）。
 */
export function isTabAliveByLabel(
	label: string,
	windowIdByLabel: WindowIdByLabel,
	aliveWindowIds: Set<string>,
	legacy?: LegacyAliveContext,
): boolean {
	const wid = windowIdByLabel.get(label);
	if (!wid) {
		if (!legacy) return true; // 无从判定：保守存活
		return legacy.windowNames.has(label) || legacy.freshLabels.has(label);
	}
	return aliveWindowIds.has(wid);
}

/** 一条待标记消亡的台账行：label + 该行的判定依据（进 deadReason）。 */
export interface DeadRow {
	label: string;
	reason: string;
}

/** 可被 GC 标记消亡的台账行：相位=running 且两条存活路径均不满足。 */
export function deadRowsInLedger(
	tabs: Record<string, TabRecord>,
	windowIdByLabel: WindowIdByLabel,
	aliveWindowIds: Set<string>,
	legacy?: LegacyAliveContext,
): DeadRow[] {
	const out: DeadRow[] = [];
	for (const [label, rec] of Object.entries(tabs)) {
		if (rec.status !== "running") continue; // 已回执/已自退/已关闭/已消亡：一律不动
		if (!isTabAliveByLabel(label, windowIdByLabel, aliveWindowIds, legacy)) {
			out.push({ label, reason: windowIdByLabel.has(label) ? DEAD_REASON_DEFAULT : LEGACY_DEAD_REASON });
		}
	}
	return out;
}

/**
 * 历史行会话新鲜度（纯判定）：快照条目（label + mtime + lastEventAt）中
 * 任一时间在 freshMs 阈值内 → 该 label 视为「会话近期有活动」。
 */
export function freshLabelsFromSnapshots(
	entries: { label?: string; mtimeMs?: number; lastEventAt?: string }[],
	freshMs: number,
	nowMs: number,
): Set<string> {
	const out = new Set<string>();
	for (const e of entries) {
		if (!e.label) continue;
		const mtime = Number(e.mtimeMs);
		if (Number.isFinite(mtime) && nowMs - mtime <= freshMs) {
			out.add(e.label);
			continue;
		}
		const at = Date.parse(e.lastEventAt ?? "");
		if (Number.isFinite(at) && nowMs - at <= freshMs) out.add(e.label);
	}
	return out;
}

/** legacy 新鲜度阈值 env（分钟）。 */
export const LEGACY_FRESH_MIN_ENV_VAR = "PI_PPS_LEGACY_FRESH_MIN";
/** 默认 120 分钟：活跃 tab 的快照每个事件都刷新，2h 无活动即视为无活动。 */
export const DEFAULT_LEGACY_FRESH_MIN = 120;

export function resolveLegacyFreshMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[LEGACY_FRESH_MIN_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n * 60000 : DEFAULT_LEGACY_FRESH_MIN * 60000;
}

/**
 * 标记消亡（不可变）：只改 running 行 → "dead-inferred" + deadAt + deadReason。
 * 返回新 tabs 对象；没有可标记行时返回原引用（调用方据此免写盘）。
 */
export function applyDeadRows(
	tabs: Record<string, TabRecord>,
	rows: (DeadRow | string)[],
	now: string,
	reason = DEAD_REASON_DEFAULT,
): Record<string, TabRecord> {
	const hit = new Map<string, string>();
	for (const r of rows) {
		if (typeof r === "string") hit.set(r, reason);
		else hit.set(r.label, r.reason || reason);
	}
	if (hit.size === 0) return tabs;
	const next: Record<string, TabRecord> = {};
	for (const [label, rec] of Object.entries(tabs)) {
		const why = hit.get(label);
		if (why && rec.status === "running") {
			next[label] = {
				...rec,
				status: "dead-inferred" as TabStatus,
				deadAt: now,
				deadReason: why,
			};
		} else {
			next[label] = rec;
		}
	}
	return next;
}

/** 过期快照条目（缓存，不是记录）：mtime 早于 cutoff 的可删。纯判定。 */
export function staleSnapshotFiles(
	entries: { name: string; mtimeMs: number }[],
	cutoffMs: number,
	now: number,
): string[] {
	return entries
		.filter((e) => e.name.endsWith(".status.json") && Number.isFinite(e.mtimeMs) && now - e.mtimeMs > cutoffMs)
		.map((e) => e.name);
}

/* ------------------------------------------------------------------ */
/* tab_note（A）：纯校验与组装                                          */
/* ------------------------------------------------------------------ */

export interface NotePatch {
	note?: string;
	noteUpdatedAt?: string;
	noteAuthor?: string;
}

/**
 * 组装 tab_note 的台账行补丁：空串 = 清除（返回仅含 undefined 覆盖语义的
 * 空补丁，写盘方据此删字段）；非空 = 覆盖写原文 + 时间 + 作者。纯存原文，
 * 不加工、不做任何截断清洗（渲染端才截）。
 */
export function buildNotePatch(
	current: string | undefined,
	note: string,
	author: string,
	now: string,
): { patch: NotePatch; cleared: boolean } {
	const trimmed = note.trim();
	if (trimmed === "") {
		return { patch: { note: undefined, noteUpdatedAt: undefined, noteAuthor: undefined }, cleared: true };
	}
	// 覆盖写：与现值相同也刷新 updatedAt（语义=最近确认）
	void current;
	return { patch: { note, noteUpdatedAt: now, noteAuthor: author || "origin" }, cleared: false };
}

/** 笔记过期与否（detail 标灰提示）；转发 board-core 的 noteStale，收口在此。 */
export function isNoteStale(noteUpdatedAt: string | undefined, nowMs: number): boolean {
	return noteStale(noteUpdatedAt, nowMs);
}
