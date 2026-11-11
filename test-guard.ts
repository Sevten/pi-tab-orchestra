/**
 * test-guard — 测试隔离护栏（2026-11-11 拍板）：测试环境（NODE_ENV=test 或
 * PI_PPS_TEST=1）下拒绝写生产状态目录——把「测试写生产台账」变成结构性不可能
 * （根因治理：pps-smoke/e2e 曾以生产目录落盘，产出 ~150 条假 tab 与假投递）。
 * 生产根 = $HOME/.pi/agent/pi-project-switcher（resolve 后比对）。
 */
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

export function isTestEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	return env["NODE_ENV"] === "test" || env["PI_PPS_TEST"] === "1";
}

export function productionStateRoot(env: NodeJS.ProcessEnv = process.env): string {
	return resolve(join(env["HOME"] ?? homedir(), ".pi/agent/pi-project-switcher"));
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
			`[pps-test-guard] 测试环境拒绝写生产状态目录（含子目录）：${r}。请走 mkdtemp 临时目录 + PI_PROJECT_SWITCHER_STATE_ROOT 隔离。`,
		);
	}
}
