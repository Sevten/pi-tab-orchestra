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
