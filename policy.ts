/**
 * policy — P6 派遣硬约束 toolPolicy。
 *
 * 设计（DESIGN-final §3.3.4/§3.3.6，▲已决 2026-11-05）：
 * - 组合语义（最严者赢，可一眼推出）：denyRules 一票否决（无条件）→
 *   allow 存在则只看白名单（readonly 被更具体的 allow 覆盖）→
 *   只有 readonly 则放行只读白名单集 → 都缺省不受限；
 * - readonly 白名单（保守集 + 显式扩展）：read/grep/find/ls + 本扩展只读
 *   （list_sessions/list_tabs/tab_status/tab_history）+ return_project 硬豁免；
 *   **不含 bash**——要 bash 就显式 allow（可用 denyRules 禁危险词）；
 * - denyRules：子串匹配、仅 bash/powershell 的 command 字段、大小写敏感，
 *   派遣时即校验（tool 限 bash/powershell、pattern 非空）；
 * - return_project 永不被拦（否则 blocked 无法回报，机制自杀）；
 * - 回合归属制：interactive 触发的回合不受限，extension/rpc（派遣注入）触发
 *   的回合受限，逐回合判定；
 * - 同回合 block ≥3 次后 terminate:true（提示模型收束换路，阈值实践期校准）；
 * - 透明度：describePolicy 生成自然语言边界，写进 kickoff 任务书。
 */

export interface DenyRule {
	tool: string;
	pattern: string;
}

export interface ToolPolicy {
	readonly?: boolean;
	allow?: string[];
	denyRules?: DenyRule[];
}

export type PolicyDecision = { block: false } | { block: true; reason: string; terminate?: boolean };

/** readonly 白名单：研究型派遣的最低可用集（不含 bash，▲已决②） */
export const READONLY_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"list_sessions",
	"list_tabs",
	"tab_status",
	"tab_history",
]);

/** 硬豁免：回报/提问通道永不被拦（blocked 也得能报 blocked、缺事实也得能问人） */
const ALWAYS_ALLOWED = new Set(["return_project", "ask_user"]);

/** denyRules 的匹配域：命令即副作用的工具 */
const COMMAND_TOOLS = new Set(["bash", "powershell"]);

export function validatePolicy(policy: ToolPolicy): string | null {
	if (policy.allow != null) {
		if (!Array.isArray(policy.allow) || policy.allow.some((t) => typeof t !== "string" || !t.trim()))
			return "allow must be an array of non-empty tool names";
	}
	if (policy.denyRules != null) {
		if (!Array.isArray(policy.denyRules)) return "denyRules must be an array";
		for (const r of policy.denyRules) {
			if (!COMMAND_TOOLS.has(r.tool))
				return `denyRules tool must be "bash" or "powershell" (got "${r.tool}") — other tools have no command field to match`;
			if (typeof r.pattern !== "string" || !r.pattern) return `denyRules pattern must be a non-empty string`;
		}
	}
	return null;
}

function commandOf(input: unknown): string {
	if (typeof input !== "object" || input === null) return "";
	const cmd = (input as { command?: unknown }).command;
	return typeof cmd === "string" ? cmd : "";
}

/** 纯函数：单次工具调用判定（不含回合归属——调用方先判定回合是否受限） */
export function decide(policy: ToolPolicy | null, toolName: string, input: unknown): PolicyDecision {
	if (!policy) return { block: false };
	if (ALWAYS_ALLOWED.has(toolName)) return { block: false };

	// ① denyRules 一票否决（仅命令工具的 command 字段子串匹配）
	for (const rule of policy.denyRules ?? []) {
		if (rule.tool === toolName && commandOf(input).includes(rule.pattern)) {
			return { block: true, reason: `dispatched policy denies this command (matches "${rule.pattern}")` };
		}
	}

	// ② allow 白名单存在则只看白名单（readonly 被更具体的 allow 覆盖）
	if (policy.allow != null) {
		if (!policy.allow.includes(toolName)) {
			return { block: true, reason: `dispatched policy allows only: ${policy.allow.join(", ")}` };
		}
		return { block: false };
	}

	// ③ readonly：只读白名单集
	if (policy.readonly) {
		if (!READONLY_TOOLS.has(toolName)) {
			return {
				block: true,
				reason: "dispatched read-only (origin instruction): only read/grep/find/ls and reporting tools are allowed",
			};
		}
	}

	return { block: false };
}

/** 回合归属制 + 撞墙计数的执行器（tab 进程内状态） */
export class PolicyEnforcer {
	private readonly policy: ToolPolicy;
	private turnSource: "interactive" | "rpc" | "extension" | null = null;
	private blockCount = 0;

	constructor(policy: ToolPolicy) {
		this.policy = policy;
	}

	/** 回合边界：新触发来源到达（input 事件），撞墙计数清零 */
	onTurnSource(source: "interactive" | "rpc" | "extension" | null): void {
		this.turnSource = source;
		this.blockCount = 0;
	}

	onToolCall(toolName: string, input: unknown): PolicyDecision | null {
		// 回合归属制：interactive 触发的回合不受限；extension/rpc（派遣注入）受限
		if (this.turnSource === "interactive" || this.turnSource === null) return null;
		const d = decide(this.policy, toolName, input);
		if (d.block) {
			this.blockCount += 1;
			// 同回合 block ≥3 后提示收束（1 不知、2 确认、3 还撞即执念）
			if (this.blockCount >= 3) return { ...d, terminate: true };
		}
		return d;
	}

	get summary(): string {
		return describePolicy(this.policy);
	}
}

/** 自然语言边界说明（kickoff 透明度，▲已决⑤） */
export function describePolicy(policy: ToolPolicy | null | undefined): string {
	if (!policy) return "";
	const parts: string[] = [];
	if (policy.denyRules?.length) {
		parts.push(`commands containing these substrings are denied: ${policy.denyRules.map((r) => `"${r.pattern}"`).join(", ")}`);
	}
	if (policy.allow != null) {
		parts.push(`only these tools may be used: ${policy.allow.join(", ")}`);
	} else if (policy.readonly) {
		parts.push("read-only (read/grep/find/ls and reporting tools; no bash, no edits)");
	}
	if (!parts.length) return "";
	return parts.join("; ");
}

/** 边界段（追加进 kickoff 任务书） */
export function policyClause(policy: ToolPolicy | null | undefined): string {
	const desc = describePolicy(policy);
	if (!desc) return "";
	return `\n---- Tool boundary (machine-enforced): ${desc}. Out-of-boundary calls will be blocked with a reason; if the task cannot proceed within this boundary, report back via return_project with outcome "blocked" instead of retrying.`;
}
