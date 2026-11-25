/**
 * bash-budget — bash 预算闸门（2026-11-22 用户拍板，方案 A 定稿；2026-11-25 豁免通道重构）。
 *
 * 本单是 origin-budget 软提醒家族的**硬闸门**延伸（discipline-notice 域，
 * 3db3c71 同域）：origin/PM 席每回合 bash 调用预算 3 次，第 4 次起拒绝执行
 * （不跑命令）并返回教育文案；豁免通道 = 常驻极简工具 `bash_budget_exempt`
 * （无副作用，本回合 +2 次额度、每回合 1 次、不叠加；在 session_start 一次
 * 注册，前缀稳定、缓存友好，不做渐进式披露）。尽后硬拒绝。worker tab 不受限
 * （toolPolicy 约束面）。现有纪律卡（事前 discipline-notice）与升级警告对
 * origin 席退役——拒绝文案承载全部教育。回合边界（input 事件）重置计数与豁免状态。
 * 呈现形态（2026-11-24 需求②）：五段全文经 discipline-notice 独立系统卡注入，
 * tool_call 拒绝 reason 只留一行短拒（bashBudgetShortRejectText /
 * timeBudgetShortRejectText）；拦截判定与文案内容零改动，只换呈现载体。
 *
 * 拦截点（2026-11-25 装配假设失效单收口）：原设计双通道（tool_call 拦截面 +
 * registerTool 覆盖注册同名 bash，bashGateViaRegisterTool 握手标记防双计）——
 * pi 文档未承诺 registerTool 可覆盖内置工具，同名解析优先级是未定义实现细节，
 * 覆盖失效时两道互让、全部空转（实测一回合 81 次违规零拦截）。方案 1（用户
 * 2026-11-25 拍板）：删除覆盖注册与标记，tool_call 拦截面改**无条件**（bash
 * 一律过状态机，单一门槛无反让面）；豁免通道改为常驻工具 bash_budget_exempt。
 * 两面共用本域纯函数状态机，单测锁行为。
 *
 * 注：bash 本来就在 origin-budget 豁免制计数集内（不计软提醒），本闸门
 * 独立计数，不与 OriginBudget 交互（软提醒对 origin 席已随本单退役）。
 */

/** 本回合预算状态（进程内；回合边界由调用方经 reset() 驱动）。 */
export interface BashBudgetState {
	/** 本回合已放行次数（拒绝的不计放行）。 */
	allowed: number;
	/** 本回合是否已用过豁免。 */
	exemptUsed: boolean;
	/** 本回合豁免次数（恒 0 或 1；看板「豁免 N」标记的数据源）。 */
	exemptCount: number;
	/** 本回合拒绝次数（看板「拒 N」标记的数据源）。 */
	rejects: number;
}

export interface BashBudgetConfig {
	/** 基础预算：每回合放行次数。 */
	budget: number;
	/** 豁免追加额度：bash_budget_exempt 一次追加。 */
	exemptGrant: number;
}

export const DEFAULT_BASH_BUDGET: BashBudgetConfig = { budget: 3, exemptGrant: 2 };

/** 一行短拒（次数维，呈现形态 2026-11-24 需求②）：tool_call 拒绝 reason 用；五段全文走 discipline-notice 卡。 */
export function bashBudgetShortRejectText(): string {
	return `此命令未执行：本回合前台命令次数已用完。详见系统纪律卡。`;
}

/** 一行短拒（时间维，同需求②两段式）。 */
export function timeBudgetShortRejectText(): string {
	return `此命令未执行：本回合前台命令时间预算已用完。详见系统纪律卡。`;
}

/** bash_budget_exempt 工具名（豁免通道唯一入口；拒绝文案指向它）。 */
export const BASH_BUDGET_EXEMPT_TOOL = "bash_budget_exempt";

