/**
 * harvest — 补录九：回执拉取式收割（origin 侧，零 LLM）。
 *
 * 现行回执依赖 tab 侧 LLM 自觉调用 return_project（软纪律）——忘调、跑飞、
 * 429 断即无回执。补录九改为工程方法兜底：
 * - tab 侧只收最简任务书（templates.contractReturn 已瘦身，kickoff 正文不变）；
 * - tab 到达终态（已 return → 快车道已交付，跳过；空闲自退 / 出错且 grace 窗内
 *   未回）时，origin 侧扩展机械抓取其会话文件里最后一条正式 assistant 回复，
 *   套最小信封（tab 名/相位/commit/时间戳/来源标记）注入 origin；
 * - return_project / ask_user 保留为快车道（主动推送），信封标来源区分
 *   「tab 自报」与「机械收割」。
 *
 * 信封首行刻意做成 [harvest from tab ...] 可解析头：board-core 的
 * extractTabRecords 认得它，台账相位自然落为 reported（source=harvest），
 * 与 return_project 回执同一取数管线。
 */

import { execGit, collectEvidence, type GitRunner } from "./evidence.ts";
import { readSessionReading, clipMessage } from "./session-reader.ts";
import type { TabStatus } from "./board-core.ts";

/* ------------------------------------------------------------------ */
/* Grace 窗                                                            */
/* ------------------------------------------------------------------ */

/**
 * grace 窗（自终态事件到收割的等待）：终态事件（tombstone / tab-error 邮件）
 * 到达时 tab 可能还有一封 return_project 邮件在途（邮箱轮询 3s），或错误风暴
 * 后自愈收尾——等过 grace 再收割，避免抢跑。
 * - 自退 90s：自退前若发过回执，3s 轮询早已送达；90s 只是投递余量；
 * - 出错 5min：tab 仍存活，给自愈 + 收尾 + 自报一个完成窗口。
 * env PI_PPS_HARVEST_GRACE_MS 可整体覆盖（冒烟/测试用）。
 */
export const HARVEST_GRACE_EXIT_MS = 90_000;
export const HARVEST_GRACE_ERROR_MS = 5 * 60_000;
export const HARVEST_GRACE_ENV_VAR = "PI_PPS_HARVEST_GRACE_MS";

export function resolveHarvestGraceMs(kind: "exited" | "errored", env?: NodeJS.ProcessEnv): number {
	const raw = (env ?? process.env)[HARVEST_GRACE_ENV_VAR];
	if (raw !== undefined) {
		const n = Number(raw);
		if (Number.isFinite(n) && n >= 0) return n;
	}
	return kind === "exited" ? HARVEST_GRACE_EXIT_MS : HARVEST_GRACE_ERROR_MS;
}

/* ------------------------------------------------------------------
 * 机械收割的读侧：最后一条正式 assistant 回复
 * ------------------------------------------------------------------ */

export interface HarvestedReply {
	/** 正文（trim 后）；错误回合为错误原文。 */
	text: string;
	/** 所在轮次（1 起）。 */
	turn: number;
	/** true = 错误回合兜底（无正文，取错误原文）。 */
	errored: boolean;
}

/**
 * 机械抓取会话活动路径上最后一条正式 assistant 回复（零 LLM）。正文为空时
 * 退错误原文（与 tab_history summary 视图同口径）；继续往前找最后一条有内容的。
 */
export function lastFormalReply(sessionFile: string): HarvestedReply | null {
	try {
		const reading = readSessionReading(sessionFile);
		for (let t = reading.turns.length - 1; t >= 0; t--) {
			const turn = reading.turns[t];
			for (let i = turn.messages.length - 1; i >= 0; i--) {
				const m = turn.messages[i];
				if (m.role !== "assistant") continue;
				if (m.text.trim()) return { text: m.text.trim(), turn: turn.turn, errored: false };
				if (m.errorMessage) return { text: m.errorMessage, turn: turn.turn, errored: true };
			}
		}
	} catch {
		return null; // 会话文件读不到/解析失败：诚实放弃，不猜
	}
	return null;
}

