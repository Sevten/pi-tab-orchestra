/**
 * 紧急唤醒通道（2026-11-12 讨论留痕落地，docs/notes/2026-11-12-紧急唤醒通道-讨论留痕.md）。
 *
 * 设计要点：
 * - 发方唤醒收窄为**封闭理由码枚举**（四个值），无自由文本的急迫自述入口——
 *   「不知道选哪个方案」在这套枚举里无法成句，掺水不是被禁止的，是无法表达的。
 * - 三条纪律：节流 + 每 tab 每日上限；每条唤醒必须在最终报告里事后复盘；
 *   自由布尔 `wake: true` 已删除（膨胀入口）。
 * - 与 watchdog 互补不重叠：本通道管「tab 看见世界出事」，watchdog 管 tab 说不出话。
 * - 这是唯一允许 tab 侧直接唤醒 origin 回合的通道（watchdog 告警是监督面自有的）；
 *   普通投递一律不唤醒（走看板 + 空闲间接路径）。
 *
 * 机械流：tab 调 tab_urgent 工具 → 节流/上限判定（本模块状态文件）→ 通过则投
 * kind:"urgent" 邮箱邮件；origin 侧邮箱轮询消费 → 落 urgent-wake 事件 +
 * sendUserMessage(followUp) 直接唤醒。超限降级：不投唤醒邮件，只留状态
 * （工具回执如实告知），tab 走正常投递。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeMailChecked, URGENT_REASONS, isUrgentReason, type UrgentPayload } from "./mailbox.ts";
import { assertNotProductionStateRoot } from "../core/test-guard.ts";

// 封闭理由码正本在 mailbox.ts（邮箱收侧校验同源）；此处转出口供工具/测试引用。
export { URGENT_REASONS, isUrgentReason };
export type UrgentReason = (typeof URGENT_REASONS)[number];

/** 每 tab 每日上限（讨论留痕 §四建议值）。 */
export const URGENT_DAILY_CAP = 3;
/** 节流：两次紧急唤醒之间的最小间隔。 */
export const URGENT_THROTTLE_MS = 10 * 60 * 1000;

/** 状态文件名（stateRoot 下，每 tab sessionId 一条；日界以 UTC 日期计）。 */
export const URGENT_STATE_FILE = "urgent-wake.json";

export interface UrgentStateEntry {
	/** UTC 日期（YYYY-MM-DD）；跨日自动清零。 */
	date: string;
	/** 本日已发送（含降级判过的）紧急唤醒次数。 */
	count: number;
	/** 上次发送时刻（epoch ms），节流判据。 */
	lastAt?: number;
}

export type UrgentState = Record<string, UrgentStateEntry>;

export function resolveUrgentStatePath(stateRoot: string): string {
	return join(stateRoot, URGENT_STATE_FILE);
}

export function loadUrgentState(path: string): UrgentState {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as UrgentState;
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {}; // missing/corrupt: fresh state (cap 是防膨胀阀门，不是审计正本)
	}
}

export function saveUrgentState(path: string, state: UrgentState): void {
	assertNotProductionStateRoot(path);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(state, null, "\t"));
}

export function utcDayOf(nowMs: number): string {
	return new Date(nowMs).toISOString().slice(0, 10);
}

export type UrgentDecision =
	| { ok: true; count: number }
	| { ok: false; degraded: "throttled" | "daily-cap"; count: number; retryAfterMs?: number };

/** 纯判定：节流 + 每日上限（跨日自动清零）。 */
export function decideUrgent(
	state: UrgentState,
	sessionId: string,
	nowMs: number,
	today = utcDayOf(nowMs),
): UrgentDecision {
	const entry = state[sessionId];
	const fresh = !entry || entry.date !== today;
	const count = fresh ? 0 : entry.count;
	if (count >= URGENT_DAILY_CAP) return { ok: false, degraded: "daily-cap", count };
	const lastAt = fresh ? undefined : entry.lastAt;
	if (lastAt !== undefined && nowMs - lastAt < URGENT_THROTTLE_MS) {
		return {
			ok: false,
			degraded: "throttled",
			count,
			retryAfterMs: URGENT_THROTTLE_MS - (nowMs - lastAt),
		};
	}
	return { ok: true, count };
}

