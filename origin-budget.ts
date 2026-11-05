/**
 * origin-budget — origin 回合预算（DESIGN-final §7 Backlog "origin 回合预算"）。
 *
 * 对"该派没派"的机械兜底（与 P9 origin-long-turn 提醒级互补：提醒=事后告知，
 * 预算=事前拦截）。复用 P6 PolicyEnforcer 的骨架思路（tool_call 拦截 + 回合边界
 * 重置 + 撞墙计数），但方向相反：不是 tab 的派遣 policy，而是 origin 场地开关，
 * 反向约束 origin 自身的回合。
 *
 * 规则（▲已决 2026-11-05，与用户确认）：
 * - 计数：每个回合（一条输入触发的完整执行）内统计"长动作"工具调用
 *   （默认 bash/edit/write；read/grep/find/ls 等轻只读不计，可配置）；
 * - 软阈值（默认 3）：不拦截，在该次工具结果尾部追加提醒（考虑 switch_project 派遣）；
 * - 硬阈值（默认 6）：block 该次调用，reason 注明"回合预算耗尽：请派遣或向用户说明"；
 *   第 N 次长动作被拦时前 N-1 次已执行——只能拦下一次调用，叫不停已花掉的时间，
 *   故软阈值先行；
 * - 防死锁放行：同回合连续 block 达 maxConsecutiveBlocks（默认 3）次后，本回合
 *   后续长动作自动放行并在结果尾部如实提示（v1 简化：不做用户豁免短语检测，
 *   连续撞墙即视为"确需亲自做"，误伤自动解除）；
 * - 回合边界与 P6 回合归属判定一致（input 事件即新回合起点），回合开始计数清零；
 * - 场地开关：仅配置存在且启用时生效（steward 场地用，别的项目不受影响）；
 *   被派遣的 tab 不启用（tab 受 P6 toolPolicy 约束，预算管的是 origin 自己）。
 *
 * 配置（与 P6 同思路：env 优先，项目级文件为场地正本）：
 * - 项目级 `.pi/origin-budget.json`（场地开关，随项目走）；
 * - env `PI_PROJECT_SWITCHER_ORIGIN_BUDGET`（JSON，整体覆盖文件；测试/一次性提额用）。
 */

export const ORIGIN_BUDGET_ENV_VAR = "PI_PROJECT_SWITCHER_ORIGIN_BUDGET";
export const ORIGIN_BUDGET_CONFIG_FILE = ".pi/origin-budget.json";

export interface OriginBudgetConfig {
	enabled: boolean;
	/** 软阈值：第 N 次长动作起，在该次工具结果尾部附提醒 */
	softThreshold: number;
	/** 硬阈值：第 N 次长动作起 block（前 N-1 次已执行） */
	hardThreshold: number;
	/** 计入预算的工具（长动作）；轻只读不计 */
	longTools: string[];
	/** 同回合连续 block 达此数后自动放行以免死锁 */
	maxConsecutiveBlocks: number;
}

export const DEFAULT_LONG_TOOLS = ["bash", "edit", "write"];

export const DEFAULT_ORIGIN_BUDGET: OriginBudgetConfig = {
	enabled: true,
	softThreshold: 3,
	hardThreshold: 6,
	longTools: DEFAULT_LONG_TOOLS,
	maxConsecutiveBlocks: 3,
};

/** 校验并归一化配置；返回问题描述或归一化后的配置。 */
export function parseOriginBudgetConfig(raw: unknown): { config: OriginBudgetConfig } | { error: string } {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw))
		return { error: "config must be a JSON object" };
	const r = raw as Record<string, unknown>;
	const cfg: OriginBudgetConfig = { ...DEFAULT_ORIGIN_BUDGET };
	if (r.enabled !== undefined) {
		if (typeof r.enabled !== "boolean") return { error: "enabled must be a boolean" };
		cfg.enabled = r.enabled;
	}
	const posInt = (v: unknown): number | null =>
		typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : null;
	if (r.softThreshold !== undefined) {
		const v = posInt(r.softThreshold);
		if (v === null) return { error: "softThreshold must be a positive integer" };
		cfg.softThreshold = v;
	}
	if (r.hardThreshold !== undefined) {
		const v = posInt(r.hardThreshold);
		if (v === null) return { error: "hardThreshold must be a positive integer" };
		cfg.hardThreshold = v;
	}
	if (cfg.hardThreshold <= cfg.softThreshold)
		return { error: `hardThreshold (${cfg.hardThreshold}) must be greater than softThreshold (${cfg.softThreshold})` };
	if (r.longTools !== undefined) {
		if (!Array.isArray(r.longTools) || !r.longTools.length || r.longTools.some((t) => typeof t !== "string" || !t.trim()))
			return { error: "longTools must be a non-empty array of tool names" };
		cfg.longTools = [...new Set(r.longTools as string[])];
	}
	if (r.maxConsecutiveBlocks !== undefined) {
		const v = posInt(r.maxConsecutiveBlocks);
		if (v === null) return { error: "maxConsecutiveBlocks must be a positive integer" };
		cfg.maxConsecutiveBlocks = v;
	}
	return { config: cfg };
}

