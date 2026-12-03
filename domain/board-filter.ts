/**
 * board-filter — tab_board 筛选参数的纯函数（补录二十二②）。
 *
 * label=<前缀匹配>、status=<看板五态>、q=<要点模糊>；多过滤条件 AND。
 * 不改渲染核心（board-core/projection 归属见 docs/DESIGN-final 对应拍板），只做行级过滤：
 * 命中多行照常渲染，零命中由调用方给一句明示。默认无参 = 现状不过滤。
 */

import { fiveStateOf, type TabRecord, type AnomalyWindowContext } from "./board/board-render.ts";

export const BOARD_FIVE_STATES = ["在跑", "已结束", "待答", "异常", "挂账"] as const;
export type BoardFilterState = (typeof BOARD_FIVE_STATES)[number];

export interface BoardFilter {
	label?: string;
	status?: string;
	q?: string;
}

export interface BoardFilterResult {
	rows: TabRecord[];
	/** 过滤前的总行数 */
	total: number;
	/** 任一过滤条件生效 */
	active: boolean;
}

/** status 参数合法性：接受五态原文。非法时返回错误说明。 */
export function validateBoardFilter(f: BoardFilter): string | null {
	if (f.status != null && !(BOARD_FIVE_STATES as readonly string[]).includes(f.status)) {
		return `"status" must be one of ${BOARD_FIVE_STATES.join(" | ")} (got "${f.status}").`;
	}
	return null;
}

/** q 语料：label/project/outcome/changes/openItems/note/最近动作。 */
function corpusOf(r: TabRecord): string {
	return [
		r.label,
		r.project,
		r.outcome ?? "",
		r.changes ?? "",
		r.openItems ?? "",
		r.live?.lastAction ?? "",
		r.live?.model ?? "",
	]
		.join("\n")
		.toLowerCase();
}

/**
 * 行级筛选。第三参 `opts.anomalyWindows`（补录四十一·追加）：传给 `fiveStateOf` 的
 * 窗口持有前提——`status=异常` 不得筛出「陈旧快照 errStreak 外溢」的行。
 * 缺省 = 旧行为（保守全认），不影响既有调用点。
 */
export function applyBoardFilter(
	rows: TabRecord[],
	f: BoardFilter,
	opts?: { anomalyWindows?: AnomalyWindowContext },
): BoardFilterResult {
	const total = rows.length;
	let out = rows;
	if (f.label) out = out.filter((r) => r.label.startsWith(f.label!));
	if (f.status) out = out.filter((r) => fiveStateOf(r, opts?.anomalyWindows) === (f.status as BoardFilterState));
	if (f.q) {
		const needle = f.q.toLowerCase();
		out = out.filter((r) => corpusOf(r).includes(needle));
	}
	const active = Boolean(f.label || f.status || f.q);
	return { rows: out, total, active };
}

/** 零命中明示一句（含条件回显与放宽提示）。 */
export function zeroHitNote(f: BoardFilter, total: number): string {
	const parts: string[] = [];
	if (f.label) parts.push(`label=${f.label}`);
	if (f.status) parts.push(`status=${f.status}`);
	if (f.q) parts.push(`q=${f.q}`);
	return (
		`筛选 0 命中（${parts.join(" · ")}；候选 ${total} 行）。` +
		"放宽条件（去掉参数、换关键词、或 all=true 展开全历史）后重试。"
	);
}
