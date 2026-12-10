/**
 * short-id — F1 (forensic 2026-12-09): unique-prefix resolution for session ids.
 *
 * A caller may pass an 8+ character prefix of a full session id. Resolution
 * rules: exact full-id match wins; otherwise prefix matching requires
 * ① length ≥ 8, ② exactly one hit. Ambiguous (many hits) and zero hits are
 * explicit errors — never a guess. Pure; consumers: history-lineage row
 * matching, history-resolve file lookup, tab_ack addressing.
 */

/** Minimum unique-prefix length (forensic F1: the PM passed 8-char prefixes). */
export const SHORT_ID_MIN = 8;

export type ShortIdResolution =
	| { ok: true; fullId: string }
	| { ok: false; error: string };

/**
 * Resolve a (possibly short) session id against a pool of full ids.
 * `pool` = candidate full session ids (registry rows / event log / sessions root).
 */
export function resolveShortSessionId(passed: string, pool: readonly string[]): ShortIdResolution {
	const id = passed.trim();
	if (!id) return { ok: false, error: "empty session id" };
	if (pool.includes(id)) return { ok: true, fullId: id };
	if (id.length < SHORT_ID_MIN) {
		return {
			ok: false,
			error: `session id "${id}" is shorter than ${SHORT_ID_MIN} characters and not a full id — pass the full id or a unique prefix of at least ${SHORT_ID_MIN} characters.`,
		};
	}
	const hits = pool.filter((c) => c.startsWith(id));
	if (hits.length === 1) return { ok: true, fullId: hits[0]! };
	if (hits.length > 1) {
		return {
			ok: false,
			error: `session id prefix "${id}" is ambiguous (${hits.length} matches) — pass a longer prefix or the full id.`,
		};
	}
	return { ok: false, error: `no session id matches "${id}" (full ids and unique prefixes of ≥${SHORT_ID_MIN} characters only).` };
}

/**
 * Expand a passed id to full ids for file-suffix matching: returns every full
 * id in `pool` that the passed value denotes (exact match, or unique prefix).
 * Used where the caller needs ALL candidate ids, not one resolution.
 */
export function expandSessionIdCandidates(passed: string, pool: readonly string[]): string[] {
	const id = passed.trim();
	if (!id) return [];
	if (pool.includes(id)) return [id];
	if (id.length < SHORT_ID_MIN) return [];
	return pool.filter((c) => c.startsWith(id));
}
