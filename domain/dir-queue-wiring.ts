/**
 * dir-queue-wiring — B 单：队列与工具/派遣管线的接线判定（spawn/message/steer）。
 *
 * 语义（规格 §二）：
 * - tab_spawn：目标锁键被活 tab 持有且不可放行 → 入队（工具立即返回回执）；
 *   可放行（无持有者 / 持有者空闲且干净）→ 直接派遣（不入队）。
 * - tab_steer：目标回合内 → 立即注入（真纠偏，不走队列）；目标空闲 → 排队
 *   （本质是派活）；目标空闲但同键另一 tab 回合内 → 一律排队。
 * - tab_message：同键另一 tab 回合内 → 排队（到其回合结束）；否则走既有下行面。
 * - worktree 双路径：路径一 tab_spawn(worktree) 机械建 worktree、隔离不入队；
 *   路径二 tab_spawn(queueId, worktree) 出队+建 worktree+立即 spawn；
 *   取消 tab_spawn(queueId, cancel)。
 *
 * 纯度：git/时钟/文件面注入；队列写盘经 dir-queue.ts。
 */
import { mkdirSync, symlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { GitRunner } from "./evidence.ts";
import { execGit } from "./evidence.ts";
import { resolveLockKey } from "./dir-lock.ts";
import {
	readQueue,
	writeQueue,
	enqueue,
	dequeue,
	nextQueueId,
	type QueueEntry,
	type QueuePayload,
	type QueueFile,
} from "./dir-queue.ts";
import { emitEvent } from "../core/events.ts";
import type { RegistryRowPhysicalKey } from "./registry.ts";

/** 被检 tab 的最小行面（registry reconcile 产物兼容子集）。 */
export interface LockableTab {
	/** Physical key re-exported from the Layer-1 door (gate 2 scan 2). */
	windowId: RegistryRowPhysicalKey;
	label?: string;
	sessionId?: string;
	project?: string;
	/** Actual process working directory (manifest leg 2): the lock key source
	 *  when present; attribution (project) is never a lock key (2.1).
	 *  PM/adhoc rows may carry no cwd - fall back to project. */
	cwd?: string;
}

/** 同键持有者判定输入。 */
export interface LockScanDeps {
	git?: GitRunner;
	realpath?: (p: string) => string;
	/** 锁键缓存（同一轮工具执行内避免重复 git 调用；可选）。 */
	cache?: Map<string, string>;
}

/**
 * THE single lock-key definition for a registry row (2026-12-08 dqfix unit):
 * resolve from the row's working directory (cwd ?? project) via resolveLockKey.
 * tabLockKey delegates here; the enqueue side (communication.ts) uses this too
 * - one system, one key (previously the enqueue side keyed off the attribution
 *   field, so the no-cwd PM row always matched and the worker never did).
 */
export async function lockKeyOfRow(row: LockableTab, deps?: LockScanDeps): Promise<string | undefined> {
	const dir = (row.cwd ?? row.project ?? "").replace(/[\\/]+$/, "");
	if (!dir) return undefined;
	return resolveLockKey(deps?.git ?? execGit, dir, deps?.realpath);
}

/**
 * Resolve a tab row's lock key from its WORKING DIRECTORY (design 2.1):
 * cwd when present, else fall back to project (PM/adhoc rows carry no cwd;
 * the attribution field is never a lock key by itself - only as the cwd
 * stand-in for rows that have none). Collision case closed 2026-12-08: the
 * old implementation keyed off project, so a worker in a worktree and the
 * PM in the main checkout (both attributed to the hub root) collided on one
 * key and livelocked (P12). Resolution failure (git unavailable etc.) ->
 * the row does not participate in same-key detection (fail-open: the
 * primary guard is the explicit same-key check at spawn).
 */
export async function tabLockKey(tab: LockableTab, deps?: LockScanDeps): Promise<string | undefined> {
	return lockKeyOfRow(tab, deps);
}

/**
 * 找同键活持有者（纯查询面）：返回第一个 project 锁键 === 目标锁键的活行。
 * （B3：worktree 各自一键 → 互不命中，天然放行。）
 */
export async function findSameKeyHolder(
	targetLockKey: string,
	tabs: LockableTab[],
	deps?: LockScanDeps,
): Promise<LockableTab | undefined> {
	for (const t of tabs) {
		const k = await tabLockKey(t, deps);
		if (k === targetLockKey) return t;
	}
	return undefined;
}

/* ------------------------------------------------------------------ */
/* 入队（spawn / message / steer 共用写盘+事件面）                      */
/* ------------------------------------------------------------------ */

export interface EnqueueOpts {
	lockKey: string;
	kind: QueuePayload["kind"];
	payload: QueuePayload;
	dispatcherSessionId?: string;
	dirtyOk?: boolean;
	/** 入队时已知的阻塞原因（回执/看板行用）。 */
	blockReason?: string;
	stateRoot?: string;
	now?: () => string;
}

/** 入队 + 事件留痕 + 返回回执数据（工具层格式化文案）。 */
export function enqueueFor(
	opts: EnqueueOpts,
): { entry: QueueEntry; position: number; aheadCount: number; headId?: string } {
	const q = readQueue(opts.stateRoot);
	const now = opts.now ?? (() => new Date().toISOString());
	const { entry, position, ahead } = enqueue(
		q,
		{
			lockKey: opts.lockKey,
			kind: opts.kind,
			payload: opts.payload,
			...(opts.dispatcherSessionId ? { dispatcherSessionId: opts.dispatcherSessionId } : {}),
			...(opts.dirtyOk ? { dirtyOk: true } : {}),
			...(opts.blockReason ? { blockReason: opts.blockReason } : {}),
			state: opts.blockReason ? "blocked" : "waiting",
		} as never,
		now(),
	);
	writeQueue(q, opts.stateRoot);
	emitEvent(
		{
			type: "system",
			subtype: "dir-queue",
			action: "enqueued",
			...(opts.dispatcherSessionId ? { sessionId: opts.dispatcherSessionId } : {}),
			queueId: entry.id,
			queueKind: opts.kind,
			lockKey: opts.lockKey,
			...(opts.dirtyOk ? { dirtyOk: true } : {}),
			by: "agent:dir-queue",
		},
		{ ...(opts.stateRoot ? { stateRoot: opts.stateRoot } : {}) },
	);
	return { entry, position, aheadCount: ahead.length, headId: ahead[0]?.id };
}

/** 回执文案（工具立即返回；位置/前序/原因）。 */
export function queueReceiptText(r: { entry: QueueEntry; position: number; aheadCount: number }, lockKey: string): string {
	const pos = r.position === 1 ? "队首" : `第 ${r.position} 位（前序 ${r.aheadCount} 单）`;
	return (
		`Queued as ${r.entry.id} (${r.entry.kind}) — same working directory is currently held; ` +
		`position: ${pos}; lock: ${lockKey}. ` +
		"The board tick will dispatch it mechanically when the holder is idle and its worktree is clean " +
		"(untracked files count as dirty; the holder going away releases immediately). " +
		"This tool returned immediately — no blocking. Re-check the queue via tab_board."
	);
}

/* ------------------------------------------------------------------ */
/* 出队 / 取消（worktree 双路径 + cancel 用）                           */
/* ------------------------------------------------------------------ */

/** Take an entry out of the queue (other entries untouched); not found -> undefined.
 *  Event face: every physical dequeue leaves a dir-queue event (evfix unit
 *  2026-12-08 F5: this was the only eventless physical dequeue path - P22 once
 *  vanished through it silently; cancel and worktree-escape are now attributable). */
export function takeQueued(queueId: string, stateRoot?: string): { queue: QueueFile; entry?: QueueEntry } {
	const q = readQueue(stateRoot);
	const entry = dequeue(q, queueId);
	if (entry) {
		writeQueue(q, stateRoot);
		emitEvent(
			{
				type: "system",
				subtype: "dir-queue",
				action: "taken",
				tab: entry.kind === "spawn" ? String((entry.payload as { plan?: { name?: string } }).plan?.name ?? entry.id) : (entry.payload as { tabRef?: string }).tabRef ?? entry.id,
				...(entry.dispatcherSessionId ? { sessionId: entry.dispatcherSessionId } : {}),
				queueId: entry.id,
				queueKind: entry.kind,
				lockKey: entry.lockKey,
				by: "agent:dir-queue",
			},
			{ ...(stateRoot ? { stateRoot } : {}) },
		);
	}
	return { queue: q, entry };
}

/** 队列是否存在该 id（cancel/改主意前的校验）。 */
export function hasQueued(queueId: string, stateRoot?: string): boolean {
	return readQueue(stateRoot).entries.some((e) => e.id === queueId);
}

/* ------------------------------------------------------------------ */
/* worktree 机械面（§2.6）                                             */
/* ------------------------------------------------------------------ */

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

/** 下一队号预览（改主意路径回执用；不消费号）。 */
export function peekNextId(stateRoot?: string): string {
	return nextQueueId(readQueue(stateRoot));
}
