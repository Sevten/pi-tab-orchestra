/**
 * origin-budget — origin 回合预算（软提醒；DESIGN-final §7 "origin 回合预算"）。
 *
 * 对"该派没派"的软提醒（与 P9 origin-long-turn 提醒级互补：P9=事后告知，
 * 预算=事中在长动作结果尾部提醒）。2026-11-16 拍板：观察期收口——纯软模式转正，
 * 硬阈值拦截机制真正退役（原 block 路径与 maxConsecutiveBlocks 防死锁放行一并移除，
 * 不再用 999 之类魔法数假装关闭）；默认启用取代逐场地 opt-in。
 *
 * 规则：
 * - 计数口径（2026-11-17 拍板翻转，黑名单 → **豁免制**）：未在豁免清单
 *   （exemptTools）内的一切工具调用一律计数——含 bash/edit/write 与任何第三方
 *   扩展工具（web_search/MCP/自定义工具……）。旧口径只数 [bash,edit,write]，
 *   其他扩展工具完全不计（实证：一回合三十次 web_search 零提醒）。豁免清单 =
 *   纯只读（read/grep/find/ls）+ 本扩展自有工具（tab_* / portfolio / list_* …，
 *   它们本身就是「派出去」这个动作的载体，不该被催）。
 * - 软阈值（默认 3）：不拦截，第 N 次起在该次工具结果尾部追加提醒（考虑 tab_spawn 派遣），
 *   且**同时**经用户可见面（状态栏预算行 + 达阈值时的通知）告知——2026-11-17 实证：
 *   提醒只进模型上下文，用户看不见自己被提醒过。
 * - 回合边界与 P6 回合归属判定一致（input 事件即新回合起点），回合开始计数清零；
 *   回合**收尾**的最终计数落盘跨回合存活（补录五十二：见 file 尾 endTurn 与
 *   domain/violation-state.ts——一个回合内清不掉的历史，下一个回合开工要看得见）；
 * - 启用与否按**席位**判（supervisionSeatGate，2026-11-17 家族收口单）：origin 席与
 *   PM 席启用，纯工人席不启用（工人受 toolPolicy 约束，预算管的是指挥席）。
 *
 * 配置（env 优先；无任何配置时按内置默认启用软提醒）：
 * - 项目级 `.pi/origin-budget.json`（场地显式配置，随项目走）；
 * - env `PI_PROJECT_SWITCHER_ORIGIN_BUDGET`（JSON，整体覆盖文件；测试/一次性提额用）；
 * - 显式关闭：配置里 `{"enabled": false}`（env 同理）；
 * - 向后兼容：老场地文件带的 hardThreshold / maxConsecutiveBlocks 字段静默容忍并忽略
 *   （配置格式变更须向后兼容是项目章程硬约束）；老格式的 `longTools`（黑名单语义）
 *   按**并集**转成 `exemptTools`（默认豁免 ∪ 老清单之外的工具）——取并集而不取
 *   「忽略并告警」的理由：忽略会让老场地配置的意图（把某些工具当成不计数的轻动作）
 *   整体失效、回到豁免制默认；并集则精确保留老配置的每一条豁免，且因默认豁免清单
 *   覆盖了老清单的常见取值（read/grep/find/ls），实际效果与老场地预期一致。
 */

export const ORIGIN_BUDGET_ENV_VAR = "PI_PROJECT_SWITCHER_ORIGIN_BUDGET";
export const ORIGIN_BUDGET_CONFIG_FILE = ".pi/origin-budget.json";

export interface OriginBudgetConfig {
	enabled: boolean;
	/** 软阈值：第 N 次计数动作起，在该次工具结果尾部附提醒 */
	softThreshold: number;
	/** 豁免清单：这些工具不计数；**未在清单内的一切工具计数**（豁免制） */
	exemptTools: string[];
}

/** 纯只读工具（pi 内置）——只读不构成"该派没派"。 */
export const DEFAULT_EXEMPT_READONLY = ["read", "grep", "find", "ls"];

