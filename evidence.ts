/**
 * Dispatch evidence (DESIGN-final §7 Phase 1): mechanical git facts recorded
 * at dispatch time (baseline) and attached to return mails. The report text
 * stays the tab agent's own narrative — evidence is machine-collected beside
 * it, never inside it, so the origin can spot-check claims cheaply.
 *
 * All git interaction goes through an injected runner (execGit in production,
 * fakes in tests). Every failure degrades to an honest null — never to a
 * guess.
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
/* Types                                                               */
/* ------------------------------------------------------------------ */

/** Git facts of the target project, recorded by the origin at dispatch time. */
export interface GitBaseline {
	head: string;
	/** Porcelain lines at dispatch time (empty = clean tree). */
	dirty: string[];
	at: string;
}

/** Machine-collected facts attached to a return mail. */
export interface Evidence {
	baseline: GitBaseline | null;
	head: string | null;
	/** Porcelain lines at report time; null = status unavailable. */
	dirty: string[] | null;
	/** `git diff --stat <baseline.head>` — committed+uncommitted change since
	 * dispatch; null = unavailable (no baseline or git failure), "" = none. */
	diffStat: string | null;
	at: string;
}

/* ------------------------------------------------------------------ */
/* Capture (origin side, dispatch ③.5)                                 */
/* ------------------------------------------------------------------ */

export async function captureBaseline(
	run: GitRunner,
	cwd: string,
	now: () => string = () => new Date().toISOString(),
): Promise<GitBaseline | null> {
	const head = parseHead((await run(["rev-parse", "HEAD"], cwd))?.stdout);
	if (!head) return null; // not a git repo / git unavailable — honest null
	const st = await run(["status", "--porcelain"], cwd);
	if (!st) return null; // head known but status failed: no false "clean"
	return { head, dirty: parseStatus(st.stdout), at: now() };
}

/* ------------------------------------------------------------------ */
/* Collect (tab side, at return time)                                  */
/* ------------------------------------------------------------------ */

export async function collectEvidence(
	run: GitRunner,
	cwd: string,
	baseline: GitBaseline | null,
	now: () => string = () => new Date().toISOString(),
): Promise<Evidence | null> {
	const head = parseHead((await run(["rev-parse", "HEAD"], cwd))?.stdout);
	if (!head && !baseline) return null; // non-git at both ends: no evidence
	const st = await run(["status", "--porcelain"], cwd);
	const diff = baseline
		? await run(["diff", "--stat", baseline.head], cwd)
		: null;
	return {
		baseline,
		head,
		dirty: st ? parseStatus(st.stdout) : null,
		diffStat: diff ? diff.stdout.trim() : null,
		at: now(),
	};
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
	const lines: string[] = [];
	if (ev.baseline) {
		const dirty = ev.baseline.dirty.length
			? `dirty ${ev.baseline.dirty.length} files`
			: "clean";
		lines.push(`baseline ${ev.baseline.head} at ${ev.baseline.at}, ${dirty}`);
	} else {
		lines.push("baseline: none recorded");
	}
	if (ev.head) {
		const dirty = ev.dirty
			? ev.dirty.length
				? `dirty ${ev.dirty.length} files`
				: "clean"
			: "status unavailable";
		lines.push(`head now ${ev.head}, ${dirty}`);
	} else {
		lines.push("head now: unavailable");
	}
	if (ev.diffStat === null) {
		lines.push("diff vs baseline: unavailable");
	} else if (ev.diffStat === "") {
		lines.push("diff vs baseline: none");
	} else {
		lines.push(`diff vs baseline:\n${ev.diffStat}`);
	}
	return lines.map((l) => `[evidence] ${l}`).join("\n");
}
