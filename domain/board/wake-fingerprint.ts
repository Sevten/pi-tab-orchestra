/**
 * 唤醒指纹（纯函数化，board-restructure 单 S1 c3；设计正本 docs/BOARD-RESTRUCTURE-DESIGN.md §一 1.3 model.wake）。
 *
 * 旧形态：board/board.ts boardExtension 闭包内 wakeFingerprintOf（registry 读盘内嵌，
 * 经 wakeFingerprintOfRef 模块级回调桥外泄——测试后门 + 执行顺序耦合，设计稿 §二
 * #23/#24/#25 判退役）。本文件为同一算法的纯函数重述：
 * - 输入：投影行集 × 异常信号集 × scope × registry 反查映射（调用方一次 load 注入）；
 * - 零读盘、零时钟、零 env（I3）；
 * - 与旧闭包实现逐行为等价（行键/域过滤/异常域过滤同源，fuzz 与既有 wake 套件锁死）。
 * board/board.ts 旧闭包 S2 切消费线时退役，本函数成为唯一出口。
 */
import { filterWakeRowsByScope, filterAnomalyLabelsByScope, wakeRowKey, type BoardScope } from "../scope.ts";
import type { ProjectionTab, ProjectionResult } from "../projection.ts";

/** registry 反查注入面：label → project / role（调用方一次 load 产出，纯函数不读盘）。 */
export interface WakeFingerprintDeps {
	ownSessionId?: string;
	projectByLabel?: Map<string, string>;
	roleByLabel?: Map<string, "pm" | "worker">;
}

/** 纯函数唤醒指纹：行集（排除本会话行）× 相位 × deliver 累计数 × 异常信号集。 */
export function wakeFingerprintOf(
	projection: Extract<ProjectionResult, { degraded: false }> | { tabs: Map<string, ProjectionTab> },
	anomalyLabels: Set<string>,
	scope?: BoardScope,
	deps?: WakeFingerprintDeps,
): string {
	const ownSessionId = deps?.ownSessionId;
	const projectByLabel = deps?.projectByLabel;
	const roleByLabel = deps?.roleByLabel;
	const rows = filterWakeRowsByScope([...projection.tabs.values()], {
		scope,
		...(ownSessionId ? { ownSessionId } : {}),
		...(projectByLabel ? { projectByLabel } : {}),
	})
		.map((t) =>
			wakeRowKey(
				{
					...t,
					project: (t as { tab: string }).tab && projectByLabel?.get((t as { tab: string }).tab),
					...(roleByLabel ? { role: roleByLabel.get((t as { tab: string }).tab) } : {}),
				},
				scope,
				{
					...(scope?.kind === "pm" ? { homeProject: scope.project } : {}),
					...(ownSessionId ? { callerSessionId: ownSessionId } : {}),
				},
			),
		)
		.filter((k) => k !== "");
	const inScopeAnomalies = scope?.kind === "pm"
		? filterAnomalyLabelsByScope(anomalyLabels, scope, projectByLabel)
		: anomalyLabels;
	return [...rows.sort(), `anom:${[...inScopeAnomalies].sort().join(",")}`].join("\n");
}
