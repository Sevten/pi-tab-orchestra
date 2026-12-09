/**
 * test-guard — 测试隔离护栏（2026-11-11 拍板）：测试环境（NODE_ENV=test 或
 * PI_PPS_TEST=1）下拒绝写生产状态目录——把「测试写生产台账」变成结构性不可能
 * （根因治理：pps-smoke/e2e 曾以生产目录落盘，产出 ~150 条假 tab 与假投递）。
 * 生产根 = $HOME/.pi/agent/pi-tab-orchestra（resolve 后比对）。
 */
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

export function isTestEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	return env["NODE_ENV"] === "test" || env["PI_PPS_TEST"] === "1";
}

export function productionStateRoot(env: NodeJS.ProcessEnv = process.env): string {
	return resolve(join(env["HOME"] ?? homedir(), ".pi/agent/pi-tab-orchestra"));
}

/**
 * 测试环境下，root 等于生产状态目录**或位于其下**（events/<slug>、mailbox、
 * boards 等子目录都算）→ 抛错。调用方 = 写路径，fail-fast 不落盘。
 * （2026-11-11 审计必修 2：原实现只做等值比较，传子目录的写路径全部漏网。）
 */
export function assertNotProductionStateRoot(root: string, env: NodeJS.ProcessEnv = process.env): void {
	if (!isTestEnv(env)) return;
	const prod = productionStateRoot(env);
	const r = resolve(root);
	if (r === prod || r.startsWith(prod.endsWith(sep) ? prod : prod + sep)) {
		throw new Error(
			`[pps-test-guard] 测试环境拒绝写生产状态目录（含子目录）：${r}。请走 mkdtemp 临时目录 + PI_TAB_ORCHESTRA_STATE_ROOT 隔离。`,
		);
	}
}

/* ------------------------------------------------------------------ */
/* Production state-root write lock (2026-12-09): re-entrancy + pins   */
/* ------------------------------------------------------------------ */

/**
 * Re-entrancy flag: set while a test-process write face is resolving the
 * state root via the test-guard failure path. If a write to the production
 * root is attempted while this flag is armed, the failure is escalated
 * (thrown) instead of only recorded - the escape hatch "the guard itself
 * failed and degraded into production" is closed.
 */
let guardActive = false;

/**
 * Arm the guard for the current test process: production-root writes from
 * now on throw through the normal assertNotProductionStateRoot path AND the
 * degraded-write path refuses the production root too. Idempotent.
 * Call this once from the shared test-setup import (see test/setup-guard.ts).
 */
export function armProductionRootGuard(): void {
	guardActive = true;
}

export function productionRootGuardArmed(): boolean {
	return guardActive;
}

/**
 * Escalation hook used by events.ts recordEmitFailure: when the test guard is
 * armed and the degraded write would land in (or under) the production root,
 * throw instead of the silent degraded write. This is the structural fix for
 * the dl-birth-unit leak: emitEvent -> appendEvent threw (guard) ->
 * recordEmitFailure previously wrote to the production root anyway.
 */
export function assertDegradedNotProductionRoot(root: string, env: NodeJS.ProcessEnv = process.env): void {
	if (!guardActive || !isTestEnv(env)) return;
	assertNotProductionStateRoot(root, env);
}
