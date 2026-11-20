/**
 * reanchor-probe — 再锚定判据③的真实 fs 探针（2026-11-20 夜真机实证修正单）。
 *
 * 旧会话已终结的三条件（任一即终结）：
 *   1. 旧文件不存在于磁盘；
 *   2. 旧文件 mtime 早于本进程 sessionFile 的创建时间（同窗 reload：旧会话先写先停）；
 *   3. 旧文件 mtime 距今超过空闲阈值（默认 15 分钟，env PI_PPS_REANCHOR_IDLE_MIN
 *      可调，非负数字否则回退缺省）。
 *
 * 第三条是本轮修正：真机实证旧文件 mtime 晚于新文件 birthtime（交付卡投递
 * touch / late append），单纯 mtime<birthtime 会误判「仍活跃」→ 拒触。mtime
 * 不证明活跃，「长时间不再增长」才是可机械判定的终结信号。fs 异常如实拒触
 * （机械证据不足不猜）。
 */
import { existsSync, statSync } from "node:fs";

/** 空闲阈值缺省（分钟）。 */
export const DEFAULT_REANCHOR_IDLE_MIN = 15;
/** env 变量名。 */
export const REANCHOR_IDLE_MIN_ENV_VAR = "PI_PPS_REANCHOR_IDLE_MIN";

export function reanchorIdleMin(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env[REANCHOR_IDLE_MIN_ENV_VAR]);
	return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_REANCHOR_IDLE_MIN;
}

export function oldSessionTerminated(
	oldSessionFile: string,
	ownSessionFile: string,
	now = Date.now(),
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	try {
		if (!existsSync(oldSessionFile)) return true;
		const oldStat = statSync(oldSessionFile);
		const ownBirth = statSync(ownSessionFile).birthtimeMs;
		if (oldStat.mtimeMs < ownBirth) return true;
		return now - oldStat.mtimeMs > reanchorIdleMin(env) * 60_000;
	} catch {
		return false;
	}
}