/** 本扩展自有工具：它们本身就是派遣/监督动作的载体，不计入预算。 */
export const DEFAULT_EXEMPT_SELF_TOOLS = [
	"tab_board",
	"tab_history",
	"portfolio",
	"tab_ack",
	"tab_spawn",
	"tab_message",
	"tab_steer",
	"tab_abort",
	"tab_close",
	"tab_note",
	"tab_urgent",
	"tab_handoff",
	"tab_reopen",
	"tab_remodel",
	"list_tabs",
	"list_sessions",
	"watchdog_events",
	"switch_here",
	"migrate_sessions",
	"route",
	"go",
];

export const DEFAULT_EXEMPT_TOOLS = [...DEFAULT_EXEMPT_READONLY, ...DEFAULT_EXEMPT_SELF_TOOLS];

/** 老口径（黑名单）默认值：仅作 longTools→exemptTools 转换的兼容锚点。 */
export const LEGACY_LONG_TOOLS = ["bash", "edit", "write"];

export const DEFAULT_ORIGIN_BUDGET: OriginBudgetConfig = {
	enabled: true,
	softThreshold: 3,
	exemptTools: DEFAULT_EXEMPT_TOOLS,
};

/** 兼容期别名（老代码/老测试引用的 longTools 默认值仍可用）。 */
export const DEFAULT_LONG_TOOLS = LEGACY_LONG_TOOLS;

/**
 * 校验并归一化配置；返回问题描述或归一化后的配置。
 * 退役字段（hardThreshold / maxConsecutiveBlocks）静默容忍并忽略，不报错不警告。
 * 老口径 `longTools`（黑名单）：按并集转成 exemptTools（见文件头注）。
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
	if (r.exemptTools !== undefined) {
		if (!Array.isArray(r.exemptTools) || r.exemptTools.some((t) => typeof t !== "string" || !t.trim()))
			return { error: "exemptTools must be an array of tool names" };
		cfg.exemptTools = [...new Set(r.exemptTools as string[])];
	}
	if (r.longTools !== undefined) {
		// 老格式兼容（向后兼容硬约束）：空数组/非法元素按老规则报错（与老语义同判据），
		// 合法清单按并集并入豁免集——不覆盖新清单、不产生"全豁免"。
		if (!Array.isArray(r.longTools) || !r.longTools.length || r.longTools.some((t) => typeof t !== "string" || !t.trim()))
			return { error: "longTools must be a non-empty array of tool names" };
		cfg.exemptTools = [...new Set([...cfg.exemptTools, ...(r.longTools as string[])])];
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
 * 状态栏预算行（origin 席位件，2026-11-17 拍板：软提醒必须用户可见）。
 * 用户可见形态复用既有 `ctx.ui.setStatus` 面（与自退计时 `tab-idle` 同一注入面，
 * 不引入新通道）：`预算 2/3`（未达阈）/ `预算 3/3 ⚠`（达阈）。
 * 计数 0 时返回 null（不占状态栏——回合刚开始不必打扰）。
 */
export function budgetStatusText(count: number, threshold: number): string | null {
	if (!Number.isFinite(count) || count <= 0) return null;
	return count >= threshold ? `预算 ${count}/${threshold} ⚠` : `预算 ${count}/${threshold}`;
}

/**
 * 模型侧软提醒文案（看板呈现修复单 C，2026-11-18 拍板：分级；
 * 纪律提醒词改写 2026-11-22 拍板：去黑话，三要素直白版）。
 *
 * 病灶：PM 席连吃 10 次旧文案「考虑 tab_spawn 派遣」仍前台硬扛（2026-11-18 凌晨实证）
 * ——文案太温和，没说清纪律本身。分级：
 *  - 第 1 次（达到软阈值的那一次）：点动作（后台跑命令）；
 *  - ≥3 次（= 连吃 3 次仍在扛）：三要素点破（改写单拍板）——
 *    ①「你在替工人干活」（角色错位，不再引用 CHARTER-PM 三·9 黑话）；
 *    ②「本回合已连跑 N 条命令」（数字事实，不说「长动作」「预算」）；
 *    ③「立即改后台或派 tab_spawn」（明确动作，含后台语法）。
 * 单行（现有换行断言依赖）。
 */
export function budgetReminderText(count: number, threshold: number): string {
	if (count >= threshold + 2) {
		return `【角色错位提醒】你在替工人干活：本回合已连跑 ${count} 条命令。立即改后台（cmd > /tmp/xxx.log 2>&1 &）或派 tab_spawn；继续前台跑将再次提醒`;
	}
	return `【origin 回合预算】长动作 ×${count}：若无独立交付物，改后台跑（cmd > /tmp/xxx.log 2>&1 &）`;
}

