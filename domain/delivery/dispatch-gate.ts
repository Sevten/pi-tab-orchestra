/**
 * dispatch-gate — dispatch-side gates G1/G2/G3 (DSM design 2026-12-08,
 * section 3.1): everything decidable BEFORE dispatch, judged from REPO
 * FACTS ONLY. No holder concept, no idle probe, no tree probe of any
 * worker row. An unsatisfied gate leaves the delivery QUEUED - nothing is
 * created, nothing is written.
 *
 *   G1 same-repo concurrency: a live tab already works this repo (same
 *      lock key) without a declared branch/worktree isolation -> reject.
 *      (guard-20 semantics absorbed; "count live rows" - the old holder
 *      resolution / idle probing is retired wholesale.)
 *   G2 target workdir ready: the target cwd exists, is a git working
 *      copy, and (when a branch was declared) sits on that branch.
 *   G3 target tree clean: `git -C <TARGET cwd> status --porcelain`
 *      filtered to the TASK PATH SET is empty (untracked counts dirty).
 *      The TARGET cwd, never the PM's own tree - PM dirt is irrelevant
 *      because no gate inspects it (P17/dqfix structural cure).
 */

import { existsSync, realpathSync } from "node:fs";
import type { GitRunner } from "../evidence.ts";
import { execGit } from "../evidence.ts";

/** porcelain status parse (DSM local: dir-lock module retired with the queue). */
export function parseCleanStatus(stdout: string | undefined | null): string[] | null {
	if (stdout === null || stdout === undefined) return null;
	return stdout
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
}

/**
 * Lock-key resolution (guard-20/G1 face): realpath(git toplevel); non-git or
 * failed git -> realpath(cwd). One key per working copy; worktrees each get
 * their own key (natural isolation, no shared lock).
 */
export async function resolveLockKey(
	git: GitRunner,
	cwd: string,
	realpath: (p: string) => string = realpathSync,
): Promise<string> {
	try {
		const res = await git(["rev-parse", "--show-toplevel"], cwd);
		const top = (res?.stdout ?? "").trim();
		if (res && top) {
			try {
				return realpath(top);
			} catch {
				return top;
			}
		}
	} catch {
		/* fall through to realpath(cwd) */
	}
	try {
		return realpath(cwd);
	} catch {
		return cwd;
	}
}

/* ------------------------------------------------------------------ */
/* Task path set                                                       */
/* ------------------------------------------------------------------ */

/**
 * Task path set declared in the task book (G3 filter). Convention: lines
 * like `任务路径: a, b` or `Task paths: a, b` (comma/space separated),
 * multiple lines accumulate. Empty set = whole-tree cleanliness required.
 * Paths are matched prefix-wise against porcelain entries (normalized
 * separators); a path equal to "." or "" means the whole tree.
 */
export function parseTaskPathSet(text: string | undefined): string[] {
	if (!text) return [];
	const out: string[] = [];
	for (const line of text.split("\n")) {
		const m = /^\s*(?:任务路径|task paths?)\s*[:：]\s*(.+)$/i.exec(line);
		if (!m) continue;
		for (const raw of m[1].split(/[,，\s]+/)) {
			const p = raw.trim().replace(/[\\/]+$/, "");
			if (p && !out.includes(p)) out.push(p);
		}
	}
	return out;
}

/** Normalize a porcelain entry to a comparable path (strip status + quotes). */
function porcelainPath(entry: string): string {
	const body = entry.slice(3).trim();
	return body.startsWith('"') && body.endsWith('"') ? body.slice(1, -1) : body;
}

/**
 * Is this dirty entry inside the task path set? Empty set = matches all
 * (whole tree). A set entry of "." matches all as well.
 */
export function dirtyInPathSet(entry: string, pathSet: readonly string[]): boolean {
	if (pathSet.length === 0) return true;
	const p = porcelainPath(entry).replace(/[\\/]+$/, "");
	if (pathSet.includes(".")) return true;
	return pathSet.some((base) => p === base || p.startsWith(`${base}/`) || p.startsWith(`${base}\\`));
}

/* ------------------------------------------------------------------ */
/* Gate verdicts (pure over injected facts)                            */
/* ------------------------------------------------------------------ */

export type GateName = "G1" | "G2" | "G3";

export interface GateVerdict {
	gate: GateName;
	ok: boolean;
	/** Machine-readable reason for the board row / receipt. */
	reason?: string;
	/** Dirty porcelain entries inside the task path set (G3 fail). */
	dirtyFiles?: string[];
}

/** G1 input row: the minimal live-tab face (no holder resolution - keys are
 *  resolved from each row's own cwd, one git call per row, no probing of
 *  the row's runtime state). */
export interface GateRow {
	label?: string;
	project?: string;
	cwd?: string;
	/** Declared isolation (branch/worktree): a row that declared isolation on
	 *  the same repo does not trigger G1 for a NEW isolated dispatch target
	 *  (the new dispatch itself must declare isolation to pass - see
	 *  evaluateDispatchGates isolation param). */
	branch?: string;
}

export interface DispatchGateFacts {
	/** Target working directory (the dir the new process would run in). */
	targetCwd: string;
	/** Declared isolation for THIS dispatch (branch param / worktree). */
	isolation?: string;
	/** Task book text (task path set source). */
	briefing?: string;
	/** Live registry rows (only their cwd/project are read). */
	rows: readonly GateRow[];
	/** Injected git runner (tests stub; production = execGit). */
	git: GitRunner;
	/** Injected realpath (tests stub). */
	realpath?: (p: string) => string;
}

