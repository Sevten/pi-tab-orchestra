/**
 * window-name-refresher — 裸窗名补刷（2026-11-24 序号化三件套①，BACKLOG「窗口表述序号化」）。
 *
 * 病灶：本扩展管理的窗（registry 有行）窗名可能退化为裸窗名——手动 tab_reopen /
 * 用户手动 rename / 收编路径只在本窗 session_start 生效——`N·` 序号前缀（2026-11-23
 * 拍板的窗名形态 `{index}·{规范名}`）丢失，状态栏序号+窗名表述纪律失效。
 *
 * 补刷口径（reconcile/收编路径触发，机械幂等）：
 * - 只碰本扩展管理的窗（registry 有行；目标窗名 = recalcWindowName 同源重算，
 *   与 session_start 收编 renameOwnWindowToLabel 同一把尺）；
 * - 窗名已等于目标形态 → 无动作（幂等可重入；base-index 漂移时全量刷新由此覆盖）；
 * - 绝不碰无行窗（用户自开窗）；
 * - rename 失败不抛（窗名是显示层，监督不受影响），如实记入报告。
 *
 * 纯规划（computeRenameTasks）+ 一个执行器（applyWindowNameRefresh），tmux/registry
 * 由调用方注入；红线上限 = registry 行数 ×2。
 */
import { recalcWindowName } from "./seat-identity-backfill.ts";
import type { TabRecord } from "./ownership.ts";

/** tmux 窗最小投影（调用方从 list-windows 注入；name/index 是补刷判据）。 */
export interface TmuxWindowLike {
	windowId: string;
	name: string;
	index: number;
}

/** 单窗补刷任务。 */
export interface WindowRenameTask {
	windowId: string;
	label: string;
	project: string;
	/** 现名（来自 tmux 清单）。 */
	currentName: string;
	/** recalcWindowName 重算目标名（带 `N·` 序号前缀）。 */
	targetName: string;
}

export interface WindowRenamePlan {
	tasks: WindowRenameTask[];
	/** 判不了席/无 label 等跳过明细（如实留缺不猜）。 */
	skipped: { windowId: string; label: string; reason: string }[];
}

/** 上限（红线）：一轮补刷 rename 次数封顶 = registry 行数 ×2。 */
export const RENAME_CAP_MULTIPLIER = 2;

/** 序号前缀形态判定：窗名已带 `N·` 前缀（N = tmux window_index）。 */
export function hasIndexPrefix(name: string, index: number): boolean {
	return name.startsWith(`${index}·`);
}

/**
 * 补刷规划（纯函数，零 IO）：扫 registry 有行窗的 tmux 现名——
 * 缺 `N·` 序号前缀（含退化为裸窗名、或序号漂移到旧 index）的 → 产出 rename
 * 任务（目标名 recalcWindowName 同源重算）；已合规 → 无动作。序号拿不到
 * （tmux 清单缺行）→ 跳过不猜。
 */
export function computeWindowNameRefreshPlan(
	regRows: TabRecord[],
	windows: TmuxWindowLike[],
	readText?: (file: string) => string,
): WindowRenamePlan {
	const plan: WindowRenamePlan = { tasks: [], skipped: [] };
	const winByRow = new Map(regRows.map((r) => [r.windowId, windows.find((w) => w.windowId === r.windowId)]));
	for (const row of regRows) {
		const win = winByRow.get(row.windowId);
		if (!win) {
			plan.skipped.push({ windowId: row.windowId, label: row.label, reason: "tmux 清单缺此窗（消亡/不可见），不猜" });
			continue;
		}
		if (typeof win.index !== "number" || !Number.isFinite(win.index)) {
			plan.skipped.push({ windowId: row.windowId, label: row.label, reason: "window_index 拿不到，无序号形态不判合规" });
			continue;
		}
		if (hasIndexPrefix(win.name, win.index)) continue; // 幂等：已带正确序号前缀
		const target = recalcWindowName(row, readText, win.index);
		if (!target) {
			plan.skipped.push({ windowId: row.windowId, label: row.label, reason: "recalcWindowName 无目标名（无 label 且判不了席），不动" });
			continue;
		}
		if (win.name === target) continue; // 已合规（仅序号判定防漂移，目标名相同则无需改）
		plan.tasks.push({
			windowId: row.windowId,
			label: row.label,
			project: row.project,
			currentName: win.name,
			targetName: target,
		});
	}
	return plan;
}

export interface WindowRenameDeps {
	/** tmux rename-window 执行器（返回是否成功）。 */
	rename(windowId: string, name: string): Promise<boolean> | boolean;
}

export interface WindowRenameReport {
	/** 实际执行且成功的 rename 数。 */
	renamed: number;
	/** 尝试但失败的窗（显示层失败如实报告，不抛）。 */
	failed: { windowId: string; name: string }[];
	/** 本轮执行上限（registry 行数 ×2）。 */
	cap: number;
	/** 规划任务总数（= cap 截断前）。 */
	planned: number;
}

/**
 * 补刷执行：逐窗 rename；失败不抛继续下一窗（显示层不阻断监督）。
 * 上限 = registry 行数 ×2（红线：一轮补刷不得超量刷窗；行数 = tasks + skipped）。
 */
export async function applyWindowNameRefresh(
	deps: WindowRenameDeps,
	plan: WindowRenamePlan,
): Promise<WindowRenameReport> {
	const cap = (plan.tasks.length + plan.skipped.length) * RENAME_CAP_MULTIPLIER;
	const report: WindowRenameReport = { renamed: 0, failed: [], cap, planned: plan.tasks.length };
	for (const t of plan.tasks) {
		if (report.renamed + report.failed.length >= cap) break;
		try {
			const ok = await deps.rename(t.windowId, t.targetName);
			if (ok) report.renamed++;
			else report.failed.push({ windowId: t.windowId, name: t.targetName });
		} catch {
			report.failed.push({ windowId: t.windowId, name: t.targetName });
		}
	}
	return report;
}
