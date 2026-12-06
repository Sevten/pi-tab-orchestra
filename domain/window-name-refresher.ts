/**
 * window-name-refresher — 裸窗名补刷（2026-11-24 序号化三件套①，BACKLOG「窗口表述序号化」）。
 *
 * 病灶：本扩展管理的窗（registry 有行）窗名可能退化为裸窗名——手动 tab_reopen /
 * 用户手动 rename / 收编路径只在本窗 session_start 生效——寻址段前缀（tab-id 单起
 * `T37·`）丢失，窗名表述纪律失效。
 *
 * 补刷口径（reconcile/收编路径触发，机械幂等）：
 * - registry 有行窗：目标窗名 = recalcWindowName 同源重算（与 session_start 收编
 *   renameOwnWindowToLabel 同一把尺）；
 * - 窗名已等于目标形态 → 无动作（幂等可重入）；
 * - 无行窗：不改名（无 T 号无 label，裸名保持——窗 id 不再拼进窗名）；
 * - rename 失败不抛（窗名是显示层，监督不受影响），如实记入报告。
 *
 * 纯规划（computeRenameTasks）+ 一个执行器（applyWindowNameRefresh），tmux/registry
 * 由调用方注入；红线上限 = registry 行数 ×2。
 */
import { recalcWindowName } from "./role-identity-backfill.ts";
import { physicalKeyOf, rowByPhysicalKey } from "./registry.ts";
import type { TabRecord } from "./registry.ts";
import type { RegistryRowPhysicalKey } from "./registry.ts";

/** tmux 窗最小投影（调用方从 list-windows 注入；name/index 是补刷判据）。 */
export interface TmuxWindowLike {
	/** Physical key re-exported from the Layer-1 door (gate 2 scan 2). */
	windowId: RegistryRowPhysicalKey;
	name: string;
	index: number;
}

/** 单窗补刷任务。 */
export interface WindowRenameTask {
	/** Physical key carried to the adapter rename (Layer-1 door, gate 2 scan 2). */
	windowId: RegistryRowPhysicalKey;
	label: string;
	project: string;
	/** 现名（来自 tmux 清单）。 */
	currentName: string;
	/** recalcWindowName 重算目标名（带 T 号寻址段）。 */
	targetName: string;
	/** 退役形参（兼容保留；不再产出——无行窗不再直刷）。 */
	direct?: boolean;
}

export interface WindowRenamePlan {
	tasks: WindowRenameTask[];
	/** 判不了角色/无 label 等跳过明细（如实留缺不猜）。 */
	skipped: { tmuxWindowId: string; label: string; reason: string }[];
}

/** 上限（红线）：一轮补刷 rename 次数封顶 = registry 行数 ×2。 */
export const RENAME_CAP_MULTIPLIER = 2;

/** 寻址段前缀形态判定：窗名已带 T 号前缀（`T37·` tab-id 形态）。 */
export function hasIndexPrefix(name: string, index: number): boolean {
	void index;
	return /^T\d+·/.test(name);
}

/**
 * 补刷规划（纯函数，零 IO）：扫 registry 有行窗的 tmux 现名——
 * 现名 ≠ 重算目标名（含缺寻址段前缀/退化为裸窗名/漂移旧形态）的 → 产出 rename 任务
 *（目标名 recalcWindowName 同源重算，形态 `T37·proj·role·label`）；已合规 → 无动作。
 * windowId 拿不到（tmux 清单缺行）→ 跳过不猜。
 */
export function computeWindowNameRefreshPlan(
	regRows: TabRecord[],
	windows: TmuxWindowLike[],
): WindowRenamePlan {
	const plan: WindowRenamePlan = { tasks: [], skipped: [] };
	for (const win of windows) {
		// Row lookup by the window's physical key via the Layer-1 controlled join
		// exit (gate 2 scan 3) — the key never leaves this expression unnamed.
		const row = rowByPhysicalKey(regRows, physicalKeyOf(win));
		if (!row) {
			// 无行窗：不猜 label 不猜号（窗 id 退役单 2026-12-01：窗名不再拼 tmux 窗 id）。
			// 无行窗的窗名是用户/其他扩展领地，扩展不改名。
			continue;
		}
		const target = recalcWindowName(row, physicalKeyOf(win) ?? "");
		if (!target) {
			plan.skipped.push({ tmuxWindowId: physicalKeyOf(row) ?? "", label: row.label, reason: "recalcWindowName has no target name (no label and role undecidable); leaving it alone" });
			continue;
		}
		if (win.name === target) continue; // idempotent (role segment not refreshed on role change, 2026-11-25): managed window
		// 判据从「前缀匹配」收紧为「现名 === 重算目标名全等」——前缀判定过宽，
		// 改角色（w→pm）后窗名四段的 role 段过期仍带正确前缀，前缀判定
		// 会把它当已合规跳过，role 段永不刷新。全等判定下过期角色段 → 产出 rename。
		plan.tasks.push({
			// physical key carried to the adapter rename (the ONE write path),
			// extracted via the Layer-1 controlled exit (gate 2 scan 3)
			windowId: physicalKeyOf(row) ?? "",
			label: row.label,
			project: row.project,
			currentName: win.name,
			targetName: target,
		});
	}
	return plan;
}

export interface WindowRenameDeps {
	/** tmux rename-window executor (physical key; the ONE write path is the
	 *  adapter). expected = the current name this task was planned against
	 *  (read-compare-write, design §7 — the adapter re-verifies pre-write). */
	rename(tmuxWindowId: string, name: string, expected?: string): Promise<boolean> | boolean;
}

export interface WindowRenameReport {
	/** 实际执行且成功的 rename 数。 */
	renamed: number;
	/** 尝试但失败的窗（显示层失败如实报告，不抛）。 */
	failed: { tmuxWindowId: string; name: string }[];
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
			const ok = await deps.rename(physicalKeyOf(t) ?? "", t.targetName, t.currentName);
			if (ok) report.renamed++;
			else report.failed.push({ tmuxWindowId: physicalKeyOf(t) ?? "", name: t.targetName });
		} catch {
			report.failed.push({ tmuxWindowId: physicalKeyOf(t) ?? "", name: t.targetName });
		}
	}
	return report;
}
