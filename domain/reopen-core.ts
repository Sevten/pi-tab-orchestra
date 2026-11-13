/**
 * tab_reopen core (DESIGN-final 开放设计项补录六, ▲2026-11-08).
 *
 * Reopen = 摆窗口，不对话：新 tmux 窗口以 pi --resume 语义拉起既有会话、
 * 零消息注入——agent 停在初始提示，等用户亲自开口。与 adopt 的区别：
 * adopt=带任务恢复（kickoff 必需）；reopen=纯摆窗口。本模块只放纯决策
 * 与参数构造，spawn/registry 落地在 index.ts 工具体内。
 */

import { sanitizeLabel } from "../core/ui-util.ts";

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

/* ------------------------------------------------------------------ */
/* 纳管标签回填会话名（收敛任务 ③，2026-11-08）                          */
/* ------------------------------------------------------------------ */

/**
 * Reopen 纳管后，tab 标签（会话名优先，否则 reopen-<id8>）应回填为会话名：
 * list_sessions、看板、后续 adopt 都以会话名呈现，口径单一。pi 的会话名 =
 * 会话文件里最后一条 `session_info` 条目的 `name` 字段（session-manager.js
 * appendSessionInfo 同构）。回填规则：已有会话名（人设的）不覆盖；无名才补。
 *
 * 纯函数判定 + 行构造（fs 落盘在 index.ts，spawn 前写入——彼时目标 pi 进程
 * 尚未启动，本侧是唯一写者，不碰单写者不变量）。
 */

/** 会话文件行 → 是否需要回填 + 回填后的全部行。 */
export function backfillSessionNameLines(lines: string[], label: string): { changed: boolean; lines: string[] } {
	let hasName = false;
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const e = JSON.parse(line) as { type?: string; name?: string };
			if (e?.type === "session_info" && typeof e.name === "string" && e.name.trim()) {
				hasName = true;
				break;
			}
		} catch {
			/* 坏行跳过 */
		}
	}
	if (hasName) return { changed: false, lines };
	const name = label.replace(/[\r\n]+/g, " ").trim();
	if (!name) return { changed: false, lines };
	// 与 pi session-manager appendSessionInfo 同构的条目（id/parentId 允许外部合成，
	// pi 加载时按条目流重建；parentId 指向现有末条目，取不到则省略）。
	let parentId: string | undefined;
	for (let i = lines.length - 1; i >= 0; i--) {
		try {
			const e = JSON.parse(lines[i]) as { id?: string };
			if (e && typeof e.id === "string") {
				parentId = e.id;
				break;
			}
		} catch {
			/* 跳过 */
		}
	}
	const entry = {
		type: "session_info",
		id: `si-reopen-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		timestamp: new Date().toISOString(),
		name,
		...(parentId ? { parentId } : {}),
	};
	return { changed: true, lines: [...lines, JSON.stringify(entry)] };
}
