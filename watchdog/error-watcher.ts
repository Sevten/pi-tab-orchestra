/**
 * error-watcher — tab 侧「源头即时带话」（DESIGN-final 补录四②，未实施→已实施）。
 *
 * 事件优先原则：异常按「有无事件源」分通道——API 错误风暴/工具错连击有事件源
 * （tab 亲耳听见 message_end/tool_result），本地计数达阈值（默认 2 连错，可配）
 * 即经既有 mailbox 向 origin 投信，携带错误原文；每 episode 仅一封（自愈后可
 * 再发新封）。无事件源的静默挂死/overdue 仍归 watchdog 轮询（其 provider-error
 * 信号降级为后备，快照带 errorMailedAt 则同 episode 跳过）。
 *
 * 纯逻辑（本模块）+ 接线（index.ts）。文案纪律：只送「信号名+计数+起始+错误
 * 原文」，不做错误诊断文案。
 */

import { MAILBOX_DIR, writeMailChecked } from "../delivery/mailbox.ts";

/** 阈值 env（连续模型调用错误次数，≥1；默认 2）。 */
export const ERROR_WATCH_THRESHOLD_ENV_VAR = "PI_PPS_TAB_ERR_THRESHOLD";
export const DEFAULT_ERROR_WATCH_THRESHOLD = 2;

export function resolveErrorWatchThreshold(envValue: string | undefined): number {
	const n = Number(envValue);
	return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_ERROR_WATCH_THRESHOLD;
}

export interface ErrorWatchDeps {
	/** 本 tab 的 origin 会话 id（无则不投信——非派遣 tab 正常降级）。 */
	originSessionId: string;
	mailboxDir?: string;
	/** 投信时的 tab 展示信息。 */
	tabLabel: string;
	tabProject: string;
	/** 达阈阈值（连续错误次数）。 */
	threshold: number;
	now?: () => string;
}

/**
 * tab 侧错误连击监视器：observe(streak, message, at) 达阈值即投一封
 * kind="tab-error" 邮件（携带错误原文+起始时间+连击数）；episode 内不重投，
 * reset()（错误风暴自愈：某轮正常收尾）后允许投下一封。
 */
export class ErrorWatcher {
	private mailed = false;
	private readonly deps: ErrorWatchDeps;

	constructor(deps: ErrorWatchDeps) {
		this.deps = deps;
	}

	/** 风暴自愈（一轮正常收尾）：清 episode 标记，下次风暴可再投。 */
	reset(): void {
		this.mailed = false;
	}

	/**
	 * 观测一次错误连击。返回是否投了信。
	 * @param streak 当前连续模型调用错误次数（快照 apiFailStreak 同源）
	 * @param message 错误原文（快照已截断，直传）
	 * @param at 错误风暴起始时间（ISO）
	 */
	observe(streak: number, message: string, at: string): boolean {
		if (this.mailed || streak < this.deps.threshold) return false;
		if (!this.deps.originSessionId) return false;
		this.mailed = true;
		const mailedAt = this.deps.now?.() ?? new Date().toISOString();
		// 补录十七（§8-4）：迁入统一队列——delivery 信封（sender=system，kind=系统
		// 通知，system.type=tab-error）；正文保留 [tab-error] 抬头与错误原文；
		// at 参数仍是错误风暴起始时间（保留原口径）。
		const mail = writeMailChecked({
			kind: "delivery",
			originSessionId: this.deps.originSessionId,
			from: { label: this.deps.tabLabel, project: this.deps.tabProject },
			delivery: {
				kind: "系统通知",
				text: formatErrorMailBody(this.deps.tabLabel, this.deps.tabProject, { message, at, streak }),
				system: { type: "tab-error", streak, startedAt: at },
				tabSessionId: "",
			},
			at: mailedAt,
		}, { dir: this.deps.mailboxDir ?? MAILBOX_DIR });
		if (!mail) return false; // chokepoint 拦截（自产/无血统）：零邮件零事件，不算已投
		return true;
	}
}

/** 投给 origin 的错误邮件文本（只送事实：信号名+计数+起始+错误原文）。 */
export function formatErrorMailBody(label: string, project: string, e: { message: string; at: string; streak: number }): string {
	return `[tab-error] ${label} (${project}) 连续 ${e.streak} 个错误回合（起于 ${e.at}），错误原文：\n${e.message}`;
}
