/**
 * violation-state — origin 回合违规计数的**跨回合持久化**（DESIGN-final 补录五十二，2026-11-18）。
 *
 * 病灶（2026-11-18 上午实证）：PM 席连续 16 次长动作硬扛只读查证（09:19–09:24），
 * 软提醒每回合都在吃、却从未收敛。PM 自省第一层根因 = **回合间失忆**：
 * origin-budget 的软提醒是回合内信号（tool_result 尾部追加），下个回合开始时
 * `OriginBudget.onInput()` 把计数清零——违规计数对新回合的模型是**不可见的**，
 * 「每次都像第一次被提醒」。层 A 修复 = 把上一回合的最终违规计数落盘，新回合
 * 开工（session_start）时按阈值注入一条系统级纪律回顾（该注入已于 2026-11-23
 * 「纪律回顾卡退役」拍板退役；落盘记账保留——零成本基线，将来可复活）。
 *
 * 落盘位置：`STATE_ROOT/violation-state.json`（场次级；STATE_ROOT 可由
 * `PI_PROJECT_SWITCHER_STATE_ROOT` 覆盖——测试因此天然隔离，写路径另过测试护栏）。
 *
 * 向后兼容（章程硬约束）：文件不存在 / 解析失败 / 字段缺失或类型不对 → 一律按
 * 零违规处理（`emptyViolationState()`），绝不因状态文件坏掉而阻塞会话开工。
 *
 * 记录字段：
 * - `lastTurnViolations`：上一回合的**最终**违规计数（软阈值判定与启动注入同用此值）；
 * - `lastTurnSoftThreshold`：产生该计数时的软阈值（阈值随场地配置变化时，注入文案
 *   与门禁判据都按「当时」的口径 → 不拿今天的阈值去解释昨天的回合）；
 * - `lastTurnAt`：上一回合收尾时点（可读性/审计用）；
 * - `streak`：连续违规回合计数的可读镜像（不参与判定，门禁只看 lastTurnViolations）。
 */

import { assertNotProductionStateRoot } from "../core/test-guard.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const VIOLATION_STATE_FILE = "violation-state.json";

export interface ViolationState {
	/** 上一回合最终违规计数（0 = 干净回合）。 */
	lastTurnViolations: number;
	/** 该计数对应的软阈值（超阈门槛 = lastTurnViolations ≥ softThreshold+2）。 */
	lastTurnSoftThreshold: number;
	/** 分档计数（2026-11-23 拍板）：只读串次数（软阈放宽档）。缺省 = 未分档的旧记录。 */
	lastTurnReadViolations?: number;
	/** 分档计数：写操作次数（软阈 3）。 */
	lastTurnWriteViolations?: number;
	/** 上一回合收尾时点（ISO）。 */
	lastTurnAt?: string;
	/** 连续违规回合数（可读镜像，不参与机械判定）。 */
	streak: number;
}

export function emptyViolationState(): ViolationState {
	return { lastTurnViolations: 0, lastTurnSoftThreshold: 0, streak: 0 };
}

const nonNegInt = (v: unknown): number | null =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;

/**
 * 解析状态文件内容（纯函数）。任何非法形态 → 零违规（老文件无此字段即此分支）。
 * 不抛错：状态文件是**观察面**，坏掉不得阻塞会话开工。
 */
export function parseViolationState(raw: unknown): ViolationState {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyViolationState();
	const r = raw as Record<string, unknown>;
	const violations = nonNegInt(r.lastTurnViolations);
	if (violations === null) return emptyViolationState();
	const threshold = nonNegInt(r.lastTurnSoftThreshold);
	return {
		lastTurnViolations: violations,
		lastTurnSoftThreshold: threshold ?? 0,
		...(nonNegInt(r.lastTurnReadViolations) !== null ? { lastTurnReadViolations: nonNegInt(r.lastTurnReadViolations)! } : {}),
		...(nonNegInt(r.lastTurnWriteViolations) !== null ? { lastTurnWriteViolations: nonNegInt(r.lastTurnWriteViolations)! } : {}),
		...(typeof r.lastTurnAt === "string" && r.lastTurnAt ? { lastTurnAt: r.lastTurnAt } : {}),
		streak: nonNegInt(r.streak) ?? 0,
	};
}

