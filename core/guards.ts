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
/* 同仓并发防护（护栏 20，DESIGN §3.3.5-20 / §7 Phase 7）              */
/* ------------------------------------------------------------------ */

export interface HolderLike {
	windowId: string;
	label?: string;
	project?: string;
	/** 已回执/自退的 tab 不再计持有（存活 ∧ running 相位，2026-11-08）。 */
	releasedAt?: string;
	/** 席位标记（SEAT-SINGLE-PM）：老记录无此字段视为普通会话。 */
	seat?: "pm" | "worker";
}

/** 路径归一（去尾斜杠）后比对；机械判定，零 LLM。 */
function sameDir(a: string, b: string): boolean {
	return (a.replace(/\/+$/, "") || "/") === (b.replace(/\/+$/, "") || "/");
}

/**
 * 哪个存活 tab 是目标项目的活管家席位（SEAT-SINGLE-PM 拍板①，2026-11-16）：
 * 按 project 目录判定，seat=pm ∧ 未 released。席位唯一硬拒据此判定；与
 * projectHolder（写权隔离）正交——branch 隔离写权，不隔离「谁是管家」。
 */
export function pmSeatHolder(tabs: HolderLike[], targetCwd: string): HolderLike | undefined {
	return tabs.find(
		(t) => typeof t.project === "string" && sameDir(t.project, targetCwd) && !t.releasedAt && t.seat === "pm",
	);
}

/**
 * 哪个存活 tab 正持有目标项目仓（按 project 目录判定）。dispatch 前检查：
 * 命中且无显式 branch/worktree 声明 → 拒绝（两个 tab 同改一个仓是真实事故面）。
 * 相位修正（2026-11-08 校准）：持有 = 存活 ∧ 未交付——已回执（return_project）
 * 或自退（tombstone，releasedAt 置位）的 tab 不再在写，不再阻挡新派遣。
 */
export function projectHolder(tabs: HolderLike[], targetCwd: string): HolderLike | undefined {
	return tabs.find(
		(t) =>
			typeof t.project === "string" &&
		sameDir(t.project, targetCwd) &&
		!t.releasedAt,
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
