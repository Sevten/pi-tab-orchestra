/**
 * report-target — report recipient resolution for dispatched tabs (pull-mode leg B).
 *
 * A worker no longer pushes reports: the manager pulls from the session file.
 * The only remaining recipient question is "who is this tab's report target"
 * (watchdog alerts, error mail, urgent wake). The answer is a registry row
 * field written at dispatch time and inherited through the dispatch chain
 * (A spawns B -> B.reportTarget = A.sessionId). When the field is absent
 * (auto-adopted external sessions) the fallback is the project's current PM
 * row. There is no origin concept: origin retired on 2026-12-02.
 */

import { projectOf } from "./project-manifest.ts";
import { sameRepo, type SameRepoDeps } from "./repo-identity.ts";

export interface ReportTargetRow {
	project?: string;
	sessionId?: string;
	/** Physical/session file field used to derive a session id when absent. */
	sessionFile?: string;
	role?: "pm" | "worker";
	releasedAt?: string;
	/** Dispatch-time recipient (dispatcher session id). */
	reportTarget?: string;
}

/**
 * Project -> current PM session id (unreleased role=pm row).
 * Declared identity equality is the primary rule; undeclared hubs fall back
 * to sameRepo (gate-1 whitelist, old hubs keep today's routing).
 */
export function pmSessionIdForProject(
	rows: readonly ReportTargetRow[],
	project: string | undefined,
	deps?: SameRepoDeps,
): string | null {
	if (!project) return null;
	const workerId = projectOf(project);
	const pm = rows.find((t) => {
		if (t.role !== "pm" || t.releasedAt || !t.project) return false;
		if (workerId !== undefined && projectOf(t.project) === workerId) return true;
		// gate-1 whitelist: undeclared hubs keep today's sameRepo routing.
		return workerId === undefined && sameRepo(t.project, project, deps);
	});
	return pm?.sessionId ?? null;
}

/**
 * Report recipient for a row: its dispatch-time reportTarget when present,
 * otherwise the project's current PM. Fail-closed (null) when neither exists.
 */
export function reportTargetOf(
	row: ReportTargetRow | null | undefined,
	rows: readonly ReportTargetRow[],
	deps?: SameRepoDeps,
): string | null {
	if (!row) return null;
	const explicit = row.reportTarget?.trim();
	if (explicit) return explicit;
	return pmSessionIdForProject(rows, row.project, deps);
}
