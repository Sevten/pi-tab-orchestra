/**
 * idle-exit — tab 空闲计时自杀（DESIGN-final §3.3.3 ④，2026-11-06 修订）。
 *
 * 语义 = "回报验收后一段时间无追问再关"：return_project 之后（以及此后每次
 * 收到 steer/注入消息之后）启动空闲计时器；期间再收到任何消息即重置；到期
 * 未动则给自己所在 tmux 窗口 send-keys "/quit"。判断在 tab 侧自完成，不新增
 * origin 销毁工具。/return-project --close 的立即退出仍是显式手段。
 *
 * 配置（就近优先，0 = 禁用）：
 *   1. env PI_PROJECT_SWITCHER_TAB_IDLE_MINUTES（派遣方可 per-tab 覆盖）
 *   2. 项目级 .pi/tab-idle.json 的 {"idleTimeoutMinutes": 20}
 *   3. 默认 30 分钟
 *
 * 退出前留痕：往 origin mailbox 投一封 tombstone（含 sessionId 与退出时间），
 * origin 侧以卡片呈现（零 token），并顺手清掉该 tab 的挂起问题——状态栏不再
 * 招揽发给死人的答案。
 *
 * 本模块只做纯逻辑（配置解析、计时判定、留痕邮件）；pi/tmux 接线在 index.ts。
 */

import { MAILBOX_DIR, writeMail } from "./mailbox.ts";

export const IDLE_ENV_VAR = "PI_PROJECT_SWITCHER_TAB_IDLE_MINUTES";
export const IDLE_CONFIG_FILE = ".pi/tab-idle.json";
export const DEFAULT_IDLE_MINUTES = 30;

/** 检查粒度：分钟级计时器用不着更勤，1 分钟误差对 30 分钟阈值可忽略。 */
export const IDLE_TICK_MS = 60_000;

export interface IdleConfig {
	/** 空闲多少分钟自退；0 = 禁用。 */
	minutes: number;
	warnings: string[];
}

/** 解析一个"分钟数"取值：非负整数才收，其余报警告（不静默改用户的配置）。 */
function parseMinutes(raw: string): number | null {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const n = Number(trimmed);
	return Number.isSafeInteger(n) ? n : null;
}

export function resolveIdleConfig(opts: { envRaw?: string; fileRaw?: string }): IdleConfig {
	const warnings: string[] = [];
	if (opts.envRaw != null) {
		const n = parseMinutes(opts.envRaw);
		if (n != null) return { minutes: n, warnings };
		warnings.push(`${IDLE_ENV_VAR} is not a non-negative integer ("${opts.envRaw.slice(0, 40)}"), falling back to file/default`);
	}
	if (opts.fileRaw != null) {
		try {
			const parsed = JSON.parse(opts.fileRaw) as { idleTimeoutMinutes?: unknown };
			if (parsed.idleTimeoutMinutes !== undefined) {
				if (typeof parsed.idleTimeoutMinutes === "number" && Number.isSafeInteger(parsed.idleTimeoutMinutes) && parsed.idleTimeoutMinutes >= 0) {
					return { minutes: parsed.idleTimeoutMinutes, warnings };
				}
				warnings.push(`${IDLE_CONFIG_FILE}: idleTimeoutMinutes must be a non-negative integer, falling back to default`);
			}
		} catch {
			warnings.push(`${IDLE_CONFIG_FILE} is not valid JSON, falling back to default`);
		}
	}
	return { minutes: DEFAULT_IDLE_MINUTES, warnings };
}

/* ------------------------------------------------------------------ */
/* 计时器（时钟与动作注入，便于单测）                                  */
/* ------------------------------------------------------------------ */

export interface IdleWatchdogOptions {
	/** 空闲阈值（分钟）；0 = 永不触发。 */
	minutes: number;
	now?: () => number;
	/** 到期动作（实现方负责留痕 + send-keys /quit）。 */
	onExpire(): void;
}

export class IdleWatchdog {
	private readonly minutes: number;
	private readonly now: () => number;
	private readonly onExpire: () => void;
	private armed = false;
	private fired = false;
	private lastActivity = 0;

	constructor(opts: IdleWatchdogOptions) {
		this.minutes = opts.minutes;
		this.now = opts.now ?? Date.now;
		this.onExpire = opts.onExpire;
	}

	get enabled(): boolean {
		return this.minutes > 0;
	}

	get isArmed(): boolean {
		return this.armed && !this.fired;
	}

	/** 回报后启动（重新回报会重新计时）。 */
	arm(): void {
		if (!this.enabled) return;
		this.armed = true;
		this.fired = false;
		this.lastActivity = this.now();
	}

	/** 任何消息/回合活动：重置计时（未启动则忽略——没回报过就不该自杀）。 */
	touch(): void {
		if (!this.isArmed) return;
		this.lastActivity = this.now();
	}

	stop(): void {
		this.armed = false;
		this.fired = false;
	}

	/** 剩余分钟（向上取整，状态栏用）；未启动返回 null。 */
	get remainingMinutes(): number | null {
		if (!this.isArmed) return null;
		const left = this.minutes * 60_000 - (this.now() - this.lastActivity);
		return Math.max(0, Math.ceil(left / 60_000));
	}

	/**
	 * 定时检查。忙（回合进行中）视同活动：正在干活的 tab 不该被杀。
	 * 返回 true 表示本次触发了退出。
	 */
	check(idle: boolean): boolean {
		if (!this.isArmed) return false;
		if (!idle) {
			this.lastActivity = this.now();
			return false;
		}
		if (this.now() - this.lastActivity < this.minutes * 60_000) return false;
		// 一次性：触发即失效，避免 onExpire 失败后反复自杀
		this.fired = true;
		this.onExpire();
		return true;
	}
}

/* ------------------------------------------------------------------ */
/* 留痕：tombstone 邮件（origin 侧零 token 卡片）                      */
/* ------------------------------------------------------------------ */

export interface TombstoneDeps {
	originSessionId: string;
	tabSessionId: string;
	tabLabel: string;
	tabProject: string;
	/** 生效的空闲阈值（分钟），写进留痕便于事后对账。 */
	idleMinutes: number;
	mailboxDir?: string;
	exitedAt?: string;
}

/**
 * 投递 tombstone。返回 false = 无 origin 可投递（不是被派遣的 tab）。
 *
 * 补录十七（§8-4）：改走统一队列——delivery 信封（sender=system，kind=系统
 * 通知，system.type=tombstone 携带机械侧效果事实）；origin 侧的旧式 tombstone
 * 邮件解析保留一版兼容回放（mailbox isDeliverable + index receiveTombstone）。
 */
export function writeTombstoneMail(deps: TombstoneDeps): boolean {
	if (!deps.originSessionId) return false;
	const exitedAt = deps.exitedAt ?? new Date().toISOString();
	writeMail(deps.mailboxDir ?? MAILBOX_DIR, {
		kind: "delivery",
		originSessionId: deps.originSessionId,
		from: { label: deps.tabLabel, project: deps.tabProject },
		delivery: {
			kind: "系统通知",
			text: `[tab 自退 ${deps.tabLabel}] 空闲 ${deps.idleMinutes} 分钟无追问，于 ${exitedAt} 自行退出。`,
			system: {
				type: "tombstone",
				sessionId: deps.tabSessionId,
				exitedAt,
				idleMinutes: deps.idleMinutes,
			},
			tabSessionId: deps.tabSessionId,
		},
		at: exitedAt,
	});
	return true;
}
