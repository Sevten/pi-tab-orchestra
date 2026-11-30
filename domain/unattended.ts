/**
 * 无人值守标志（C 单，2026-11-30 用户拍板，规格 docs/TAB-IDENTITY-AND-CONCURRENCY.md §五）：
 * 显式声明替代前台门禁——idle 注入准入判据从「焦点在且沉默 ≥10min 且有变化」翻转为
 * 「unattended=on 且沉默 ≥10min 且有变化」；off 永不注入（不管焦点、不管沉默多久）。
 *
 * 作用域：per pi 进程/会话，随会话生灭，**不持久化**——重启（新会话）即回默认 off
 * （fail-safe）；初值由 `PI_PPS_UNATTENDED=1` 设定。运行时经 /unattended 命令切换。
 *
 * 基线冻结与「变化不丢」语义由四锚点机制独立承担（本模块只管准入布尔位，不碰判变基线）：
 * off 期间锚点不触发即基线不动；切 on 后第一个合格 tick 按四锚点口径比对带出积压变化。
 */

/** PI_PPS_UNATTENDED 环境变量名（=1 设初值 on）。 */
export const UNATTENDED_ENV_VAR = "PI_PPS_UNATTENDED";

let unattended = false;

/** 初值设定（session_start 与模块装载各调一次）：env=1 → on，其余（含缺失/其他值）→ off。 */
export function initUnattendedFromEnv(env: Record<string, string | undefined> = process.env): void {
	unattended = (env[UNATTENDED_ENV_VAR] ?? "").trim() === "1";
}

/** 当前无人值守态（idle 注入准入判据取数口）。 */
export function isUnattended(): boolean {
	return unattended;
}

/** 运行时切换（/unattended 命令与测试面共用）。 */
export function setUnattended(v: boolean): void {
	unattended = v;
}

/** 测试复位：回默认 off（测试间互不泄漏）。 */
export function resetUnattendedForTest(): void {
	unattended = false;
}