/** 判过即记账（含降级：超限尝试也占账，防止刷状态文件试探）。 */
export function recordUrgent(
	state: UrgentState,
	sessionId: string,
	nowMs: number,
	today = utcDayOf(nowMs),
): UrgentStateEntry {
	const entry = state[sessionId];
	const fresh = !entry || entry.date !== today;
	const next: UrgentStateEntry = {
		date: today,
		count: (fresh ? 0 : entry.count) + 1,
		lastAt: nowMs,
	};
	state[sessionId] = next;
	return next;
}

export function formatUrgentWakeBody(
	label: string,
	project: string,
	payload: Pick<UrgentPayload, "reason" | "fact">,
): string {
	return (
		`[urgent-wake] tab ${label} (${project}) · reason: ${payload.reason}\n` +
		`${payload.fact}\n` +
		"(紧急唤醒通道：tab 声明世界侧出事，直接唤醒本回合处理。事后须在该 tab 的最终报告里复盘本条唤醒的理由码与事实。)"
	);
}

export interface UrgentWakeOutcome {
	/** true = 唤醒邮件已投邮箱（origin 将被直接唤醒）。 */
	sent: boolean;
	/** 降级原因（节流/超限）；降级时不投邮件，tab 走正常投递。 */
	degraded?: "throttled" | "daily-cap";
	count: number;
	retryAfterMs?: number;
	message: string;
}

export interface UrgentWakeDeps {
	originSessionId: string;
	/** 本 tab 会话 id（状态记账主键 + 邮件回程路由）。 */
	sessionId: string;
	label: string;
	project: string;
	reason: UrgentReason;
	fact: string;
	mailboxDir: string;
	stateRoot: string;
	now?: () => number;
}

/** tab 侧入口：判定 → 记账 → 投 kind:"urgent" 邮件（或降级）。零 LLM。 */
export function sendUrgentWake(deps: UrgentWakeDeps): UrgentWakeOutcome {
	const nowMs = (deps.now ?? Date.now)();
	const statePath = resolveUrgentStatePath(deps.stateRoot);
	const state = loadUrgentState(statePath);
	const decision = decideUrgent(state, deps.sessionId, nowMs);
	if (!decision.ok) {
		// 降级不占账：上限是「成功唤醒/日」的防膨胀阀门，被拒的尝试不消耗配额
		return {
			sent: false,
			degraded: decision.degraded,
			count: decision.count,
			...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
			message:
				decision.degraded === "daily-cap"
					? `urgent wake rejected: daily cap reached (${decision.count}/${URGENT_DAILY_CAP} today). Continue working and report through the normal delivery pipeline.`
					: `urgent wake throttled: minimum interval is ${URGENT_THROTTLE_MS / 60000} min (retry in ~${Math.ceil((decision.retryAfterMs ?? 0) / 60000)} min). Use the normal delivery pipeline meanwhile.`,
		};
	}
	const entry = recordUrgent(state, deps.sessionId, nowMs); // 判过即记账（仅成功路径）
	try {
		saveUrgentState(statePath, state);
	} catch (err) {
		/* 记账失败不阻断唤醒（唤醒优先；防膨胀阀门降级为尽力而为） */
		void err;
	}
	const payload: UrgentPayload = {
		reason: deps.reason,
		fact: deps.fact,
		tabSessionId: deps.sessionId,
	};
	const mail = writeMailChecked({
		kind: "urgent",
		originSessionId: deps.originSessionId,
		to: ["用户面", "origin(lazy)"],
		from: { label: deps.label, project: deps.project },
		urgent: payload,
		at: new Date(nowMs).toISOString(),
	}, { dir: deps.mailboxDir });
	if (!mail) {
		return {
			sent: false,
			count: entry.count,
			message: "urgent wake suppressed at chokepoint (self/no-lineage delivery): no mail.",
		};
	}
	return {
		sent: true,
		count: entry.count,
		message:
			`urgent wake sent (reason: ${deps.reason}; ${entry.count}/${URGENT_DAILY_CAP} today). ` +
			"The dispatching session is woken directly. You MUST post-mortem this wake in your final report: state the reason code and the fact.",
	};
}
