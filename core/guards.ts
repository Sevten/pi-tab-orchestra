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
	/** physical tmux key (internal; not consumed by the guards) */
	tmuxWindowId?: string;
	/** registry identity keys (consumption-layer comparisons use these). */
	tabId?: string;
	sessionId?: string;
	label?: string;
	project?: string;
	/** 已回执/自退的 tab 不再计持有（存活 ∧ running 相位，2026-11-08）。 */
	releasedAt?: string;
	/** 角色标记·单字段（角色单字段化）：pm=项目管家；缺省=worker。 */
	role?: "pm" | "worker";
}

/** 路径归一（去尾斜杠）后比对；机械判定，零 LLM。 */
function sameDir(a: string, b: string): boolean {
	return (a.replace(/\/+$/, "") || "/") === (b.replace(/\/+$/, "") || "/");
}

/**
 * 哪个存活 tab 是目标项目的活管家角色（ROLE-SINGLE-PM 拍板①，2026-11-16）：
 * 按 project 目录判定，role=pm ∧ 未 released。角色唯一硬拒据此判定；与
 * projectHolder（写权隔离）正交——branch 隔离写权，不隔离「谁是管家」。
 */
export function pmRoleHolder(tabs: HolderLike[], targetCwd: string): HolderLike | undefined {
	// 角色单字段化：单字段 role 现势（pm=管家；缺省 worker 不凭空升为管家）。
	return tabs.find(
		(t) =>
			typeof t.project === "string" &&
			sameDir(t.project, targetCwd) &&
			!t.releasedAt &&
			t.role === "pm",
	);
}

/**
 * 哪个存活 tab 正持有目标项目仓（按 project 目录判定）。dispatch 前检查：
 * 命中且无显式 branch/worktree 声明 → 拒绝（两个 tab 同改一个仓是真实事故面）。
 * 相位修正（2026-11-08 校准）：持有 = 存活 ∧ 未交付——已回执（return_project）
 * 或自退（tombstone，releasedAt 置位）的 tab 不再在写，不再阻挡新派遣。
 */
/**
 * 护栏 20 收窄（2026-11-17 实测盲区修复，纯函数）：供给目标为 PM 角色且同仓持有者
 * 是活工人（role=worker）→ 放行共存（PM 不写码，无写写冲突）。新不变式：同仓 =
 * 至多 1 个 PM + N 个工人。持有者无 role 标记（老记录/手动窗）按现行为拒（向后
 * 兼容）；工人×工人维持互斥（单写者不变量不削弱）。
 */
export function pmWorkerCoexistAllowed(
	holder: { role?: "pm" | "worker" },
	targetRole: "pm" | "worker",
): boolean {
	// 角色单字段化：被降为工人（role:"worker"）的老管家按工人放行 PM 共存。
	return targetRole === "pm" && holder.role === "worker";
}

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
