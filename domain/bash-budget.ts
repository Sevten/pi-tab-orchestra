/**
 * bash-budget — bash 预算闸门（2026-11-22 用户拍板，方案 A 定稿）。
 *
 * 本单是 origin-budget 软提醒家族的**硬闸门**延伸（discipline-notice 域，
 * 3db3c71 同域）：origin/PM 席每回合 bash 调用预算 3 次，第 4 次起拒绝执行
 * （不跑命令）并返回一次性完整教育文案；带 more:true 豁免 +2 次额度
 * （3+2=5 上限，每回合 1 次豁免机会），豁免计入纪律台账（事件留痕）；
 * 尽后带不带参数都硬拒绝。worker tab 不受限（toolPolicy 约束面）。
 * 现有纪律卡（事前 discipline-notice）与升级警告对 origin 席退役——
 * 拒绝文案承载全部教育。回合边界（input 事件）重置计数与豁免状态。
 *
 * 拦截点（2026-11-22 查证定论）：pi 扩展 API 无运行时替换已注册工具的公开面
 * （registerTool 是注册期一次性行为，ExtensionRunner.getToolDefinition 只读；
 * tool_call 事件 `{block, reason}` 是官方拦截通道，agent-session beforeToolCall
 * hook 先于执行）。因此形态 = ①tool_call 拦截（block 判定）+ ②registerTool
 * 覆盖注册 bash（同 schema + more 参数，execute 内计数；后者让 more 参数
 * 进 schema，模型可自省调用）。两道共用本域纯函数状态机，单测锁行为。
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
	/** 豁免追加额度：more:true 一次追加。 */
	exemptGrant: number;
}

export const DEFAULT_BASH_BUDGET: BashBudgetConfig = { budget: 3, exemptGrant: 2 };

/**
 * 拒绝文案（一次性完整教育，定稿文案）：拒绝即教育——预算尽时告诉模型
 * 全部出路，不留半截信息逼它瞎试。
 */
export function bashBudgetRejectText(cfg: BashBudgetConfig, exemptUsed: boolean): string {
	return (
		`预算尽（${cfg.budget}/${cfg.budget}）。确需继续：重发本命令并带 more:true 豁免` +
		`（=追加 ${cfg.exemptGrant} 次额度，本回合仅 ${exemptUsed ? "已用尽，不可再用" : "1 次"}豁免机会，计入纪律台账）；` +
		`或收束本回合，剩余问题写任务书派单。`
	);
}

/** 豁免放行后的提醒尾注（随放行告知剩余额度，不拦截）。 */
export function bashBudgetExemptNote(cfg: BashBudgetConfig, allowedAfter: number): string {
	return `（豁免生效：本回合 bash 额度 ${cfg.budget}+${cfg.exemptGrant}=${cfg.budget + cfg.exemptGrant}，已用 ${allowedAfter}）`;
}

/** 闸门判定（纯函数）：入参带 state 副本语义由调用方持有，此函数只判形状。 */
export type BashBudgetVerdict =
	| { action: "allow" }
	| { action: "allow-exempt"; note: string }
	| { action: "reject"; reason: string };

/**
 * 状态机一步（原地变更 state；纯逻辑无 IO）。
 * - more !== true：普通调用。allowed < budget → 放行；否则若未用过豁免 →
 *   拒绝+教育文案（提示可带 more:true）；已用 → 硬拒绝。
 * - more === true：豁免调用。未用过豁免 → 追加额度并放行；已用 → 硬拒绝
 *   （带不带参数都一样，豁免机会一次性）。
 */
export function bashBudgetStep(
	state: BashBudgetState,
	more: boolean | undefined,
	cfg: BashBudgetConfig = DEFAULT_BASH_BUDGET,
): BashBudgetVerdict {
	const cap = cfg.budget + (state.exemptUsed ? cfg.exemptGrant : 0);
	if (more === true) {
		if (state.exemptUsed) {
			state.rejects += 1;
			return { action: "reject", reason: bashBudgetRejectText(cfg, true) };
		}
		state.exemptUsed = true;
		state.exemptCount += 1;
		state.allowed += 1;
		return { action: "allow-exempt", note: bashBudgetExemptNote(cfg, state.allowed) };
	}
	if (state.allowed < cap) {
		state.allowed += 1;
		return { action: "allow" };
	}
	state.rejects += 1;
	if (!state.exemptUsed) {
		return { action: "reject", reason: bashBudgetRejectText(cfg, false) };
	}
	return { action: "reject", reason: bashBudgetRejectText(cfg, true) };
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

/** 60s 硬顶拒绝文案。 */
export function timeBudgetRejectText(cfg: TimeBudgetConfig, frontMs: number): string {
	return `回合前台时间预算尽（已累计 ${Math.round(frontMs / 1000)}s ≥ ${Math.round(cfg.budgetMs / 1000)}s）。剩余命令转后台（& 立即返回）或派单，然后回复用户。`;
}

export type TimeBudgetVerdict =
	| { action: "allow" }
	| { action: "allow-warn"; note: string }
	| { action: "reject"; reason: string };

/**
 * 时间维闸门一步（调用入口判；入参 frontMs = 到本次调用为止的累计毫秒，
 * 正在跑的命令绝不被掐）。无豁免参数——`&` 转后台是逃生门；极端情况走用户
 * 显式放宽（env 调整留痕）。more:true 只买次数额度，不解时间锁。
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