/** 拒绝文案（按状态五段分发，2026-11-24 用户逐字定稿；数字由 cfg 插值）。 */
export function bashBudgetRejectText(
	cfg: BashBudgetConfig,
	st: { exemptUsed: boolean; rejects: number },
): string {
	const { budget, exemptGrant } = cfg;
	if (st.exemptUsed) {
		// ④ 豁免用尽后连续第 3 次撞闸：极短版
		if (st.rejects >= 3) {
			return (
				`这条命令又被拒绝了——本回合 bash 已经不可能执行（限额与豁免全部用完），这一点不会改变。\n` +
				`请立即结束本回合：把未完成的工作写进回复末尾，或写任务书派单。继续尝试只会继续收到这条拒绝。`
			);
		}
		// ③ 豁免已用尽
		return (
			`这条 bash 命令**没有被执行**，并且**本回合内不可能再执行任何 bash 命令**：` +
			`限额 ${budget} 条加豁免追加的 ${exemptGrant} 条已全部用完。重发这条命令、改写后重发、或换任何变体，都会被同样拒绝。\n` +
			`现在该做的：结束本回合。把没做完的事写进本回合回复的最后一条（下回合开头先补做），或写任务书派给后台 tab 执行。`
		);
	}
	// ② 再拒（豁免未用）：短版
	if (st.rejects > 1) {
		return (
			`这条 bash 命令**没有被执行**，原因和第 1 次相同：本回合 bash 限 ${budget} 条已用完，而你还没有调用豁免工具 \`${BASH_BUDGET_EXEMPT_TOOL}\`。\n` +
			`出路只有两条：调用 \`${BASH_BUDGET_EXEMPT_TOOL}\`（追加 ${exemptGrant} 条额度，本回合仅一次）；` +
			`或结束本回合，把剩余工作转后台、派单、留待下回合。除此之外没有其他路径。`
		);
	}
	// ① 首拒（豁免未用）：全文
	return (
		`这条 bash 命令**没有被执行**。\n` +
		`规则：本回合前台 bash 命令限 ${budget} 条，你已经用完 ${budget} 条。` +
		`这个限制针对协调席位：前台保留少量命令是给你做验收核对的，成串执行命令说明你在替后台 worker 干活——` +
		`实施工作应写任务书派给 tab，长命令应转后台（\`cmd &\` 立即返回）。\n` +
		`现在该做的（默认）：结束本回合。剩余工作改用读文件/编辑工具完成、转后台执行、写进本回合回复末尾留待下回合，或写任务书派单。\n` +
		`例外：如果这条命令非跑不可，先调用 \`${BASH_BUDGET_EXEMPT_TOOL}\`（追加 ${exemptGrant} 条额度，本回合只能这样豁免一次），再重发这条命令。` +
		`不调用豁免工具的重发仍会被拒绝。`
	);
}

/** bash_budget_exempt 豁免授予回执（去黑话，可操作信息）。 */
export function bashBudgetExemptGrantedText(cfg: BashBudgetConfig): string {
	return `已授予豁免：本回合剩余执行 ${cfg.exemptGrant} 次。每回合限一次。`;
}

/** bash_budget_exempt 重复申请短拒回执（去黑话）。 */
export function bashBudgetExemptRepeatText(): string {
	return `本回合豁免机会已用完（每回合 1 次），额度不叠加。`;
}

/** 闸门判定（纯函数）：入参带 state 副本语义由调用方持有，此函数只判形状。 */
export type BashBudgetVerdict =
	| { action: "allow" }
	| { action: "grant"; reason: string }
	| { action: "reject"; reason: string };

/**
 * 状态机一步（原地变更 state；纯逻辑无 IO）。
 * - exempt=false：普通 bash 调用。allowed < 额度上限 → 放行；否则拒绝+教育
 *   文案（提示调用 bash_budget_exempt）。
 * - exempt=true：bash_budget_exempt 工具申请。未用过豁免 → 追加额度并回执
 *   授予文案；已用 → 短拒回执（机会一次性、不叠加）。
 */
export function bashBudgetStep(state: BashBudgetState, exempt: true, cfg?: BashBudgetConfig): { action: "grant"; reason: string } | { action: "reject"; reason: string };
export function bashBudgetStep(state: BashBudgetState, exempt?: boolean | undefined, cfg?: BashBudgetConfig): BashBudgetVerdict;
export function bashBudgetStep(
	state: BashBudgetState,
	exempt: boolean | undefined,
	cfg: BashBudgetConfig = DEFAULT_BASH_BUDGET,
): BashBudgetVerdict {
	if (exempt === true) {
		if (state.exemptUsed) {
			state.rejects += 1;
			return { action: "reject", reason: bashBudgetExemptRepeatText() };
		}
		state.exemptUsed = true;
		state.exemptCount += 1;
		return { action: "grant", reason: bashBudgetExemptGrantedText(cfg) };
	}
	const cap = cfg.budget + (state.exemptUsed ? cfg.exemptGrant : 0);
	if (state.allowed < cap) {
		state.allowed += 1;
		return { action: "allow" };
	}
	state.rejects += 1;
	return { action: "reject", reason: bashBudgetRejectText(cfg, state) };
}

/** 回合边界重置（input 事件 = 新回合起点）。 */
export function bashBudgetReset(): BashBudgetState {
	return { allowed: 0, exemptUsed: false, exemptCount: 0, rejects: 0 };
}

/** 事件留痕字段（emitEvent 的 discipline-budget 事件载荷）。 */
export interface BashBudgetEventFields {
	/** reject | exempt */
	verdict: "reject" | "exempt";
	/** 事件时刻已放行次数（含本次豁免放行）。 */
	allowed: number;
	/** 豁免是否已用（事件时刻）。 */
	exemptUsed: boolean;
	/** 被拒/豁免的命令首行（截断；拒绝时才填命令摘要）。 */
	command?: string;
}

/* ------------------------------------------------------------------ */
/* 时间维（2026-11-23 拍板补装）：前台 wall-time 预算                  */
/* ------------------------------------------------------------------ */

/**
 * 时间维配置：回合前台执行时间预算。只计命令前台 wall time 累计（命令真跑
 * 时间）；`&` 后台命令立即返回、不计入；模型思考不计入。env 可调：
 * PI_PPS_TURN_TIME_BUDGET_MS（硬顶，默认 60000）/ PI_PPS_TURN_TIME_WARN_MS
 * （警戒线，默认 30000）。
 */