/**
 * 解析配置来源：文件为场地正本，env 整体覆盖（与 P6 env 优先同思路）。
 * 非法来源如实警告并忽略（回落到另一来源）。
 */
export function resolveOriginBudget(sources: {
	envRaw?: string | undefined;
	fileRaw?: string | undefined;
}): { config: OriginBudgetConfig | null; warnings: string[] } {
	const warnings: string[] = [];
	let config: OriginBudgetConfig | null = null;
	for (const [name, raw] of [
		["file", sources.fileRaw],
		["env", sources.envRaw],
	] as const) {
		if (raw === undefined || raw === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			warnings.push(`invalid JSON in origin-budget ${name}, ignored`);
			continue;
		}
		const r = parseOriginBudgetConfig(parsed);
		if ("error" in r) {
			warnings.push(`invalid origin-budget ${name} config (${r.error}), ignored`);
			continue;
		}
		config = r.config;
	}
	return { config: config && config.enabled ? config : null, warnings };
}

export type BudgetCallDecision =
	| { kind: "allow" }
	| { kind: "block"; reason: string }
	| { kind: "release"; note: string };

/**
 * origin 回合预算执行器（origin 进程内状态）。
 * 回合边界由调用方经 onInput() 驱动（input 事件 = 新回合起点，同 P6 回合归属判定）。
 */
export class OriginBudget {
	private readonly longTools: Set<string>;
	private readonly cfg: OriginBudgetConfig;
	private longCalls = 0;
	private consecutiveBlocks = 0;
	private bypassed = false;
	/** 防死锁放行时挂到该次工具结果尾部的提示 */
	private pendingNote: string | null = null;

	constructor(cfg: OriginBudgetConfig) {
		this.cfg = cfg;
		this.longTools = new Set(cfg.longTools);
	}

	/** 回合边界：新输入到达，计数清零 */
	onInput(): void {
		this.longCalls = 0;
		this.consecutiveBlocks = 0;
		this.bypassed = false;
		this.pendingNote = null;
	}

	/**
	 * tool_call 判定。返回 null 表示非长动作（不计数不拦截）。
	 * nested（codemode 子调用）不计——父调用已计。
	 */
	onToolCall(toolName: string, opts?: { nested?: boolean }): BudgetCallDecision | null {
		if (!this.longTools.has(toolName) || opts?.nested) return null;
		if (this.bypassed) return { kind: "allow" };
		// 防死锁：连续撞墙达上限，本回合放行（如实提示，不静默）
		if (this.consecutiveBlocks >= this.cfg.maxConsecutiveBlocks) {
			this.bypassed = true;
			const note = `【origin 回合预算】预算已连续拦截 ${this.consecutiveBlocks} 次，本轮放行以免死锁；请确认这些动作确实不该派遣（switch_project）。`;
			this.pendingNote = note;
			return { kind: "release", note };
		}
		if (this.longCalls + 1 >= this.cfg.hardThreshold) {
			this.consecutiveBlocks += 1;
			return {
				kind: "block",
				reason:
					`origin 回合预算耗尽：本回合长动作已 ${this.longCalls} 次，硬阈值 ${this.cfg.hardThreshold}。` +
					`请用 switch_project 派遣该子任务，或向用户说明原因由用户决定提额；` +
					`连续拦截 ${this.cfg.maxConsecutiveBlocks} 次将自动放行以免死锁`,
			};
		}
		this.longCalls += 1;
		this.consecutiveBlocks = 0;
		return { kind: "allow" };
	}

	/**
	 * tool_result 钩子：返回要追加到该次结果尾部的提醒文本，或 null。
	 * 软阈值提醒（第 softThreshold 次起每次附）；防死锁放行提示优先合并。
	 */
	onToolResult(toolName: string): string | null {
		if (!this.longTools.has(toolName)) return null;
		const parts: string[] = [];
		if (this.pendingNote) {
			parts.push(this.pendingNote);
			this.pendingNote = null;
		}
		if (this.longCalls >= this.cfg.softThreshold) {
			parts.push(
				`【origin 回合预算】本回合长动作已 ${this.longCalls} 次（软阈值 ${this.cfg.softThreshold}）：` +
					`多命令/跨项目的长任务考虑 switch_project 派遣，保持 origin 回合秒级返回。`,
			);
		}
		return parts.length ? "\n\n" + parts.join("\n") : null;
	}

	/** 快照/调试摘要 */
	get summary(): string {
		return `origin-budget ${this.cfg.softThreshold}/${this.cfg.hardThreshold} (this turn: ${this.longCalls}${this.bypassed ? ", bypassed" : ""})`;
	}
}