/**
 * 用户可见提醒文案（notify 行）：与模型侧软提醒同源同数，一眼可辨"我被提醒过"。
 */
export function budgetNoticeText(count: number, threshold: number): string {
	if (count >= threshold + 2) {
		return `【角色错位提醒】你在替工人干活：本回合已连跑 ${count} 条命令（软阈值 ${threshold}）。应改后台跑或派 tab_spawn。`;
	}
	return `【origin 回合预算】本回合已 ${count} 次非只读工具调用（软阈值 ${threshold}）：考虑 tab_spawn 派遣，保持 origin 回合秒级返回。`;
}

/**
 * origin 回合预算执行器（origin 进程内状态）。
 * 回合边界由调用方经 onInput() 驱动（input 事件 = 新回合起点，同 P6 回合归属判定）。
 * 纯软模式：只计数与提醒，从不拦截。
 *
 * 回合收尾（补录五十二，2026-11-18）：`endTurn()` 把本回合最终计数交给调用方
 * 落盘（violation-state.ts），使「上一回合的违规」跨回合存活——原实现只在回合
 * 内存活，新回合开工就对模型不可见（回合间失忆，16 连违规的根因之一）。
 */
export class OriginBudget {
	private readonly exemptTools: Set<string>;
	private readonly cfg: OriginBudgetConfig;
	private countedCalls = 0;
	/** 本回合是否由**用户真实输入**发起（interactive source）：层 B 回春判据。 */
	private byUserInput = false;

	constructor(cfg: OriginBudgetConfig) {
		this.cfg = cfg;
		this.exemptTools = new Set(cfg.exemptTools);
	}

	/**
	 * 回合边界：新输入到达，计数清零。
	 * `source === "interactive"` 记为用户真实输入的回合（扩展注入/派遣指令不算）。
	 */
	onInput(source?: string): void {
		this.countedCalls = 0;
		this.byUserInput = source === "interactive";
	}

	/** 本回合已计数次数 */
	get count(): number {
		return this.countedCalls;
	}

	/** 本回合由用户真实输入发起 */
	get isUserInputTurn(): boolean {
		return this.byUserInput;
	}

	/** 回合收尾快照（调用方落盘用）：本回合最终计数 + 当时阈值 + 是否用户输入起回合。 */
	endTurn(): { violations: number; threshold: number; userInput: boolean } {
		return { violations: this.countedCalls, threshold: this.cfg.softThreshold, userInput: this.byUserInput };
	}

	/** 软阈值 */
	get threshold(): number {
		return this.cfg.softThreshold;
	}

	/** 该工具是否计入预算（豁免制：不在豁免清单内即计数） */
	shouldCount(toolName: string): boolean {
		return !this.exemptTools.has(toolName);
	}

	/**
	 * tool_call 计数。返回 false 表示不计数（豁免工具）。
	 * nested（codemode 子调用）不计——父调用已计。
	 */
	onToolCall(toolName: string, opts?: { nested?: boolean }): boolean {
		if (!this.shouldCount(toolName) || opts?.nested) return false;
		this.countedCalls += 1;
		return true;
	}

	/**
	 * tool_result 钩子：返回要追加到该次结果尾部的提醒文本，或 null。
	 * 软阈值提醒（第 softThreshold 次起每次附），一行、不拦截。
	 */
	onToolResult(toolName: string): string | null {
		if (!this.shouldCount(toolName)) return null;
		if (this.countedCalls >= this.cfg.softThreshold) {
			// 分级文案（看板呈现修复单 C）：1 次=点动作，≥阈值+2 次升级到纪律原文
			return "\n\n" + budgetReminderText(this.countedCalls, this.cfg.softThreshold);
		}
		return null;
	}

	/** 状态栏文本（用户可见；0 次 = null 不占位） */
	get statusText(): string | null {
		return budgetStatusText(this.countedCalls, this.cfg.softThreshold);
	}

	/** 快照/调试摘要 */
	get summary(): string {
		return `origin-budget soft=${this.cfg.softThreshold} (this turn: ${this.countedCalls})`;
	}
}
