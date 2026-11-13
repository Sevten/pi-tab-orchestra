/**
 * Session discovery: SessionManager.list wrapper producing compact
 * tool-friendly output (DESIGN.md §5 list_sessions).
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";

export interface SessionSummary {
	sessionId: string;
	file: string;
	name?: string;
	firstMessage: string;
	messageCount: number;
	modified: string;
}

function excerpt(text: string, max = 120): string {
	const single = text.replace(/\s+/g, " ").trim();
	if (single.length <= max) return single;
	return single.slice(0, max - 1) + "…";
}

export async function listSessions(
	projectPath: string,
): Promise<SessionSummary[]> {
	const infos = await SessionManager.list(projectPath);
	return infos
		.sort((a, b) => b.modified.getTime() - a.modified.getTime())
		.map((s) => ({
			sessionId: s.id,
			file: s.path,
			...(s.name ? { name: s.name } : {}),
			firstMessage: excerpt(s.firstMessage),
			messageCount: s.messageCount,
			modified: s.modified.toISOString(),
		}));
}

/** Resolve an adopt target: sessionId (from list_sessions) or raw file path. */
export async function resolveAdoptTarget(
	projectPath: string,
	sessionId: string,
): Promise<{ ok: true; file: string } | { ok: false; error: string }> {
	if (sessionId.startsWith("/") && sessionId.endsWith(".jsonl")) {
		return { ok: true, file: sessionId };
	}
	const sessions = await SessionManager.list(projectPath);
	const hit = sessions.find((s) => s.id === sessionId);
	if (!hit) {
		return {
			ok: false,
			error: `no session with id "${sessionId}" under ${projectPath}; call list_sessions first`,
		};
	}
	return { ok: true, file: hit.path };
}
