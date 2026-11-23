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
	/** 软阈值：第 N 次计数动作起，在该次工具结果尾部附提醒（写操作档）。 */
	softThreshold: number;
	/** 只读串软阈值（分档拍板 2026-11-23）：只读类命令放宽到此值；0/缺省 = 不分档（回退用 softThreshold）。 */
	readSoftThreshold?: number;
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
	// 分档拍板（2026-11-23）完整落地：只读串软阈缺省 6（寫操作维持 3）。
	readSoftThreshold: 6,
	exemptTools: DEFAULT_EXEMPT_TOOLS,
};

/** 兼容期别名（老代码/老测试引用的 longTools 默认值仍可用）。 */
export const DEFAULT_LONG_TOOLS = LEGACY_LONG_TOOLS;

/* ------------------------------------------------------------------ */
/* 计数分档（2026-11-23 拍板）：只读串软阈放宽到 6，写操作维持 3          */
/* ------------------------------------------------------------------ */

/**
 * bash 命令串的分档判定（纯函数，零 LLM）。按命令串首个词元判档：
 * - "read"：只读命令串（cat/ls/grep/head/tail/find/git log/status/diff/show 等）
 * - "write"：其余（mv/rm/commit/push/编辑写盘类，含未知命令——保守按写档）
 * 非命令串（非 bash 工具）一律 "write"（保守不放宽）。
 * 判据：**串内全部**命元都属只读清单才算只读（cat x && rm y 是写）。
 */
export const READONLY_BASH_TOKENS = new Set([
	"cat", "ls", "grep", "rg", "head", "tail", "find", "wc", "which", "stat", "du", "df",
	"pwd", "echo", "ps", "env", "whoami", "hostname", "uname", "date", "less", "more",
	"cut", "sort", "uniq", "tr", "jq", "yq", "diff", "cmp", "md5sum", "sha256sum",
	"file", "tree", "nl", "basename", "dirname", "realpath", "readlink", "type", "command",
	"git", // git 的子命令再分：log/status/diff/show/branch 只读；其余按写
]);

/** git 只读子命令（其余 git 子命令按写档）。 */
const GIT_READONLY_SUBS = new Set(["log", "status", "diff", "show", "branch", "blame", "ls-files", "ls-remote", "describe", "rev-parse", "shortlog"]);

/** pi 只读工具（工具面非 bash 串，工具名直接判）。 */
export const READONLY_TOOL_NAMES = new Set(["read", "grep", "find", "ls"]);

/** 分档结果。 */
export type BudgetTier = "read" | "write";

export function classifyCommand(command: unknown): BudgetTier {
	if (typeof command !== "string" || !command.trim()) return "write";
	// && ; || | 分段，每段取首个词元判档；任一段写档 → 整串写档
	const segs = command.split(/&&|\|\||;|\|/);
	for (const seg of segs) {
		const tokens = seg.trim().split(/\s+/).filter(Boolean);
		if (!tokens.length) continue;
		let i = 0;
		// 前导赋值/env 跳过
		while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
		if (i >= tokens.length) continue;
		const cmd0 = tokens[i];
		if (!READONLY_BASH_TOKENS.has(cmd0)) return "write";
		// 重定向写意（> >> 落盘）：保守按写档（echo hi > f 是写）
		if (/>>|(^|[\s\d])>(?!\S*&)[^|>&]/.test(seg)) return "write";
		if (cmd0 === "git") {
			const sub = tokens[i + 1];
			if (!sub || !GIT_READONLY_SUBS.has(sub)) return "write";
			// git config/tag/remote/worktree 保守按写（带参多为写；无参读不值得放行）
			if (sub === "config" || sub === "tag" || sub === "remote" || sub === "worktree") return "write";
		}
	}
	return "read";
}

/** 工具调用分档：bash 看命令串，其它工具按工具名（read/grep/find/ls 只读）。 */
export function classifyToolCall(toolName: string, input?: unknown): BudgetTier {
	if (toolName === "bash") return classifyCommand((input as { command?: unknown } | undefined)?.command);
	return READONLY_TOOL_NAMES.has(toolName) ? "read" : "write";
}

