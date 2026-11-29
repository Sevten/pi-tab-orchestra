/**
 * window-name-refresher — 裸窗名补刷（2026-11-24 序号化三件套①，BACKLOG「窗口表述序号化」）。
 *
 * 病灶：本扩展管理的窗（registry 有行）窗名可能退化为裸窗名——手动 tab_reopen /
 * 用户手动 rename / 收编路径只在本窗 session_start 生效——`@N·` 前缀（2026-11-24
 * 追加拍板：窗名形态 `@N·{规范名}`，取代 idx 序号口径）丢失，@N·窗名表述纪律失效。
 *
 * 补刷口径（reconcile/收编路径触发，机械幂等）：
 * - registry 有行窗：目标窗名 = recalcWindowName 同源重算（与 session_start 收编
 *   renameOwnWindowToLabel 同一把尺）；
 * - 窗名已等于目标形态 → 无动作（幂等可重入）；
 * - 无行窗直刷（identity-backfill ③）：裸缺前缀 → `@N·{现名}` 直刷，不猜 label；
 * - rename 失败不抛（窗名是显示层，监督不受影响），如实记入报告。
 *
 * 纯规划（computeRenameTasks）+ 一个执行器（applyWindowNameRefresh），tmux/registry
 * 由调用方注入；红线上限 = registry 行数 ×2。
 */
import { recalcWindowName } from "./seat-identity-backfill.ts";
import type { TabRecord } from "./registry.ts";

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
	/** recalcWindowName 重算目标名（带 `@N·` 前缀）。 */
	targetName: string;
	/** 无行窗直刷标记（identity-backfill ③：目标名 = @N·现名，label 未重算）。 */
	direct?: boolean;
}

export interface WindowRenamePlan {
	tasks: WindowRenameTask[];
	/** 判不了席/无 label 等跳过明细（如实留缺不猜）。 */
	skipped: { windowId: string; label: string; reason: string }[];
}

/** 上限（红线）：一轮补刷 rename 次数封顶 = registry 行数 ×2。 */
export const RENAME_CAP_MULTIPLIER = 2;

/** 序号前缀形态判定：窗名已带寻址段前缀（`T37·` tab-id 形态或沿革 `@N·` 形态）。 */
export function hasIndexPrefix(name: string, windowId: string): boolean {
	return name.startsWith(`${windowId}·`) || /^T\d+·/.test(name);
}

/**
 * 补刷规划（纯函数，零 IO）：扫 registry 有行窗的 tmux 现名——
 * 现名 ≠ 重算目标名（含缺寻址段前缀/退化为裸窗名/漂移到旧 windowId/@N 旧形态）
 * 的 → 产出 rename 任务（目标名 recalcWindowName 同源重算，tab-id 单 2026-11-30
 * 起目标形态为 `T37·proj·seat·label`）；已合规 → 无动作。windowId 拿不到
 * （tmux 清单缺行）→ 跳过不猜。
 */
export function computeWindowNameRefreshPlan(
	regRows: TabRecord[],
	windows: TmuxWindowLike[],
): WindowRenamePlan {
	const plan: WindowRenamePlan = { tasks: [], skipped: [] };
	const rowByWindow = new Map(regRows.map((r) => [r.windowId, r]));
	for (const win of windows) {
		const row = rowByWindow.get(win.windowId);
		if (!row) {
			// 无行窗直刷（identity-backfill ③，2026-11-24）：tmux 有窗但 registry 无行、
			// 窗名裸缺前缀 → 按 `@N·{现名}` 直刷（不猜 label，用现名）——手动窗至少有
			// 序号，表述纪律（@N·窗名）对全 tmux 窗成立。
			if (!hasIndexPrefix(win.name, win.windowId)) {
				plan.tasks.push({
					windowId: win.windowId,
					label: win.name,
					project: "",
					currentName: win.name,
					targetName: `${win.windowId}·${win.name}`,
					direct: true,
				});
			}
			continue;
		}
		const target = recalcWindowName(row, win.windowId);
		if (!target) {
			plan.skipped.push({ windowId: row.windowId, label: row.label, reason: "recalcWindowName 无目标名（无 label 且判不了席），不动" });
			continue;
		}
		if (win.name === target) continue; // 幂等（窗名席段不随改席刷新修复，2026-11-25）：有行窗
		// 判据从「前缀匹配」收紧为「现名 === 重算目标名全等」——hasIndexPrefix 只查
		// `@N·` 前缀，改席（w→pm）后窗名四段的 seat 段过期仍带正确前缀，前缀判定
		// 会把它当已合规跳过，seat 段永不刷新。全等判定下过期席段 → 产出 rename。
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
