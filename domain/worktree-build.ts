/**
 * worktree-build - mechanical worktree creation face (DSM carryover from
 * the retired queue wiring: git worktree add + node_modules symlink; no queue
 * coupling remains - the retired queue system is gone).
 */
import { mkdirSync, symlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { GitRunner } from './evidence.ts';
import { execGit } from './evidence.ts';

export interface WorktreePlan {
	/** 分支名（-b 新建；已存在分支时 git 会报错，如实回报）。 */
	branch: string;
	/** 副本根（git toplevel）。 */
	repo: string;
	/** worktree 存放根（缺省 <repo>/../wt-<slug>？——由调用方给：本项目约定
	 *  <枢纽>/worktrees/；无枢纽时退化 <repo>-worktrees/）。 */
	baseDir?: string;
}

export interface WorktreeResult {
	ok: boolean;
	/** 创建出的 worktree 绝对路径（ok 时）。 */
	path?: string;
	message?: string;
}

/** worktree 目录 slug：分支名清洗（/ → -）。 */
export function worktreeSlug(branch: string): string {
	return branch.replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "wt";
}

/** worktree 缺省存放根：repo 旁 <repo>-worktrees/（无枢纽约定时）。 */
export function defaultWorktreeBase(repo: string): string {
	return `${repo.replace(/[\\/]+$/, "")}-worktrees`;
}

/**
 * 机械建 worktree：git worktree add <base>/wt-<slug> -b <branch>；软链 node_modules；
 * 返回可作 cwd 的路径。失败如实报错（不猜测部分完成状态——worktree add 失败即无目录）。
 */
export async function buildWorktree(
	plan: WorktreePlan,
	git: GitRunner = execGit,
): Promise<WorktreeResult> {
	const base = plan.baseDir ?? defaultWorktreeBase(plan.repo);
	const path = join(base, `wt-${worktreeSlug(plan.branch)}`);
	if (existsSync(path)) {
		return { ok: false, message: `worktree path already exists: ${path}` };
	}
	try {
		mkdirSync(base, { recursive: true });
	} catch (err) {
		return { ok: false, message: `cannot create worktree base ${base}: ${err instanceof Error ? err.message : String(err)}` };
	}
	const res = await git(["worktree", "add", path, "-b", plan.branch], plan.repo);
	if (!res || res.code !== 0) {
		return { ok: false, message: `git worktree add failed (${plan.branch}): ${res?.stdout?.trim() || "git unavailable"}` };
	}
	// node_modules 软链（副本根有 node_modules 才链；缺失不阻塞）
	const nm = join(plan.repo, "node_modules");
	try {
		if (existsSync(nm)) symlinkSync(nm, join(path, "node_modules"), "dir");
	} catch {
		/* 软链失败不阻塞（新装依赖即可） */
	}
	return { ok: true, path };
}

/** 分支名对 worktree-plan 的合并语义（§2.6 与 branch 参数衔接）：worktree 声明优先，
 *  branch 参数缺省 = 分支名。 */
export function mergeWorktreeBranch(worktree: string | undefined, branch: string | undefined): string | undefined {
	if (worktree?.trim()) return worktree.trim();
	return branch?.trim() || undefined;
}

