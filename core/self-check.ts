/**
 * self-check — 扩展自身加载来源健康检查（软链消失单，2026-11-18）。
 *
 * 背景：用户级安装软链 `~/.pi/agent/extensions/pi-tab-orchestra（沿革：曾名 pi-project-switcher）` 曾两次被
 * `scripts/e2e-marker.ts` 的 finally 无条件 unlink 删除（运行中的进程不受影响，
 * 但新派 tab 加载不到扩展，kickoff 全部 paste fallback）。本模块让扩展在
 * session_start 时自检：
 *   ① 本进程实际加载来源（import.meta.url 的 code/ 目录）存在且 index.ts 可解析；
 *   ② 用户级安装软链（若本进程正是从那里加载的，①已覆盖；否则单独探测）存在。
 * 异常不静默：写 system 事件 + 用户可见 notifyQuiet。
 */

import { realpathSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

export interface SelfCheckResult {
	/** 全部通过。 */
	ok: boolean;
	/** 用户可读的异常描述（ok=true 时为空串）。 */
	problem: string;
	/** 本进程扩展代码实际加载目录（resolve 后）。 */
	loadedFrom: string;
	/** 用户级安装软链路径（探测过才填）。 */
	userLevelLink?: string;
}

/** 本扩展 code/ 目录（从本文件位置推导：core/self-check.ts → 上一级）。 */
export function ownExtensionDir(): string {
	// import.meta.url = <code>/core/self-check.ts → 上一级 = code/
	return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

/** 用户级安装软链路径（约定安装位）。 */
export function userLevelExtensionLink(env: NodeJS.ProcessEnv = process.env): string {
	return join(env["HOME"] ?? homedir(), ".pi", "agent", "extensions", "pi-tab-orchestra");
}

/** 一个目录是否承载可用的本扩展（index.ts 存在且非常规文件）。 */
function isLoadableExtensionDir(dir: string): boolean {
	try {
		const st = statSync(join(dir, "index.ts"));
		return st.isFile();
	} catch {
		return false;
	}
}

/**
 * 自检：
 * ① loadedFrom 存在且 index.ts 可解析（本进程的代码不会凭空消失，但目录被搬走/
 *    删除时 loadedFrom 可能悬空）；
 * ② 若 loadedFrom 不等于用户级软链的解析目标，再探用户级软链本身——它才是
 *    「新 tab 能否加载扩展」的关键；悬空/缺失 = 新派 tab 全部 fallback。
 */
export function selfCheckExtension(opts: { env?: NodeJS.ProcessEnv; now?: () => string } = {}): SelfCheckResult {
	const env = opts.env ?? process.env;
	const loadedFrom = ownExtensionDir();
	const link = userLevelExtensionLink(env);
	const base: SelfCheckResult = { ok: false, problem: "", loadedFrom, userLevelLink: link };

	if (!isLoadableExtensionDir(loadedFrom)) {
		return { ...base, problem: `extension loaded dir is not loadable: ${loadedFrom} (index.ts missing)` };
	}
	try {
		realpathSync(loadedFrom); // 链路可解析（含软链目标存在）
	} catch {
		return { ...base, problem: `extension loaded dir does not resolve: ${loadedFrom}` };
	}

	let linkTarget: string | undefined;
	try {
		linkTarget = realpathSync(link);
	} catch {
		linkTarget = undefined;
	}
	if (!linkTarget || !existsSync(link)) {
		return {
			...base,
			problem:
				`user-level install link missing/dangling: ${link} ` +
				`(running pi processes keep the old copy; NEW tabs will load WITHOUT the extension — dispatches will paste-fallback) ` +
				`— restore with: ln -sfn ${loadedFrom} ${link}`,
		};
	}
	if (!isLoadableExtensionDir(linkTarget)) {
		return { ...base, problem: `user-level install link resolves to a non-loadable dir: ${link} → ${linkTarget}` };
	}
	return { ...base, ok: true };
}
