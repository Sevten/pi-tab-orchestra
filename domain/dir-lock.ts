/**
 * dir-lock — B 单 §2.1：锁键 = 工作目录（不是仓、不是项目）。
 *
 * lockKey = realpath(git -C <cwd> rev-parse --show-toplevel)：
 * - 每个 worktree 各自一个键（副本与原副本不同键）→ 天然互不排队；
 * - cwd 为子目录时归一到副本根（rev-parse 天然归一）；
 * - 非 git 目录退化为 realpath(cwd)。
 *
 * 纯度：git 调用与 realpath 经注入（GitRunner 复用 domain/evidence.ts 口径），
 * 测试打桩零子进程。
 */
import { realpathSync } from "node:fs";
import type { GitRunner } from "./evidence.ts";

/** 解析失败时统一退化：realpath(cwd)（非 git / git 不可用 / 子进程失败）。 */
export function fallbackLockKey(cwd: string, realpath: (p: string) => string = realpathSync): string {
	try {
		return realpath(cwd);
	} catch {
		return cwd; // realpath 也失败（目录消失）：原样返回，不猜
	}
}

/**
 * 解析锁键（async，生产入口）：git toplevel → realpath；非 git → realpath(cwd)。
 * git 输出为空/非目录路径（rev-parse 失败时 stdout 为空）→ 退化。
 */
export async function resolveLockKey(
	git: GitRunner,
	cwd: string,
	realpath: (p: string) => string = realpathSync,
): Promise<string> {
	const res = await git(["rev-parse", "--show-toplevel"], cwd);
	const top = (res?.stdout ?? "").trim();
	if (res && top) {
		try {
			return realpath(top);
		} catch {
			return top; // toplevel 真实存在但 realpath 失败（竞态删目录）：用原路径
		}
	}
	return fallbackLockKey(cwd, realpath);
}

/**
 * 工作树是否干净（§2.2 判据，纯）：`git status --porcelain` 输出为空 = 干净；
 * **未跟踪文件算脏**（用户拍板）；status 调用失败 = null（无从判定，不假干净）。
 * gitignore 覆盖的产物 porcelain 不列出，天然不计。
 */
export function parseCleanStatus(stdout: string | undefined | null): string[] | null {
	if (stdout === null || stdout === undefined) return null;
	return stdout
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
}

/** 干净判定（依赖注入版）：null = 不可判定（保守按脏处理，不放行）。 */
export async function isWorktreeClean(git: GitRunner, dir: string): Promise<boolean | null> {
	const res = await git(["status", "--porcelain"], dir);
	const lines = parseCleanStatus(res?.stdout);
	return lines === null ? null : lines.length === 0;
}
