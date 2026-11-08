/**
 * tab_reopen core (DESIGN-final 开放设计项补录六, ▲2026-11-08).
 *
 * Reopen = 摆窗口，不对话：新 tmux 窗口以 pi --resume 语义拉起既有会话、
 * 零消息注入——agent 停在初始提示，等用户亲自开口。与 adopt 的区别：
 * adopt=带任务恢复（kickoff 必需）；reopen=纯摆窗口。本模块只放纯决策
 * 与参数构造，spawn/registry 落地在 index.ts 工具体内。
 */

import { sanitizeLabel } from "./tabs.ts";

/** pi CLI 等价 CLI：`--resume` 是选择器（无参数形态），定点打开既有会话
 *  用 `--session <file>`（path 形态，加载既有历史即为 resume 语义）。 */
export function buildReopenPiArgs(sessionFile: string): string[] {
	return ["--session", sessionFile];
}

/** 窗口 label：会话名优先，无则取 sessionId 前 8 位。 */
export function reopenLabel(sessionName: string | undefined, sessionId: string): string {
	const base = sessionName?.trim() || `reopen-${sessionId.slice(0, 8)}`;
	return sanitizeLabel(base);
}

export interface ReopenDecisionInput {
	/** 该会话文件当前被哪个存活 tab 持有（ownership 单写者守门）。 */
	holderLabel?: string;
	/** 是否已有同 label 的存活窗口。 */
	labelClash?: boolean;
}

export type ReopenDecision =
	| { ok: true }
	| { ok: false; error: string };

/**
 * reopen 护栏：会话文件同一时刻只能被一个 pi 进程打开（硬约束 1）。
 * 纳管与否只是账面差别，不改变单写者不变量——先查后开。
 */
export function decideReopen(input: ReopenDecisionInput): ReopenDecision {
	if (input.holderLabel) {
		return {
			ok: false,
			error: `session is already held by live tab "${input.holderLabel}" — one pi process per session file; close it or use tab_handoff to switch to it.`,
		};
	}
	if (input.labelClash) {
		return { ok: false, error: "a live window with this label already exists — pick another session or rename the window." };
	}
	return { ok: true };
}
