/**
 * Dispatch evidence (DESIGN-final §7 Phase 1, human-style revision):
 * mechanical git facts only, through natural channels —
 *
 *   handoff: the briefing carries a repo-state line (visible to the tab);
 *   return:  the tab-side extension attaches the return-time git state to
 *            the mail (report narrative stays the tab agent's own text);
 *   what changed in between: git itself (commits self-attribute; the
 *            contract asks for git diff --stat when work is uncommitted).
 *
 * No hidden ledger: nothing is recorded at dispatch for later diffing —
 * the origin trusts git and spot-checks by running git itself when in doubt.
 *
 * All git interaction goes through an injected runner (execGit in production,
 * fakes in tests). Every failure degrades to an honest null — never a guess.
 */

import { execFile } from "node:child_process";

/** Runs `git -C <cwd> <args>`; null = command failed (non-repo, no git, timeout). */
export type GitRunner = (
	args: string[],
	cwd: string,
) => Promise<{ code: number; stdout: string } | null>;

export const execGit: GitRunner = (args, cwd) =>
	new Promise((resolve) => {
		execFile(
			"git",
			["-C", cwd, ...args],
			{ timeout: 5000, maxBuffer: 1 << 20 },
			(err, stdout) => {
				// Any failure (non-zero exit, missing git, timeout) → null.
				resolve(err ? null : { code: 0, stdout: String(stdout ?? "") });
			},
		);
	});

/* ------------------------------------------------------------------ */
/* Parsers (pure)                                                      */
/* ------------------------------------------------------------------ */

/** A commit hash line, or null for anything else (errors, branch names…). */
export function parseHead(stdout: string | undefined | null): string | null {
	const t = (stdout ?? "").trim();
	return /^[0-9a-f]{7,40}$/i.test(t) ? t : null;
}

/** Porcelain status lines, trimmed; empty input → []. */
export function parseStatus(stdout: string | undefined | null): string[] {
	return (stdout ?? "")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Handoff state (origin side, rendered into the briefing)             */
/* ------------------------------------------------------------------ */

export interface RepoState {
	head: string;
	/** Porcelain lines at handoff (empty = clean tree). */
	dirty: string[];
}

export async function captureRepoState(
	run: GitRunner,
	cwd: string,
): Promise<RepoState | null> {
	const head = parseHead((await run(["rev-parse", "HEAD"], cwd))?.stdout);
	if (!head) return null; // not a git repo / git unavailable — no line
	const st = await run(["status", "--porcelain"], cwd);
	if (!st) return null; // head known but status failed: no false "clean"
	return { head, dirty: parseStatus(st.stdout) };
}

/* ------------------------------------------------------------------ */
/* Return-time evidence (tab side, attached to the mail)               */
/* ------------------------------------------------------------------ */

/** Machine-collected git facts at report time. */
export interface Evidence {
	head: string | null;
	/** Porcelain lines at report time; null = status unavailable. */
	dirty: string[] | null;
	at: string;
}

export async function collectEvidence(
	run: GitRunner,
	cwd: string,
	now: () => string = () => new Date().toISOString(),
): Promise<Evidence | null> {
	const head = parseHead((await run(["rev-parse", "HEAD"], cwd))?.stdout);
	if (!head) return null; // non-git project at report time
	const st = await run(["status", "--porcelain"], cwd);
	return { head, dirty: st ? parseStatus(st.stdout) : null, at: now() };
}

/* ------------------------------------------------------------------ */
/* Rendering (origin side, injected with the report)                   */
/* ------------------------------------------------------------------ */

/**
 * Format an evidence block for the injected report text. `null` (non-git
 * project) renders an explicit "none" note — absence of evidence is stated,
 * not silent.
 */
export function formatEvidence(ev: Evidence | null): string {
	if (!ev) {
		return "[evidence] none — project is not a git repository (or git was unavailable) at report time";
	}
	const dirty = ev.dirty
		? ev.dirty.length
			? `dirty ${ev.dirty.length} files`
			: "clean"
		: "status unavailable";
	return `[evidence] head now ${ev.head}, ${dirty}`;
}