/**
 * G1: same-repo concurrency. Resolve the target lock key, then resolve each
 * live row's key from its own cwd; any row on the same key without THIS
 * dispatch declaring isolation blocks (guard-20 semantics: isolation
 * declaration required). Resolution failure of a row = the row does not
 * participate (fail-open; the primary guard stays explicit at spawn).
 */
export async function gateG1(f: DispatchGateFacts): Promise<GateVerdict> {
	const targetKey = await resolveLockKey(f.git, f.targetCwd, f.realpath);
	for (const r of f.rows) {
		const dir = (r.cwd ?? r.project ?? "").replace(/[\\/]+$/, "");
		if (!dir) continue;
		const key = await resolveLockKey(f.git, dir, f.realpath).catch(() => undefined);
		if (key !== targetKey) continue;
		if (f.isolation) continue; // this dispatch declared isolation: pass
		return {
			gate: "G1",
			ok: false,
			reason: `same repo already held by live tab ${r.label ?? "?"} (no isolation declared)`,
		};
	}
	return { gate: "G1", ok: true };
}

/**
 * G2: target workdir ready - exists, is a git working copy, and when a
 * branch was declared the target already sits on it (freshly created
 * worktrees satisfy this by construction).
 */
export async function gateG2(f: DispatchGateFacts): Promise<GateVerdict> {
	const dir = f.targetCwd.replace(/[\\/]+$/, "");
	try {
		if (!dir || !existsSync(dir)) {
			return { gate: "G2", ok: false, reason: "target cwd does not exist" };
		}
		const top = await f.git(["rev-parse", "--show-toplevel"], dir);
		const toplevel = (top?.stdout ?? "").trim();
		if (!top || !toplevel) {
			return { gate: "G2", ok: false, reason: "target cwd is not a git working copy" };
		}
		if (f.isolation) {
			const br = await f.git(["rev-parse", "--abbrev-ref", "HEAD"], dir);
			const current = (br?.stdout ?? "").trim();
			const want = f.isolation.trim();
			if (current && current !== want && current !== "HEAD") {
				return { gate: "G2", ok: false, reason: `target sits on branch "${current}", declared "${want}"` };
			}
		}
		return { gate: "G2", ok: true };
	} catch (err) {
		return { gate: "G2", ok: false, reason: `target cwd check failed: ${err instanceof Error ? err.message : String(err)}` };
	}
}

/**
 * G3: target tree clean within the task path set (untracked counts dirty -
 * settled 2026-12-08, unchanged). dirtyOk (force-admit) bypasses G3 ONLY,
 * with the bypass recorded by the caller's event (dirtyOk receipt).
 */
export async function gateG3(f: DispatchGateFacts, opts: { dirtyOk?: boolean } = {}): Promise<GateVerdict> {
	const dir = f.targetCwd.replace(/[\\/]+$/, "");
	try {
		const res = await f.git(["status", "--porcelain"], dir);
		const lines = parseCleanStatus(res?.stdout);
		if (lines === null) {
			return { gate: "G3", ok: false, reason: "target tree state undecidable (git status failed)" };
		}
		const pathSet = parseTaskPathSet(f.briefing);
		const dirty = lines.filter((l) => dirtyInPathSet(l, pathSet));
		if (dirty.length > 0) {
			if (opts.dirtyOk) return { gate: "G3", ok: true, dirtyFiles: dirty };
			return {
				gate: "G3",
				ok: false,
				reason: `target tree dirty ${dirty.length} file(s) in task path set`,
				dirtyFiles: dirty.slice(0, 10),
			};
		}
		return { gate: "G3", ok: true, dirtyFiles: [] };
	} catch (err) {
		return { gate: "G3", ok: false, reason: `target tree check failed: ${err instanceof Error ? err.message : String(err)}` };
	}
}

export interface DispatchGateResult {
	ok: boolean;
	/** First failing gate verdict (ok when all pass). */
	failed?: GateVerdict;
	/** All verdicts in evaluation order (audit face). */
	verdicts: GateVerdict[];
}

/**
 * Evaluate G1 -> G2 -> G3 in order; first failure short-circuits (the
 * delivery stays QUEUED with that gate's reason). No gate touches any
 * worker runtime state - repo facts only.
 */
export async function evaluateDispatchGates(
	f: DispatchGateFacts,
	opts: { dirtyOk?: boolean } = {},
): Promise<DispatchGateResult> {
	const verdicts: GateVerdict[] = [];
	for (const g of [gateG1, gateG2, (ff: DispatchGateFacts) => gateG3(ff, opts)]) {
		const v = await g(f);
		verdicts.push(v);
		if (!v.ok) return { ok: false, failed: v, verdicts };
	}
	return { ok: true, verdicts };
}

/** Receipt line for a gate-blocked spawn (stays QUEUED, nothing created). */
export function gateBlockedReceipt(id: string, v: GateVerdict, targetCwd: string): string {
	const dirty = v.dirtyFiles?.length ? `: ${v.dirtyFiles.join(", ")}` : "";
	return (
		`Queued as ${id} (spawn) — dispatch gate ${v.gate} not satisfied: ${v.reason}${dirty}. ` +
		`Target: ${targetCwd}. Nothing was created or written; the delivery stays QUEUED. ` +
		"The board tick re-evaluates repo facts each tick; pass dirtyOk to force-admit past G3 (recorded), " +
		"or cancel via tab_spawn queueId + cancel:true. Check the queue via tab_board."
	);
}

/** Realpath default re-export (single definition point for gate deps). */
export const gateRealpath = (p: string): string => {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
};

export { execGit };
