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

/** label → windowId（registry/tabs.json 供；台账行本身不持 windowId）。 */
export type WindowIdByLabel = Map<string, string>;

/**
 * 存活判定（B/C 共享）：已知 label→windowId 映射且 windowId 在 tmux 存活
 * 集合内 → 存活；映射缺失（无从判定）→ 保守视为存活（宁可漏杀不误杀）。
 */
export function isTabAliveByLabel(
	label: string,
	windowIdByLabel: WindowIdByLabel,
	aliveWindowIds: Set<string>,
): boolean {
	const wid = windowIdByLabel.get(label);
	if (!wid) return true; // 映射缺失：保守存活
	return aliveWindowIds.has(wid);
}

/** 可被 GC 标记消亡的台账行：相位=running 且窗口已不在存活集合。 */
export function deadRowsInLedger(
	tabs: Record<string, TabRecord>,
	windowIdByLabel: WindowIdByLabel,
	aliveWindowIds: Set<string>,
): string[] {
	const out: string[] = [];
	for (const [label, rec] of Object.entries(tabs)) {
		if (rec.status !== "running") continue; // 已回执/已自退/已关闭/已消亡：一律不动
		if (!isTabAliveByLabel(label, windowIdByLabel, aliveWindowIds)) out.push(label);
	}
	return out;
}

/**
 * 标记消亡（不可变）：只改 running 行 → "dead-inferred" + deadAt + deadReason。
 * 返回新 tabs 对象；没有可标记行时返回原引用（调用方据此免写盘）。
 */
export function applyDeadRows(
	tabs: Record<string, TabRecord>,
	labels: string[],
	now: string,
	reason = DEAD_REASON_DEFAULT,
): Record<string, TabRecord> {
	const hit = new Set(labels);
	if (hit.size === 0) return tabs;
	const next: Record<string, TabRecord> = {};
	for (const [label, rec] of Object.entries(tabs)) {
		if (hit.has(label) && rec.status === "running") {
			next[label] = {
				...rec,
				status: "dead-inferred" as TabStatus,
				deadAt: now,
				deadReason: reason,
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
