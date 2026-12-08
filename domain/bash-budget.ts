/**
 * bash-budget — bash 预算闸门（2026-11-22 用户拍板，方案 A 定稿；2026-11-25 豁免通道重构）。
 *
 * 本单是 origin-budget 软提醒家族的**硬闸门**延伸（discipline-notice 域，
 * 3db3c71 同域）：origin/PM每回合 bash 调用预算 3 次，第 4 次起拒绝执行
 * （不跑命令）并返回教育文案；豁免通道 = 常驻极简工具 `bash_budget_exempt`
 * （无副作用，本回合 +2 次额度、每回合 1 次、不叠加；在 session_start 一次
 * 注册，前缀稳定、缓存友好，不做渐进式披露）。尽后硬拒绝。worker tab 不受限
 * （toolPolicy 约束面）。现有纪律卡（事前 discipline-notice）与升级警告对
 * origin退役——拒绝文案承载全部教育。回合边界（input 事件）重置计数与豁免状态。
 * 呈现形态（2026-11-26 文案终稿单，职责分离终态）：工具结果（红，每次必现）=
 * 纯失败事实一句（零出路零教育零工具名）；discipline-notice 卡 = 出路与教育
 * 全部，**状态变化才发**（同状态重试不重发防刷屏），同状态连续拒第 3 次发
 * 催停卡（每状态每回合限一次）。豁免授予走 execute 正常返回（isError:false
 * 绿色），拦截面豁免分支退役。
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
 * 独立计数，不与 OriginBudget 交互（软提醒对 origin已随本单退役）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "./dispositions.ts";
import { emitEvent } from "../core/events.ts";

/** 本回合预算状态（进程内；回合边界由调用方经 reset() 驱动）。 */
export interface BashBudgetState extends CardGateState {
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

/* ---- 运行时覆盖层（/budget 命令，2026-12-01 拍板：闸门降级为可选项）---- */

/** bash 预算闸运行时覆盖（/budget 命令写入；持久化单 2026-12-08：落盘 `<state-root>/budget.json`，甲方案仿 unattended——重启/切窗以盘为真值）。双维独立：count = 次数维，timeMs = 时间维；
 * 维值 "off" = 该维关闭（无闸）；数值 = 改额。override 为 null 或对应维
 * undefined 时走原链（DEFAULT/env 配置）。语义纪律：reset() 不清 override
 *（开关跨回合持续，reset 只重置计数）；off 维度上 bash_budget_exempt 直接
 * 放行（该维无闸则豁免无意义，不计豁免次数）；override 是读取层分支，
 * 拦截状态机函数主体不大改（红线）。
 */
export interface BashBudgetOverride {
	/** 次数维覆盖："off" 关 | 数值 = 次/回合。undefined = 走原链。 */
	count?: number | "off";
	/** 时间维覆盖："off" 关 | 数值 = 硬顶毫秒（改额时 warnMs 钳到 min(原 warn, 新 budget)）。 */
	timeMs?: number | "off";
}

/* ---- 覆盖层单例（/budget 命令写入；看板头部标记同源取数；落盘见下节）---- */

/** 状态文件名（state root 下）。 */
export const BUDGET_OVERRIDE_FILE_NAME = "budget.json";

/** 默认署名（/budget 命令写入）。 */
const BY_USER = "user:/budget";

/** 落盘状态形状（持久化单 2026-12-08，仿 unattended.json）。 */
export interface BudgetOverrideState {
	/** 覆盖层；null = 无覆盖（默认闸）/budget on。空对象 {} 语义与 null 等价，存储统一归一为 null。 */
	override: BashBudgetOverride | null;
	/** 最后一次写盘时刻（ISO）。 */
	updatedAt: string;
	/** 来源署名：user:/budget | default | disk-reload。 */
	by: string;
}

let budgetOverride: BashBudgetOverride | null = null;
/** Change-detection stamp: {mtimeMs, size}. mtimeMs alone cannot distinguish two writes within the same millisecond (fast-machine cross-process write between init and refresh) - size breaks the tie at zero cost (same stat call). */
interface FileStamp { mtimeMs: number; size: number; }
let lastStamp: FileStamp | undefined;
/** 内存缓存对应的落盘署名。 */
let lastBy = "default";

/** 状态文件绝对路径（root 缺省 resolveStateRoot，测试可注入）。 */
export function budgetOverrideFilePath(root = resolveStateRoot()): string {
	return join(root, BUDGET_OVERRIDE_FILE_NAME);
}

/** override 形状校验（读盘用）：每维必须是 "off" / 正有限数 / undefined，非法即整体无效。 */
function isValidOverride(o: unknown): o is BashBudgetOverride | null {
	if (o === null) return true; // stored default(null) is a valid truth value
	if (typeof o !== "object" || Array.isArray(o)) return false;
	const dim = (v: unknown): boolean => v === "off" || (typeof v === "number" && Number.isFinite(v) && v > 0) || v === undefined;
	const r = o as Record<string, unknown>;
	return dim(r["count"]) && dim(r["timeMs"]);
}

/**
 * 读状态文件。缺失返回 undefined；损坏 JSON / 字段非法 → fail-safe undefined
 *（消费方按无覆盖处理）并留痕。
 */
export function readBudgetOverrideState(root = resolveStateRoot()): BudgetOverrideState | undefined {
	try {
		const p = budgetOverrideFilePath(root);
		if (!existsSync(p)) return undefined;
		const raw = JSON.parse(readFileSync(p, "utf8")) as { override?: unknown; updatedAt?: unknown; by?: unknown };
		// 存储归一：空对象 {} 与 null 语义等价（/budget on），统一按 null 读回
		const rawOverride = raw.override !== null && typeof raw.override === "object" && !Array.isArray(raw.override) && Object.keys(raw.override as object).length === 0 ? null : raw.override;
		if (!isValidOverride(rawOverride)) return undefined;
		return {
			override: rawOverride === null ? null : (rawOverride as BashBudgetOverride),
			updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
			by: typeof raw.by === "string" ? raw.by : "unknown",
		};
	} catch (e) {
		try {
			emitEvent({ type: "system", subtype: "budget-set", by: "read-error", note: `fail-safe null: ${e instanceof Error ? e.message : String(e)}` }, { stateRoot: root });
		} catch { /* trace failure does not affect judgment */ }
		return undefined;
	}
}

/** 写状态文件（原子：tmp+rename；root 目录不存在则建）。写失败抛出由调用方定夺。 */
export function writeBudgetOverrideState(state: BudgetOverrideState, root = resolveStateRoot()): void {
	mkdirSync(root, { recursive: true });
	const p = budgetOverrideFilePath(root);
	const tmp = `${p}.tmp.${process.pid}`;
	writeFileSync(tmp, JSON.stringify(state) + "\n");
	renameSync(tmp, p);
}

/** 留痕（留痕失败不影响状态切换）。 */
function trace(by: string, note: string, root: string): void {
	try {
		emitEvent({ type: "system", subtype: "budget-set", by, note }, { stateRoot: root });
	} catch { /* trace failure does not affect switching */ }
}

/** File change-detection stamp (missing/unreadable file returns undefined). */
function statStamp(p: string): FileStamp | undefined {
	try {
		const st = statSync(p);
		return { mtimeMs: st.mtimeMs, size: st.size };
	} catch {
		return undefined;
	}
}

/** 读盘结果入缓存（跨进程可见的核心：mtime+size 复合戳记账 + 值变化留痕）。 */
function applyLoaded(st: BudgetOverrideState, stamp: FileStamp | undefined, root: string): void {
	const prev = budgetOverride;
	budgetOverride = st.override;
	lastBy = st.by;
	lastStamp = stamp;
	if ((prev === null) !== (st.override === null) || JSON.stringify(prev ?? {}) !== JSON.stringify(st.override ?? {})) {
		trace("disk-reload", `cross-process: ${st.override === null ? "default(null)" : JSON.stringify(st.override)} (by ${st.by})`, root);
	}
}

/**
 * 启动初始化（模块装载与 session_start 各调一次）：盘为真值源——
 * ① 文件存在且合法 → 读盘入缓存（重启/版本漂移不再静默回默认）；② 无文件或
 * 损坏 → 落盘缺省无覆盖（by:"default"，文件永久在场，null 也是真值）；
 * 读盘失败 fail-safe null 留痕。每次落定都 emitEvent 留痕。
 */
export function initBudgetOverrideFromDisk(root = resolveStateRoot()): void {
	const st = readBudgetOverrideState(root);
	if (st) {
		applyLoaded(st, statStamp(budgetOverrideFilePath(root)), root);
		trace(st.by, `init-from-file: ${st.override === null ? "default(null)" : JSON.stringify(st.override)}`, root);
		return;
	}
	budgetOverride = null;
	lastBy = "default";
	try {
		writeBudgetOverrideState({ override: null, updatedAt: new Date().toISOString(), by: "default" }, root);
		lastStamp = statStamp(budgetOverrideFilePath(root));
	} catch (e) {
		lastStamp = undefined;
		trace("write-error", `default persist failed: ${e instanceof Error ? e.message : String(e)}`, root);
	}
	trace("default", "init-missing-file: default(null)", root);
}

/**
 * tick 低频重读（每 tick 调用，成本一次 stat）：文件 mtime+size 复合戳相对上次加载有变
 *（或文件消失）才重载内存缓存——同毫秒双写靠 size 区分（快机竞态加固）——其他进程 /budget 写盘后本进程 ≤1 tick 可见。
 * 拦截判定路径（effectiveCountBudget 等）零新增 IO。文件消失按无覆盖
 * fail-closed 留痕。
 */
export function refreshBudgetOverrideFromDisk(root = resolveStateRoot()): void {
	const p = budgetOverrideFilePath(root);
	const m = statStamp(p);
	if (m !== undefined && lastStamp !== undefined && m.mtimeMs === lastStamp.mtimeMs && m.size === lastStamp.size) return; // unchanged: zero cost
	const st = readBudgetOverrideState(root);
	if (st) {
		applyLoaded(st, m, root);
		return;
	}
	// file disappeared (manual delete / write window): fail-closed to no-override, trace once when value changed
	if (budgetOverride !== null) {
		budgetOverride = null;
		lastBy = "missing-file";
		lastStamp = undefined;
		trace("missing-file", "file disappeared; fail-closed to default(null)", root);
	} else {
		lastStamp = undefined;
	}
}

/**
 * 运行时写入（/budget 命令入口；测试面共用）：内存缓存与落盘同步更新。
 * 落盘失败时内存仍按请求值生效（本进程判定不回摆），但留痕 write-error 便于事后归因。
 * 存储归一：空对象 {} 与 null 语义等价，落盘统一存 null（锁：读侧同口径归一）。
 */
export function setBudgetOverride(v: BashBudgetOverride | null, by = BY_USER, root = resolveStateRoot()): void {
	budgetOverride = v === null || Object.keys(v).length === 0 ? null : v;
	lastBy = by;
	const state: BudgetOverrideState = { override: budgetOverride, updatedAt: new Date().toISOString(), by };
	try {
		writeBudgetOverrideState(state, root);
		lastStamp = statStamp(budgetOverrideFilePath(root));
	} catch (e) {
		lastStamp = undefined; // next tick reloads/retries
		trace("write-error", `persist failed (${e instanceof Error ? e.message : String(e)}); in-memory ${budgetOverride === null ? "default(null)" : JSON.stringify(budgetOverride)}`, root);
	}
	trace(by, budgetOverride === null ? "default(null)" : JSON.stringify(budgetOverride), root);
}

/** 当前落盘来源署名（无参查询显示用）。 */
export function budgetOverrideSource(): string {
	return lastBy;
}

/** 测试复位：内存回 null + 删状态文件（root 由调用方注入隔离）。 */
export function resetBudgetOverrideForTest(root = resolveStateRoot()): void {
	budgetOverride = null;
	lastBy = "default";
	lastStamp = undefined;
	try {
		unlinkSync(budgetOverrideFilePath(root));
	} catch { /* absent is the goal state */ }
}

/** 测试复位·仅内存（模拟新进程拿同一份盘）：内存回 null，文件保留。 */
export function resetBudgetOverrideMemoryForTest(): void {
	budgetOverride = null;
	lastBy = "default";
	lastStamp = undefined;
}

export function getBudgetOverride(): BashBudgetOverride | null {
	return budgetOverride;
}

/** 次数维有效上限（读取层）：override off → 无闸（"off"）；数值 → 该值；否则 cfg.budget。 */
export function effectiveCountBudget(override: BashBudgetOverride | null | undefined, cfg: BashBudgetConfig): number | "off" {
	const o = override?.count;
	if (o === "off") return "off";
	if (typeof o === "number" && Number.isFinite(o) && o > 0) return o;
	return cfg.budget;
}

/** 时间维有效配置：override off → null（无闸）；数值 → {budgetMs: o, warnMs: min(cfg.warnMs, o)}；否则回落原配置。 */
export function effectiveTimeBudget(override: BashBudgetOverride | null | undefined, cfg: TimeBudgetConfig): TimeBudgetConfig | null {
	const o = override?.timeMs;
	if (o === "off") return null;
	if (typeof o === "number" && Number.isFinite(o) && o > 0) return { budgetMs: o, warnMs: Math.min(cfg.warnMs, o) };
	return cfg;
}

/* ---- 卡片状态机（2026-11-26 文案终稿单：状态变化才发卡 + 催停一次）---- */

/** 卡片状态机共享字段（次数维/时间维各持一份；回合边界随 reset 归零）。 */
export interface CardGateState {
	/** 上一张卡对应的闸门状态键；null = 本回合尚未发过卡。 */
	lastCardState: string | null;
	/** 同状态连续拒绝计数。 */
	sameRejectStreak: number;
	/** 已发过催停卡（卡④）的状态键集合（每状态每回合限一次；只服务「豁免未用尽
	 *  的死磕」场景——豁免尽后直接 terminate，无重发节奏，budget-tag-retire
	 *  追加单终稿 2026-11-27）。 */
	stopSentStates: string[];
}

/**
 * 卡片状态机一步（拒绝时调用；原地变更）。返回要注入的卡键：
 * - 状态变化（含本状态首拒）→ 该状态卡（卡①/②/③）；
 * - 同状态连续第 3 次（死磕，豁免未尽、出路仍存在）→ "stop"（卡④，每状态一次）；
 * - 其余（同状态重试中段）→ null（不重发）。
 * 沿革：3/6/9 间隔重发方案已作废（budget-tag-retire 追加单 2026-11-27 终稿：
 * 豁免尽即 terminate，催停卡无重发节奏，stopSentStates 永久口径恢复）。
 */
export function cardGateStep(g: CardGateState, stateKey: string): string | null {
	if (g.lastCardState === stateKey) {
		g.sameRejectStreak += 1;
	} else {
		g.lastCardState = stateKey;
		g.sameRejectStreak = 1;
	}
	if (g.sameRejectStreak >= 3 && !g.stopSentStates.includes(stateKey)) {
		g.stopSentStates.push(stateKey);
		return "stop";
	}
	return g.sameRejectStreak === 1 ? stateKey : null;
}

/**
 * 工具结果短句·次数维（2026-11-26 用户逐字定稿）：纯失败事实一句，零出路
 * 零教育零工具名。豁免前后同一事实同一表述，同状态重试同句不加戏。
 */
export function bashBudgetShortRejectText(st: { exemptUsed: boolean }): string {
	return st.exemptUsed
		? `未执行：本回合 bash 额度（含豁免）已全部用尽。`
		: `未执行：本回合前台命令次数已用尽。`;
}

/** bash_budget_exempt 工具名（豁免通道唯一入口；卡①出路指向它）。 */
export const BASH_BUDGET_EXEMPT_TOOL = "bash_budget_exempt";

/** discipline-notice 卡文案（2026-11-26 用户定稿；出路与教育全在卡里）。 */
export type BashBudgetCardKey = "count-first" | "exempt-exhausted" | "stop";

/** 卡文案（按卡键分发；数字由 cfg 插值）。 */
export function bashBudgetCardText(key: BashBudgetCardKey, cfg: BashBudgetConfig): string {
	if (key === "count-first") {
		// 卡① 次数首拒（额度尽、豁免未用）
		return (
			`【bash 预算闸】本回合前台命令限 ${cfg.budget} 条已用尽。\n` +
			`规则：前台命令留给验收核对，实施派 tab、长命令转后台（cmd &）。\n` +
			`出路：①调用 ${BASH_BUDGET_EXEMPT_TOOL}（本回合 +${cfg.exemptGrant} 次，每回合限一次）②结束本回合，剩余工作写进回复末尾或派单。`
		);
	}
	if (key === "exempt-exhausted") {
		// 卡② 豁免用尽
		return (
			`【bash 预算闸】豁免已用尽，本回合 bash 已物理不可能执行——重发任何命令或变体都会被拒绝。\n` +
			`出路：结束本回合，把未完成工作写进回复末尾（下回合开头补做），或写任务书派给后台 tab。`
		);
	}
	// 卡④ 催停卡（同状态连续拒第 3 次首发，此后每再连拒 3 次重发——
	// budget-tag-retire 追加单 2026-11-27；文案不含具体次数，首发/重发同文）
	return `【纪律提醒】预算闸已连续拒绝 3 次仍继续尝试——这违反拒不重试纪律（AGENTS.md 硬约束 0）。\n现在停止工具调用，结束本回合。`;
}

/** bash_budget_exempt 豁免授予回执（去术语，可操作信息）。 */
export function bashBudgetExemptGrantedText(cfg: BashBudgetConfig): string {
	return `已授予豁免：本回合剩余执行 ${cfg.exemptGrant} 次。每回合限一次。`;
}

/** bash_budget_exempt 重复申请回执（卡⑤取消 2026-11-26：工具结果单句已够）。 */
export function bashBudgetExemptRepeatText(): string {
	return `豁免机会已用完（每回合 1 次），不叠加。`;
}

/** terminate 收尾指令（budget-tag-retire 2026-11-27；budget-card-dedupe 2026-11-28
 *  文案修订：不再禁用一切工具——收尾回合里 bash 仍被闸死会再拒再终止（自然停
 *  止），但 tab_spawn 等非 bash 工具可用，未完成工作应派工人去干，而不是只回复）。 */
export function budgetTerminateFollowUpText(): string {
	return `本回合预算已用尽，bash 已被拒绝且本回合内无法再执行（再调 bash 会被再次拒绝并再次终止，不要重试）。立即收尾，二选一：若任务已完成，直接输出对用户的最终回复（汇报已完成/未完成的工作与下一步建议）；若尚有未完成工作，将其写成任务书派给后台 tab（tab_spawn），随后输出收尾回复说明派遣去向。`;
}

/** terminate 收尾指令注入计划（terminate-followup-fix 2026-11-28）：拦截 verdict →
 *  是否注入收尾指令（kind 由调用方按拦截面传：count/time/origin-terminate）。纯函数：
 *  拦截分支据此上移 followUp 注入（原实现死代码教训——执行路径必须可测，
 *  测试真实跑 bashBudgetStep + 本函数，不再只靠源码正则）。 */
export function bashTerminateFollowupPlan(verdict: { terminate?: boolean }): { inject: boolean } {
	return { inject: verdict.terminate === true };
}

/** 闸门判定（纯函数）：入参带 state 副本语义由调用方持有，此函数只判形状。 */
export type BashBudgetVerdict =
	| { action: "allow" }
	| { action: "grant"; reason: string }
	| { action: "reject"; reason: string; card: BashBudgetCardKey | null; terminate?: boolean };

/**
 * 状态机一步（原地变更 state；纯逻辑无 IO）。
 * - exempt=false：普通 bash 调用。allowed < 额度上限 → 放行；否则拒绝——
 *   reason = 工具结果短句（纯失败事实），card = 状态机判出的卡键（出路与
 *   教育在卡里，状态变化才发）。
 * - exempt=true：bash_budget_exempt 工具申请。未用过豁免 → 追加额度并回执
 *   授予文案（execute 正常返回，isError:false 绿色）；已用 → 单句回执（卡⑤
 *   取消，不叠卡）。
 */
export function bashBudgetStep(state: BashBudgetState, exempt: true, cfg?: BashBudgetConfig): { action: "grant"; reason: string } | { action: "reject"; reason: string; card: null };
export function bashBudgetStep(state: BashBudgetState, exempt?: boolean | undefined, cfg?: BashBudgetConfig): BashBudgetVerdict;
export function bashBudgetStep(
	state: BashBudgetState,
	exempt: boolean | undefined,
	cfg: BashBudgetConfig = DEFAULT_BASH_BUDGET,
): BashBudgetVerdict {
	if (exempt === true) {
		if (state.exemptUsed) {
			state.rejects += 1;
			return { action: "reject", reason: bashBudgetExemptRepeatText(), card: null };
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
	const card = cardGateStep(state, state.exemptUsed ? "exempt-exhausted" : "count-first");
	// terminate 硬终止（budget-tag-retire 追加单终稿 2026-11-27 用户拍板「豁免用尽后
	// 物理不可能执行成功，超了就直接终止」）：terminate = bash 拒绝 ∧ exemptUsed——
	// 豁免尽后的每一次 bash 拒绝即终止，无 3/6/9 节奏无中间态（豁免未用尽仍走卡①
	// 教育通路，出路存在）。pi 内核语义：tool_call 拦截结果 terminate:true →
	// shouldTerminateToolBatch → 本回合工具批结束后不再自动跟进（policyEnforcer
	// 同款先例）。终止不静默：handlers 收到 terminate 后经 pi.sendMessage(triggerTurn:
	// true) 队一条收尾指令——终止检查在有排队消息时不跳过响应（compaction.md 语义），
	// 消息到达上下文并开新回合，LLM 产出纯文本收尾。
	return {
		action: "reject",
		reason: bashBudgetShortRejectText(state),
		card: card as BashBudgetCardKey | null,
		...(state.exemptUsed ? { terminate: true } : {}),
	};
}

/** 回合边界重置（input 事件 = 新回合起点）。 */
export function bashBudgetReset(): BashBudgetState {
	return { allowed: 0, exemptUsed: false, exemptCount: 0, rejects: 0, lastCardState: null, sameRejectStreak: 0, stopSentStates: [] };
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

export interface TimeBudgetState extends CardGateState {
	/** 本回合前台 wall time 累计（毫秒；仅已结束的前台执行）。 */
	frontMs: number;
	/** 警戒提示是否已发过（每回合一次，不重复唠叨）。 */
	warned: boolean;
	/** 本回合时间维拒绝次数。 */
	rejects: number;
}

export const timeBudgetReset = (): TimeBudgetState => ({ frontMs: 0, warned: false, rejects: 0, lastCardState: null, sameRejectStreak: 0, stopSentStates: [] });

/** 30s 警戒文案（下次工具调用入口附提示，不拦）。 */
export function timeBudgetWarnText(cfg: TimeBudgetConfig, frontMs: number): string {
	return `⏱ 时间预算提醒：本回合前台执行已累计 ${Math.round(frontMs / 1000)}s（警戒线 ${Math.round(cfg.warnMs / 1000)}s）。剩余命令建议转后台（& 立即返回，不计入预算）或派单执行。`;
}

/** 工具结果短句·时间维（2026-11-26 用户逐字定稿，秒数随 cfg 插值）。 */
export function timeBudgetShortRejectText(cfg: TimeBudgetConfig = DEFAULT_TIME_BUDGET): string {
	return `未执行：本回合前台命令时间预算超限（${Math.round(cfg.budgetMs / 1000)}s）。`;
}

/** 卡③ 时间维首拒（60s 状态 + 转后台逃生门；秒数插值）。 */
export function timeBudgetCardText(cfg: TimeBudgetConfig, frontMs: number): string {
	const elapsed = Math.round(frontMs / 1000);
	return (
		`【时间预算闸】本回合前台命令累计运行已达 ${elapsed} 秒上限——每多一秒，等你回复的用户就多等一秒。\n` +
		`出路：耗时命令转后台（命令末尾加 &，立即返回，下回合取结果），或写任务书派单。`
	);
}

export type TimeBudgetVerdict =
	| { action: "allow" }
	| { action: "allow-warn"; note: string }
	| { action: "reject"; reason: string; card: "time" | null; terminate: boolean };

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
		const card = cardGateStep(state, "time");
		// terminate（budget-tag-retire 追加单终稿 2026-11-27）：时间预算超限后的下一次
		// 工具调用入口即终止——timeBudgetStep 只在调用入口运行，绝不掐断在跑命令
		//（避免误杀合法执行）；次数维天然同口径，无需特判。
		return { action: "reject", reason: timeBudgetShortRejectText(cfg), card: card as "time" | null, terminate: true };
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

/* ---- /budget 命令（2026-12-01 拍板：闸门降级为可选项，运行时开关）---- */

/** /budget 参数解析结果（纯函数；命令层消费）。 */
export type BudgetCommandPlan =
	| { kind: "show" }
	| { kind: "set"; override: BashBudgetOverride }
	| { kind: "usage"; got: string };

/**
 * /budget 参数解析（纯函数）。
 * - 无参 = show；`off` = 双维全关；`on` = 恢复默认（空 override，命令层置 null）
 * - `10` = 次数 10/回合；`10 120s` / `10 120` = 次数 10 + 时间 120s
 * - `count off|on|N` / `time off|on|<秒>` = 单维；时间 0/off = 关时间维
 */
export function parseBudgetArgs(raw: string): BudgetCommandPlan {
	const args = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (args.length === 0) return { kind: "show" };
	if (args.length === 1 && args[0] === "off") return { kind: "set", override: { count: "off", timeMs: "off" } };
	if (args.length === 1 && args[0] === "on") return { kind: "set", override: {} };

	const parseCount = (tok: string): number | undefined => {
		const n = Number(tok);
		return Number.isInteger(n) && n > 0 ? n : undefined;
	};
	const parseTimeMs = (tok: string): number | "off" | undefined => {
		if (tok === "off") return "off";
		const m = /^(\d+)s?$/.exec(tok);
		if (!m) return undefined;
		const n = Number(m[1]);
		return n === 0 ? "off" : n * 1000;
	};

	// 单维形态：count|time 开头
	if (args.length === 2 && (args[0] === "count" || args[0] === "time")) {
		if (args[0] === "count") {
			if (args[1] === "on") return { kind: "set", override: { count: undefined } };
			if (args[1] === "off") return { kind: "set", override: { count: "off" } };
			const c = parseCount(args[1]);
			if (c !== undefined) return { kind: "set", override: { count: c } };
		} else {
			const t = parseTimeMs(args[1]);
			if (t !== undefined) return { kind: "set", override: { timeMs: t } };
		}
		return { kind: "usage", got: raw.trim() };
	}

	// 双参数形态：`10` / `10 120s`
	const c = parseCount(args[0]);
	if (c === undefined) return { kind: "usage", got: raw.trim() };
	if (args.length === 1) return { kind: "set", override: { count: c } };
	const t = parseTimeMs(args[1]);
	if (t === undefined) return { kind: "usage", got: raw.trim() };
	return { kind: "set", override: { count: c, timeMs: t } };
}

/** /budget 查询回执文案（命令层取数后拼）。 */
export function budgetStatusText(params: {
	override: BashBudgetOverride | null | undefined;
	countBudget: number | "off";
	exemptUsed: boolean;
	frontMs: number;
	timeCfg: TimeBudgetConfig | null;
}): string {
	const countPart =
		params.countBudget === "off"
			? `次数 off（无闸）`
			: `次数 ${params.countBudget}/回合 · 豁免${params.exemptUsed ? "已用" : "未用"}`;
	const timePart =
		params.timeCfg === null
			? `时间 off（无闸）`
			: `时间 ${Math.round(params.frontMs / 1000)}s/${Math.round(params.timeCfg.budgetMs / 1000)}s（警戒 ${Math.round(params.timeCfg.warnMs / 1000)}s）`;
	return `bash 预算闸：${countPart} · ${timePart}`;
}

/** /budget 改额回执一行（改了什么/生效范围/恢复方式；持久化单 2026-12-08：落盘表述替换「不落盘」）。 */
export function budgetSetText(override: BashBudgetOverride | null): string {
	if (override === null) return "bash 预算闸已恢复默认（次数 3/回合 · 时间 60s/警戒 30s）——本回合立即生效；已落盘，重启/切窗仍生效";
	const parts: string[] = [];
	if (override.count === "off") parts.push("次数维关闭");
	else if (typeof override.count === "number") parts.push(`次数改为 ${override.count}/回合`);
	if (override.timeMs === "off") parts.push("时间维关闭");
	else if (typeof override.timeMs === "number") parts.push(`时间改为 ${Math.round(override.timeMs / 1000)}s`);
	return `bash 预算闸已调整：${parts.join("、")}——本回合立即生效，跨回合持续；/budget on 恢复默认（已落盘，重启/切窗仍生效）`;
}