/** 状态文件路径（stateRoot 由调用方现取 env 覆盖，勿用冻结常量）。 */
export function violationStatePath(stateRoot: string): string {
	return join(stateRoot, VIOLATION_STATE_FILE);
}

/** 读状态：文件缺失/坏掉 → 零违规（并发读容错，绝不抛）。 */
export function readViolationState(stateRoot: string): ViolationState {
	try {
		return parseViolationState(JSON.parse(readFileSync(violationStatePath(stateRoot), "utf8")));
	} catch {
		return emptyViolationState();
	}
}

/** 写状态（原子性靠单次 writeFileSync；失败静默——治理面不得反噬主路径）。 */
export function writeViolationState(stateRoot: string, state: ViolationState): boolean {
	try {
		assertNotProductionStateRoot(stateRoot); // 测试隔离护栏：写路径必须过
		if (!existsSync(stateRoot)) mkdirSync(stateRoot, { recursive: true });
		writeFileSync(violationStatePath(stateRoot), JSON.stringify(state, null, "\t") + "\n", "utf8");
		return true;
	} catch {
		return false;
	}
}

/**
 * 层 A 读侧：注入前先把「用户真实输入已到达、但该回合尚未留下违规记录」这种
 * 半截状态折掉——注入的是**上回合的记录**，不是永不消失的污点。
 *
 * 为什么需要这一层（不只是靠回合收尾时清零）：回合收尾（agent_settled）会写入
 * 干净回合，但「用户发了新回合、那个回合还在跑」的窗口里，磁盘上仍是上上回合的
 * 违规——这时注入就不诚实（用户已经发话，纪律已重置到用户手上）。判据机械：
 * 用户输入时点 > 上回合收尾时点 ⇒ 上回合记录已过期，按零违规。
 * `lastUserInputAt` undefined = 本进程没见过真人输入（启动/会话未开）→ 照旧注入。
 */
export function effectiveViolationState(state: ViolationState, lastUserInputAt?: string): ViolationState {
	if (!lastUserInputAt || !state.lastTurnAt) return state;
	if (lastUserInputAt > state.lastTurnAt) return { ...state, lastTurnViolations: 0, streak: 0 };
	return state;
}

/**
 * 回春（层 B）：用户真实输入发起且本回合零违规 → 清零 + 门自动抬起；
 * 否则写入本回合的最终记录。零违规回合（无论谁发起）一律清零——违规是
 * 「本回合的事」，干净回合不该继承上一回合的污点；`streak` 是连续违规的可读镜像。
 * 纯函数：输入=上一份状态与本回合结算，输出=新状态（调用方落盘）。
 */
export function endTurnViolationState(
	prior: ViolationState,
	turn: { violations: number; threshold: number; userInput: boolean; readViolations?: number; writeViolations?: number },
	now: string = new Date().toISOString(),
): ViolationState {
	const violations = Math.max(0, Math.floor(turn.violations || 0));
	const tiered =
		nonNegInt(turn.readViolations) !== null || nonNegInt(turn.writeViolations) !== null
			? {
					lastTurnReadViolations: nonNegInt(turn.readViolations) ?? 0,
					lastTurnWriteViolations: nonNegInt(turn.writeViolations) ?? 0,
				}
			: {};
	if (violations === 0)
		return { lastTurnViolations: 0, lastTurnSoftThreshold: turn.threshold, lastTurnAt: now, streak: 0, ...tiered };
	const reachedSoftThreshold = turn.threshold > 0 && violations >= turn.threshold;
	return {
		lastTurnViolations: violations,
		lastTurnSoftThreshold: turn.threshold,
		lastTurnAt: now,
		streak: reachedSoftThreshold ? (prior.streak || 0) + 1 : 0,
		...tiered,
	};
}

/* ------------------------------------------------------------------ */
/* 层 A：启动注入（回合间失忆的解药）                                     */
/* ------------------------------------------------------------------ */

/**
 * 上一回合是否**已跨过升级档**（= 违规计数 ≥ 软阈值+2，即分级文案已切到
 * 「继续即违反纪律」的那一档）。这是启动注入与层 B 门禁的**共用判据**——
 * 两条线必须同口径，否则「注入说违规、门禁说不违规」。
 */