/* ------------------------------------------------------------------ */
/* 信封                                                                */
/* ------------------------------------------------------------------ */

export const HARVEST_PREFIX = "[harvest from tab ";

/** 收割回执的可解析头（board-core.parseHarvestMessage 识别）。 */
export function harvestHead(label: string, project: string): string {
	return `${HARVEST_PREFIX}${label} (${project})]`;
}

/**
 * 最小信封：tab 名 / 相位 / commit / 时间戳 / 来源标记 + 抓取到的回复全文
 * （clipMessage 预算内）。来源标记写明「机械收割」，与 tab 自报区分。
 */
export function buildHarvestEnvelope(facts: {
	label: string;
	project: string;
	phase: string;
	commit?: string;
	at: string;
	reply: string;
}): string {
	const meta = [
		`相位 ${facts.phase}`,
		facts.commit ? `commit ${facts.commit}` : "commit 不可知（非 git 或读取失败）",
		`收割于 ${facts.at}`,
		"来源: 机械收割（tab 未自报；origin 侧扩展零 LLM 抓取其最后一条正式回复）",
	].join(" · ");
	return `${harvestHead(facts.label, facts.project)}\n${meta}\n\n${clipMessage(facts.reply)}`;
}

/** Outcome 行（台账/看板只要一行结论）：回复首个非空行压成单行。 */
export function oneLineOutcome(reply: string, max = 200): string {
	const first = reply.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
	const line = first.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max)}…` : line;
}

/* ------------------------------------------------------------------ */
/* 编排（index.ts 接线；冒烟直调）                                        */
/* ------------------------------------------------------------------ */

export interface HarvestDeps {
	/** 该 tab 当前台账相位（null = 无记录）。reported/closed = 快车道已交付，跳过。 */
	ledgerStatus: () => TabStatus | null;
	/** registry 查 tab：会话文件 + 项目目录。 */
	tabOf: () => { sessionFile?: string; project: string } | null;
	/** Git runner（commit 证据）；缺省真 git。 */
	git?: GitRunner;
	now?: () => string;
	/** 注入 origin（followUp）。 */
	deliver: (text: string) => void;
	/** 台账落盘：status reported + source harvest + outcome/commit。 */
	markHarvested: (patch: { project: string; outcome: string; commit?: string; at: string; source: "harvest" }) => void;
	/** 无物可收割时的诚实通知（不注入）。 */
	notify?: (text: string) => void;
}

export interface HarvestOutcome {
	ok: boolean;
	message: string;
	delivered?: boolean;
}

export async function harvestTab(deps: HarvestDeps, label: string, phaseHint: string): Promise<HarvestOutcome> {
	const at = (deps.now ?? (() => new Date().toISOString()))();
	const status = deps.ledgerStatus();
	if (status === "reported" || status === "closed") {
		return { ok: true, message: `tab ${label} already ${status} — fast lane delivered, no harvest` };
	}
	const tab = deps.tabOf();
	if (!tab?.sessionFile) {
		deps.notify?.(`tab ${label} 到达终态但无可收割的会话文件，跳过机械收割`);
		return { ok: false, message: `tab ${label}: no session file to harvest` };
	}
	const reply = lastFormalReply(tab.sessionFile);
	if (!reply) {
		deps.notify?.(`tab ${label} 会话中无可收割的 assistant 回复，跳过机械收割`);
		return { ok: false, message: `tab ${label}: no assistant reply to harvest` };
	}
	const phase = status ?? phaseHint;
	const evidence = await collectEvidence(deps.git ?? execGit, tab.project);
	const commit = evidence?.head ?? undefined;
	deps.deliver(
		buildHarvestEnvelope({ label, project: tab.project, phase, ...(commit ? { commit } : {}), at, reply: reply.text }),
	);
	const outcome = oneLineOutcome(reply.text);
	deps.markHarvested({ project: tab.project, outcome, ...(commit ? { commit } : {}), at, source: "harvest" });
	return {
		ok: true,
		delivered: true,
		message: `tab ${label} harvested (phase ${phase}${commit ? `, commit ${commit}` : ""}, turn ${reply.turn}${reply.errored ? ", error fallback" : ""})`,
	};
}
