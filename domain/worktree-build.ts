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
	/** Branch name (created with -b; git errors on an existing branch - reported verbatim). */
	branch: string;
	/** Repo root (git toplevel). */
	repo: string;
	/** Worktree storage root (default supplied by the caller: this project uses
	 *  <hub>/worktrees/; without a hub it degrades to <repo>-worktrees/). */
	baseDir?: string;
}

export interface WorktreeResult {
	ok: boolean;
	/** Absolute path of the created worktree (present when ok). */
	path?: string;
	message?: string;
}

/** Worktree dir slug: sanitized branch name (/ -> -). */
export function worktreeSlug(branch: string): string {
	return branch.replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "wt";
}

/** Default worktree base: <repo>-worktrees/ next to the repo (no hub convention). */
export function defaultWorktreeBase(repo: string): string {
	return `${repo.replace(/[\\/]+$/, "")}-worktrees`;
}

/**
 * Mechanically create a worktree: git worktree add <base>/wt-<slug> -b <branch>;
 * symlink node_modules; return a path usable as cwd. Failures are reported verbatim
 * (no guessing of partial states - a failed worktree add leaves no dir).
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
	// node_modules symlink (only when the repo root has one; absence never blocks)
	const nm = join(plan.repo, "node_modules");
	try {
		if (existsSync(nm)) symlinkSync(nm, join(path, "node_modules"), "dir");
	} catch {
		/* symlink failure never blocks (fresh install works) */
	}
	return { ok: true, path };
}

/** Branch-name merge semantics for the worktree plan: a worktree declaration wins;
 *  an absent branch param defaults the branch name. */
export function mergeWorktreeBranch(worktree: string | undefined, branch: string | undefined): string | undefined {
	if (worktree?.trim()) return worktree.trim();
	return branch?.trim() || undefined;
}

