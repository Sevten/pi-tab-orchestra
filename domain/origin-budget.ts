/**
 * origin-budget — origin 回合预算（软提醒；DESIGN-final §7 "origin 回合预算"）。
 *
 * 对"该派没派"的软提醒（与 P9 origin-long-turn 提醒级互补：P9=事后告知，
 * 预算=事中在长动作结果尾部提醒）。2026-11-16 拍板：观察期收口——纯软模式转正，
 * 硬阈值拦截机制真正退役（原 block 路径与 maxConsecutiveBlocks 防死锁放行一并移除，
 * 不再用 999 之类魔法数假装关闭）；默认启用取代逐场地 opt-in。
 *
 * 规则：
 * - 计数：每个回合（一条输入触发的完整执行）内统计"长动作"工具调用
 *   （默认 bash/edit/write；read/grep/find/ls 等轻只读不计，可配置）；
 * - 软阈值（默认 3）：不拦截，第 N 次起在该次工具结果尾部追加提醒（考虑 tab_spawn 派遣）；
 * - 回合边界与 P6 回合归属判定一致（input 事件即新回合起点），回合开始计数清零；
 * - 被派遣的 tab 不启用（tab 受 P6 toolPolicy 约束，预算管的是 origin 自己）。
 *
 * 配置（env 优先；无任何配置时按内置默认启用软提醒）：
 * - 项目级 `.pi/origin-budget.json`（场地显式配置，随项目走）；
 * - env `PI_PROJECT_SWITCHER_ORIGIN_BUDGET`（JSON，整体覆盖文件；测试/一次性提额用）；
 * - 显式关闭：配置里 `{"enabled": false}`（env 同理）；
 * - 向后兼容：老场地文件带的 hardThreshold / maxConsecutiveBlocks 字段静默容忍并忽略
 *   （配置格式变更须向后兼容是项目章程硬约束）。
 */

export const ORIGIN_BUDGET_ENV_VAR = "PI_PROJECT_SWITCHER_ORIGIN_BUDGET";
export const ORIGIN_BUDGET_CONFIG_FILE = ".pi/origin-budget.json";

export interface OriginBudgetConfig {
	enabled: boolean;
	/** 软阈值：第 N 次长动作起，在该次工具结果尾部附提醒 */
	softThreshold: number;
	/** 计入预算的工具（长动作）；轻只读不计 */
	longTools: string[];
}

export const DEFAULT_LONG_TOOLS = ["bash", "edit", "write"];

export const DEFAULT_ORIGIN_BUDGET: OriginBudgetConfig = {
	enabled: true,
	softThreshold: 3,
	longTools: DEFAULT_LONG_TOOLS,
};

/**
 * 校验并归一化配置；返回问题描述或归一化后的配置。
 * 退役字段（hardThreshold / maxConsecutiveBlocks）静默容忍并忽略，不报错不警告。
 */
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
	if (r.longTools !== undefined) {
		if (!Array.isArray(r.longTools) || !r.longTools.length || r.longTools.some((t) => typeof t !== "string" || !t.trim()))
			return { error: "longTools must be a non-empty array of tool names" };
		cfg.longTools = [...new Set(r.longTools as string[])];
	}
	return { config: cfg };
}

/**
 * 解析配置来源：文件为场地显式配置，env 整体覆盖；两者皆无（或皆非法）时
 * 回落 defaultConfig（handlers 传 DEFAULT_ORIGIN_BUDGET 实现「默认启用」；
 * 显式 `"enabled": false` 恒可关闭）。非法来源如实警告并忽略（回落到另一来源）。
 */
export function resolveOriginBudget(sources: {
	envRaw?: string | undefined;
	fileRaw?: string | undefined;
	/** 两来源皆无有效配置时的兜底（默认启用语义）；null = 不启用 */
	defaultConfig?: OriginBudgetConfig | null;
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
	config ??= sources.defaultConfig ?? null;
	return { config: config && config.enabled ? config : null, warnings };
}

/**
 * origin 回合预算执行器（origin 进程内状态）。
 * 回合边界由调用方经 onInput() 驱动（input 事件 = 新回合起点，同 P6 回合归属判定）。
 * 纯软模式：只计数与提醒，从不拦截。
 */
export class OriginBudget {
	private readonly longTools: Set<string>;
	private readonly cfg: OriginBudgetConfig;
	private longCalls = 0;

	constructor(cfg: OriginBudgetConfig) {
		this.cfg = cfg;
		this.longTools = new Set(cfg.longTools);
	}

	/** 回合边界：新输入到达，计数清零 */
	onInput(): void {
		this.longCalls = 0;
	}

	/**
	 * tool_call 计数。返回 false 表示非长动作（不计数）。
	 * nested（codemode 子调用）不计——父调用已计。
	 */
	onToolCall(toolName: string, opts?: { nested?: boolean }): boolean {
		if (!this.longTools.has(toolName) || opts?.nested) return false;
		this.longCalls += 1;
		return true;
	}

	/**
	 * tool_result 钩子：返回要追加到该次结果尾部的提醒文本，或 null。
	 * 软阈值提醒（第 softThreshold 次起每次附），一行、不拦截。
	 */
	onToolResult(toolName: string): string | null {
		if (!this.longTools.has(toolName)) return null;
		if (this.longCalls >= this.cfg.softThreshold) {
			return (
				`\n\n【origin 回合预算】本回合长动作已 ${this.longCalls} 次（软阈值 ${this.cfg.softThreshold}）：` +
				`考虑 tab_spawn 派遣，保持 origin 回合秒级返回。`
			);
		}
		return null;
	}

	/** 快照/调试摘要 */
	get summary(): string {
		return `origin-budget soft=${this.cfg.softThreshold} (this turn: ${this.longCalls})`;
	}
}