export interface TimeBudgetConfig {
	/** 硬顶毫秒：超过即拒绝新调用。 */
	budgetMs: number;
	/** 警戒线毫秒：跨过即一次性提示（不拦）。 */
	warnMs: number;
}

export const DEFAULT_TIME_BUDGET: TimeBudgetConfig = { budgetMs: 60_000, warnMs: 30_000 };

/** 从 env 解析时间预算配置（坏值/非正回退默认；warn > budget 时钳到 budget）。 */
export function resolveTimeBudgetConfig(env: Record<string, string | undefined> = process.env): TimeBudgetConfig {
	const num = (v: string | undefined, dflt: number): number => {
		const n = Number(v);
		return Number.isFinite(n) && n > 0 ? n : dflt;
	};
	const budgetMs = num(env["PI_PPS_TURN_TIME_BUDGET_MS"], DEFAULT_TIME_BUDGET.budgetMs);
	const warnMs = Math.min(num(env["PI_PPS_TURN_TIME_WARN_MS"], DEFAULT_TIME_BUDGET.warnMs), budgetMs);
	return { budgetMs, warnMs };
}

export interface TimeBudgetState {
	/** 本回合前台 wall time 累计（毫秒；仅已结束的前台执行）。 */
	frontMs: number;
	/** 警戒提示是否已发过（每回合一次，不重复唠叨）。 */
	warned: boolean;
	/** 本回合时间维拒绝次数。 */
	rejects: number;
}

export const timeBudgetReset = (): TimeBudgetState => ({ frontMs: 0, warned: false, rejects: 0 });

/** 30s 警戒文案（下次工具调用入口附提示，不拦）。 */
export function timeBudgetWarnText(cfg: TimeBudgetConfig, frontMs: number): string {
	return `⏱ 时间预算提醒：本回合前台执行已累计 ${Math.round(frontMs / 1000)}s（警戒线 ${Math.round(cfg.warnMs / 1000)}s）。剩余命令建议转后台（& 立即返回，不计入预算）或派单执行。`;
}

/** 60s 硬顶拒绝文案（2026-11-24 用户逐字定稿第⑤段，秒数插值）。 */
export function timeBudgetRejectText(cfg: TimeBudgetConfig, frontMs: number): string {
	const elapsed = Math.round(frontMs / 1000);
	const limitSec = Math.round(cfg.budgetMs / 1000);
	return (
		`这条 bash 命令**没有被执行**。\n` +
		`规则：本回合前台命令累计运行已达 ${elapsed} 秒，超过 ${limitSec} 秒上限——前台每多运行一秒，等你回复的用户就多等一秒。\n` +
		`现在该做的：预计耗时的命令改为后台执行（命令末尾加 \`&\`，立即返回，结果下一回合读取），或写任务书派给后台 tab；然后结束本回合回复用户。`
	);
}

export type TimeBudgetVerdict =
	| { action: "allow" }
	| { action: "allow-warn"; note: string }
	| { action: "reject"; reason: string };

/**
 * 时间维闸门一步（调用入口判；入参 frontMs = 到本次调用为止的累计毫秒，
 * 正在跑的命令绝不被掐）。无豁免参数——`&` 转后台是逃生门；极端情况走用户
 * 显式放宽（env 调整留痕）。次数豁免只买次数额度，不解时间锁。
 */
export function timeBudgetStep(
	state: TimeBudgetState,
	frontMs: number,
	cfg: TimeBudgetConfig = DEFAULT_TIME_BUDGET,
): TimeBudgetVerdict {
	if (frontMs >= cfg.budgetMs) {
		state.rejects += 1;
		return { action: "reject", reason: timeBudgetRejectText(cfg, frontMs) };
	}
	if (!state.warned && frontMs >= cfg.warnMs) {
		state.warned = true;
		return { action: "allow-warn", note: timeBudgetWarnText(cfg, frontMs) };
	}
	return { action: "allow" };
}

/** 命令结束后的记账（前台执行才计；后台命令调用方不记账）。 */
export function timeBudgetRecord(state: TimeBudgetState, elapsedMs: number): void {
	if (elapsedMs > 0) state.frontMs += elapsedMs;
}

/**
 * 后台命令判定：命令含 shell 后台符（` &` / `& ` 结尾尾段）视为转后台——
 * 立返、不计入预算。机械判定：末个未引号段以 `&` 收尾。这里做保守
 * （近似）判定：剥掉引号段后检查裸 `&` 是否为命令分隔/收尾符。
 */
export function isBackgroundedCommand(command: string): boolean {
	// 去引号段（'…' 与 "…"），防字符串里的 & 误判
	const stripped = command.replace(/'[^']*'|"[^"]*"/g, (m) => " ".repeat(m.length));
	// 裸 & 存在且命令以它收尾（允许尾随空白/重定向?/子 shell 复杂形态保守不算）
	return /(^|[\s;(|])&[\s]*(?:$|[;)])/.test(stripped.trimEnd()) || stripped.trimEnd().endsWith("&");
}