/** 阈值取档：read 档用 readSoftThreshold（缺省回退 softThreshold），write 档用 softThreshold。 */
export function tierThreshold(cfg: OriginBudgetConfig, tier: BudgetTier): number {
	if (tier === "read") return cfg.readSoftThreshold && cfg.readSoftThreshold > 0 ? cfg.readSoftThreshold : cfg.softThreshold;
	return cfg.softThreshold;
}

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
	if (r.readSoftThreshold !== undefined) {
		const v = posInt(r.readSoftThreshold);
		if (v === null) return { error: "readSoftThreshold must be a positive integer" };
		cfg.readSoftThreshold = v;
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
 * 状态栏纪律行（origin 席位件，2026-11-17 拍板：软提醒必须用户可见；
 * 纪律提醒通道改造 2026-11-22：状态栏「预算 N/3」改「纪律 N/3」）。
 * 用户可见形态复用既有 `ctx.ui.setStatus` 面（与自退计时 `tab-idle` 同一注入面，
 * 不引入新通道）：`纪律 2/3`（未达阈）/ `纪律 3/3 ⚠`（达阈）。
 * 计数 0 时返回 null（不占状态栏——回合刚开始不必打扰）。
 */
export function budgetStatusText(count: number, threshold: number): string | null {
	if (!Number.isFinite(count) || count <= 0) return null;
	return count >= threshold ? `纪律 ${count}/${threshold} ⚠` : `纪律 ${count}/${threshold}`;
}

/**
 * 模型侧纪律警告卡文案（纪律提醒通道改造 2026-11-22 拍板：独立系统卡，
 * 不再追加到工具结果尾部；文案去黑话，用户拍板定稿）。
 *
 * 病灶：PM 席连吃 10 次旧文案仍前台硬扛（2026-11-18 凌晨实证）——文案太温和、
 * 且藏在工具结果尾部不够醒目。分级：
 *  - 达阈起每次（系统纪律警告）：角色错位点破 + 明确动作（后台语法/派 tab）；
 *  - ≥阈值+2 次（系统纪律警告·再次）：语气加重——协调者回合应秒级返回。
 * 多行系统卡（独立呈现，非一行尾巴）。
 */
export function budgetReminderText(count: number, threshold: number): string {
	if (count >= threshold + 2) {
		return `━━━ 系统纪律警告·再次 ━━━\n你本回合已连续执行 ${count} 次操作且仍未派遣。协调者的回合应该秒级返回，工人活在后台 tab 干。现在就派 tab_spawn 或把命令转后台，不要再继续前台执行。━━━━━━━━━━━━━━━━━`;
	}
	return `━━━ 系统纪律警告 ━━━\n本回合你已连续执行 ${count} 次操作（bash/编辑/搜索等）且未派遣任何后台任务。你在替工人干活。立即：cmd > /tmp/xxx.log 2>&1 & 或 tab_spawn 派后台 tab。━━━━━━━━━━━━━━━━━`;
}

/**
 * 用户可见提醒文案（notify 行）：与模型侧纪律警告卡同源同数，一眼可辨"我被提醒过"。
 * 纪律提醒通道改造 2026-11-22：去黑话定稿两级文案。
 */
export function budgetNoticeText(count: number, threshold: number): string {
	if (count >= threshold + 2) {
		return `【纪律提醒】你在替工人干活：本回合已连续执行 ${count} 次操作未派遣。应改后台或派 tab_spawn`;
	}
	return `【纪律提醒】本回合已连续执行 ${count} 次操作未派遣。应改后台跑或派 tab_spawn`;
}

/**
 * 回合开头回顾卡文案（纪律提醒通道改造 2026-11-22 拍板②：决策位前移）。
 * 上一回合最终计数达软阈值时，新回合开头注入——把「哪些活派后台」的决策
 * 放在回合开始，而不是第 N 次操作之后才敲打。数据源 = violation-state.ts
 * 已落盘的 lastTurnViolations（不新建第二套落盘）。
 */
/** @deprecated 2026-11-23「纪律回顾卡退役」拍板：注入已撤，文案保留为死代码层（将来可复活）。 */
export function disciplineRecallText(lastTurnViolations: number): string {
	return `━━━ 上回合纪律回顾 ━━━\n上个回合你连续执行了 ${lastTurnViolations} 次操作没有派遣。本回合开始时请先决定：哪些活派给后台 tab（tab_spawn），只留协调与验收在前台。━━━━━━━━━━━━━━━━━`;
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
	/** 分档计数（2026-11-23 拍板）：只读串与写操作串分开计。countedCalls = 两者之和。 */
	private readCalls = 0;
	private writeCalls = 0;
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
		this.readCalls = 0;
		this.writeCalls = 0;
		this.byUserInput = source === "interactive";
	}

	/** 本回合已计数次数 */
	get count(): number {
		return this.countedCalls;
	}

	/** 本回合只读串违规次数（分档拍板） */
	get readCount(): number {
		return this.readCalls;
	}

	/** 本回合写操作违规次数（分档拍板） */
	get writeCount(): number {
		return this.writeCalls;
	}

	/** 本回合由用户真实输入发起 */
	get isUserInputTurn(): boolean {
		return this.byUserInput;
	}

	/** 回合收尾快照（调用方落盘用）：本回合最终计数（分档）+ 当时阈值 + 是否用户输入起回合。 */
	endTurn(): { violations: number; threshold: number; userInput: boolean; readViolations?: number; writeViolations?: number } {
		return {
			violations: this.countedCalls,
			threshold: this.cfg.softThreshold,
			userInput: this.byUserInput,
			...(this.cfg.readSoftThreshold ? { readViolations: this.readCalls, writeViolations: this.writeCalls } : {}),
		};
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
	 * tool_call 计数。返回 false 表示不计数（豁免工具）；返回计数档位表示计入。
	 * nested（codemode 子调用）不计——父调用已计。
	 */
	onToolCall(toolName: string, opts?: { nested?: boolean; input?: unknown }): boolean {
		if (!this.shouldCount(toolName) || opts?.nested) return false;
		this.countedCalls += 1;
		if (classifyToolCall(toolName, opts?.input) === "read") this.readCalls += 1;
		else this.writeCalls += 1;
		return true;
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
