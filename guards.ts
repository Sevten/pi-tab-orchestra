/**
 * Pure guard functions (path validation, project markers, cooldown).
 * No I/O — directory entries are injected for testability.
 */

export const PROJECT_MARKERS = [
	".git",
	"AGENTS.md",
	"CLAUDE.md",
	"package.json",
	".pi",
] as const;

export interface PathCheckInput {
	path: string;
	/** True if the path exists and is a directory (checked by caller via fs). */
	existsAsDir: boolean;
	/** Names of entries directly inside the directory (checked by caller via fs). */
	dirEntries: string[];
	/** cwd of the current session; same-project switches skip cross-dir checks. */
	currentCwd: string;
}

export type PathCheckResult =
	| { ok: true; isSameProject: boolean }
	| { ok: false; error: string };

export function checkTargetPath(input: PathCheckInput): PathCheckResult {
	const { path, existsAsDir, dirEntries, currentCwd } = input;

	if (!path || typeof path !== "string") {
		return { ok: false, error: "path is required" };
	}

	const isAbsolute = path.startsWith("/");
	if (!isAbsolute) {
		return { ok: false, error: `path must be absolute: "${path}"` };
	}

	// Same-project switch (path omitted or equal to cwd) is always allowed.
	const normalized = path.replace(/\/+$/, "") || "/";
	const cwdNormalized = currentCwd.replace(/\/+$/, "") || "/";
	if (normalized === cwdNormalized) {
		return { ok: true, isSameProject: true };
	}

	if (!existsAsDir) {
		return {
			ok: false,
			error: `target does not exist or is not a directory: "${path}" (this extension never creates directories)`,
		};
	}

	const hasMarker = PROJECT_MARKERS.some((m) => dirEntries.includes(m));
	if (!hasMarker) {
		return {
			ok: false,
			error: `target does not look like a project (none of ${PROJECT_MARKERS.join(", ")} found): "${path}"`,
		};
	}

	return { ok: true, isSameProject: false };
}

/* ------------------------------------------------------------------ */
/* Cooldown: reject rapid A<->B round trips                           */
/* ------------------------------------------------------------------ */

export interface SwitchRecord {
	/** Ordered "from\nto" key. */
	pairKey: string;
	at: number;
}

export function pairKey(from: string, to: string): string {
	return `${from.replace(/\/+$/, "") || "/"}\n${to.replace(/\/+$/, "") || "/"}`;
}

/**
 * Returns true when the pending switch reverses a switch made within the
 * cooldown window (rapid A->B->A bouncing).
 */
export function isCoolingDown(
	from: string,
	to: string,
	history: SwitchRecord[],
	now: number,
	windowMs: number,
): boolean {
	const current = pairKey(from, to);
	const reverse = pairKey(to, from);
	return history.some(
		(h) =>
			(h.pairKey === reverse || h.pairKey === current) &&
			now - h.at < windowMs,
	);
}

/* ------------------------------------------------------------------ */
/* Report validation                                                   */
/* ------------------------------------------------------------------ */

/**
 * Weak structural check for the [RETURN REPORT | ...] skeleton.
 * Warns (does not block) — the model may reasonably compress one-off returns.
 */
export function reportIssues(report: string): string[] {
	const issues: string[] = [];
	if (!/^\s*\[RETURN REPORT \| (complete|blocked|needs-decision|cancelled|deviation)\]/.test(report)) {
		issues.push(
			"report should start with the skeleton header: [RETURN REPORT | complete | blocked | needs-decision | cancelled | deviation]",
		);
	}
	return issues;
}