export function violationEscalated(state: ViolationState): boolean {
	return state.lastTurnSoftThreshold > 0 && state.lastTurnViolations >= state.lastTurnSoftThreshold + 2;
}

/**
 * 层 A 启动注入文本（纯函数）。仅当上一回合已升级（收到过纪律原文级提醒仍硬扛）
 * 才注入——只吃了第 1 次点动作级提醒的回合不值得开工就敲打（过度噪音会让
 * 提醒本身贬值）。返回 null = 不注入。
 *
 * 文案要点（改写单 2026-11-22：去黑话三要素版；对症四层根因）：
 * ① 把「上回合」的具体次数摆到本回合开头（治回合间失忆）；
 * ② 三要素直白：「你在替工人干活」（角色错位）+「已连跑 N 条命令」（数字事实）+
 *    「改后台或派 tab_spawn」（明确动作）——不再引用 CHARTER-PM 三·9 黑话；
 * ③ 用户在场时「快」的收益归你、代价归用户（治不对称感，2026-11-18 PM 自省第三层）；
 * ④ 一句「先想哪些该后台、哪些该派」把决策前移（治任务引力压过治理信号）。
 */
/** @deprecated 2026-11-23「纪律回顾卡退役」拍板：注入已撤，文案保留为死代码层（将来可复活）。 */
export function violationRecallText(state: ViolationState): string | null {
	if (!violationEscalated(state)) return null;
	const n = state.lastTurnViolations;
	// 分档如实标注（2026-11-23 拍板）：有分档计数时在次数后括号标注构成。
	const tierNote =
		state.lastTurnReadViolations !== undefined || state.lastTurnWriteViolations !== undefined
			? `（只读 ${state.lastTurnReadViolations ?? 0} + 写 ${state.lastTurnWriteViolations ?? 0}）`
			: "";
	return (
		`【纪律回顾】上回合你已连跑 ${n} 条命令${tierNote}、被提醒 ${n} 次仍在替工人干活（软阈值 ${state.lastTurnSoftThreshold}）。` +
		`立即改后台（cmd > /tmp/xxx.log 2>&1 &）或派 tab_spawn。` +
		`用户在场时「快」的收益归你、代价归用户。本回合开工前先想：哪些活该后台、哪些该派单。` +
		`（本条只记上一回合；你本回合守纪律，下回合就不会再出现。）`
	);
}

/**
 * 回合开头回顾文案——分档版（2026-11-23 拍板：呈现挂尾后由看板卡尾巴携带，不再独立
 * 起卡打断对话流；已随 2026-11-23 退役拍板撤除，无调用方）。与 origin-budget.disciplineRecallText
 * 同口径，另带分档构成。达软阈才返回文案；未达返回 null（不敲打）。
 */
/** @deprecated 2026-11-23「纪律回顾卡退役」拍板：挂尾已撤，文案保留为死代码层（将来可复活）。 */
export function disciplineRecallTiered(state: ViolationState): string | null {
	if (state.lastTurnViolations <= 0) return null;
	const read = state.lastTurnReadViolations;
	const write = state.lastTurnWriteViolations;
	const tierNote = read !== undefined || write !== undefined ? `（只读 ${read ?? 0} + 写 ${write ?? 0}）` : "";
	return `【纪律回顾】上回合你连续执行了 ${state.lastTurnViolations} 次操作${tierNote}没有派遣。本回合开始时请先决定：哪些活派给后台 tab（tab_spawn），只留协调与验收在前台。`;
}

/**
 * 层 B 门禁下的看板唤醒尾巴（替补「请处置或继续」那句）。只放行派单/只读语义的
 * 提示，把长动作明确指向后台/派单——门槛是「不收走唤醒」，是收走「继续硬扛的许可」。
 * `tier` 分档拍板：文案如实标注档位（如「（只读档）」）。
 */
export function violationWakeHint(n: number, tier?: "read" | "write" | { read: number; write: number }): string {
	const label = tier === "read" ? "（只读档）" : tier === "write" ? "（写操作档）" : "";
	return `（上回合违规 ${n} 次${label}，本回合限派单/只读——如需长动作请后台跑或派 tab）`;
}
