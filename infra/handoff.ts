/**
 * handoff — Phase 8 前台切换与交接的纯逻辑（DESIGN-final §7 Phase 8，§2.6）。
 *
 * /handoff = 交接简报注入（ctl steer 通道，[handoff from dispatcher] 标注）
 * + swap 槽位切换；切回时回执 = 读 tab_history 自交接点（sinceStep）增量
 * 压缩，机械生成、不依赖 tab 自述。
 *
 * 本模块只做纯逻辑与小落盘（handoff 记录，每 origin 单条）；tmux/ctl/UI
 * 接线在 index.ts。零 LLM：简报骨架全部来自确定性台账。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tabRef } from "../domain/role.ts";

/* ------------------------------------------------------------------ */
/* 目标解析（歧义 → 候选列表；windowId 显式兜底）                      */
/* ------------------------------------------------------------------ */

export interface HandoffCandidate {
	windowId: string;
	label: string;
	project: string;
	/** 手开或 attached 窗口：可切换但无 ctl 注入通道的语义提示。 */
	manual?: boolean;
	type?: string;
}

export type ResolveResult =
	| { ok: true; tab: HandoffCandidate }
	| { ok: false; error: string; candidates: HandoffCandidate[] };

/** windowId 精确 > label 精确/前缀 > 项目名。多候选 → 候选列表（调用方确认）。 */
export function resolveHandoffTarget(tabs: HandoffCandidate[], query: string): ResolveResult {
	const raw = query.trim();
	if (!raw) return { ok: false, error: "empty query", candidates: tabs };
	const wid = raw.startsWith("@") ? raw : `@${raw}`;
	const byWindow = tabs.find((t) => t.windowId === wid);
	if (byWindow) return { ok: true, tab: byWindow };
	const lower = raw.toLowerCase();
	const byLabel = tabs.filter((t) => t.label.toLowerCase() === lower);
	if (byLabel.length === 1) return { ok: true, tab: byLabel[0] };
	const byLabelPrefix = tabs.filter((t) => t.label.toLowerCase().startsWith(lower));
	if (byLabelPrefix.length === 1) return { ok: true, tab: byLabelPrefix[0] };
	// 前缀歧义优先于项目名：宁可确认，别猜（DESIGN-final P8 边界）。
	const pool = byLabel.length ? byLabel : byLabelPrefix;
	if (pool.length > 1) {
		return {
			ok: false,
			error: `ambiguous target "${raw}" (${pool.length} tabs match)`,
			candidates: pool,
		};
	}
	const byProject = tabs.filter((t) => t.project.toLowerCase() === lower);
	if (byProject.length === 1) return { ok: true, tab: byProject[0] };
	if (byProject.length > 1) {
		return {
			ok: false,
			error: `ambiguous target "${raw}" (${byProject.length} tabs in project)`,
			candidates: byProject,
		};
	}
	return {
		ok: false,
		error: `no tab matches "${raw}" (use a tab id, label, or project name)`,
		candidates: tabs,
	};
}

/** 候选渲染（UI select / 错误提示共用）。 */
export function candidateLines(tabs: HandoffCandidate[]): string[] {
	// winid-residue 单（2026-12-04）：候选行首列 = T 号/label（窗 id 不示人；寻址走 label/项目名）。
	return tabs.map((t) => `${tabRef(t)}  ${t.project}${t.manual ? "  (manual)" : ""}`);
}

/* ------------------------------------------------------------------ */
/* 交接简报（机械骨架，模板正本在 templates.ts）                        */
/* ------------------------------------------------------------------ */

export interface HandoffFacts {
	/** origin 项目名（cwd basename）。 */
	originProject: string;
	label: string;
	project: string;
	branch?: string;
	/** board 台账行（status / outcome / changes / openItems），无记录则空。 */
	board?: {
		status: string;
		outcome?: string;
		openItems?: string;
		lastAt?: string;
	};
	/** tab_history 最后一条助手回复摘要（summary 视图），取不到则空。 */
	lastReply?: string;
	/** 发起者补写的用户偏好/约束（最小必要）。 */
	userNotes?: string;
}

/* ------------------------------------------------------------------ */
/* handoff 记录（STATE_ROOT/handoff/<originSessionId>.json，每 origin 单条） */
/* ------------------------------------------------------------------ */

export interface HandoffRecord {
	/** 交接的 tab（windowId 是 registry 主键）。 */
	windowId: string;
	label: string;
	project: string;
	/** 交接时 tab 会话活动路径步数（history-step 单：assistant message 条目数）；回执从 sinceStep+1 起读。 */
	sinceStep: number;
	/** 交接时间（ISO）。 */
	at: string;
	/** 是否已出回执（出完即弃；历史不入账，合并时间线是 T2 课题）。 */
	receiptAt?: string;
}

export function handoffPath(root: string, originSessionId: string): string {
	return join(root, "handoff", `${originSessionId}.json`);
}

export function readHandoff(root: string, originSessionId: string): HandoffRecord | null {
	try {
		const p = handoffPath(root, originSessionId);
		if (!existsSync(p)) return null;
		const parsed = JSON.parse(readFileSync(p, "utf8")) as HandoffRecord;
		// 向后兼容护栏：缺关键字段视为无记录
		if (typeof parsed.windowId !== "string" || typeof parsed.sinceStep !== "number") return null;
		return parsed;
	} catch {
		return null;
	}
}

export function writeHandoff(root: string, originSessionId: string, record: HandoffRecord): void {
	const p = handoffPath(root, originSessionId);
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, JSON.stringify(record, null, "\t") + "\n");
}
