/**
 * unattended-per-project (user decision 2026-12-11): the idle-wake switch is
 * per project, not one boolean for the whole extension. Key = the calling
 * session's registry row `project` (cwd fallback only for row-less sessions).
 *
 * Storage: ONE map file `<state-root>/unattended-projects.json`
 *   {"projects": { "<project>": {"unattended": boolean, "updatedAt": ISO, "by": string} }}
 * Why a map file instead of one file per project: the key is an absolute
 * project path which needs encoding for a filesystem name; a single map file
 * keeps keys verbatim, makes atomic writes trivial (tmp+rename of one file),
 * and keeps the cross-process mtime-reload protocol identical to the retired
 * global file (one stat per refresh).
 *
 * Semantics per project (unchanged from the retired global switch):
 * on = inject idle board pushes when silent >= threshold and changed;
 * off = never inject. Zero compat: the old single `unattended.json` is no
 * longer read; no migration. Default when a project has no entry:
 * `PI_PPS_UNATTENDED=1` gives the first default (signed `env-init`), else off.
 * Read errors fail safe to off with a trace event.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "./dispositions.ts";
import { emitEvent } from "../core/events.ts";

/** Env var name: first-run default for projects without a stored entry (=1 -> on). */
export const UNATTENDED_ENV_VAR = "PI_PPS_UNATTENDED";

/** Map file name under the state root. */
export const UNATTENDED_MAP_FILE_NAME = "unattended-projects.json";

/** Per-project stored state (same shape fields as the retired global file plus `project`). */
export interface UnattendedState {
	unattended: boolean;
	/** Last write time (ISO). */
	updatedAt: string;
	/** Signature: user:/unattended | env-init | default | disk-reload. */
	by: string;
	/** Owning project (the map key, mirrored into the entry for traceability). */
	project: string;
}

/** Per-project map shape. */
export interface UnattendedProjectMap {
	projects: Record<string, UnattendedState>;
}

/** Signature for /unattended command writes. */
const BY_USER = "user:/unattended";

/** Per-project runtime cache: mtime keyed to the map file, value = parsed map. */
let mapCache: Record<string, UnattendedState> = {};
/** Last load mtime (ms); undefined = no file at last load / never loaded. */
let lastMtime: number | undefined;

/** Map file absolute path (root defaults to resolveStateRoot; tests inject). */
export function unattendedMapFilePath(root = resolveStateRoot()): string {
	return join(root, UNATTENDED_MAP_FILE_NAME);
}

/**
 * Read the whole map file. Missing -> undefined; broken JSON / bad shape ->
 * fail-safe undefined (consumers treat as off) with a trace.
 */
export function readUnattendedMap(root = resolveStateRoot()): UnattendedProjectMap | undefined {
	try {
		const p = unattendedMapFilePath(root);
		if (!existsSync(p)) return undefined;
		const raw = JSON.parse(readFileSync(p, "utf8")) as { projects?: unknown };
		if (!raw.projects || typeof raw.projects !== "object" || Array.isArray(raw.projects)) return undefined;
		const out: Record<string, UnattendedState> = {};
		for (const [k, v] of Object.entries(raw.projects as Record<string, unknown>)) {
			if (!v || typeof v !== "object") continue;
			const e = v as { unattended?: unknown; updatedAt?: unknown; by?: unknown; project?: unknown };
			if (typeof e.unattended !== "boolean") continue;
			out[k] = {
				unattended: e.unattended,
				updatedAt: typeof e.updatedAt === "string" ? e.updatedAt : "",
				by: typeof e.by === "string" ? e.by : "unknown",
				project: typeof e.project === "string" ? e.project : k,
			};
		}
		return { projects: out };
	} catch (e) {
		trace("read-error", `fail-safe off: ${e instanceof Error ? e.message : String(e)}`, "", root);
		return undefined;
	}
}

/** Write the whole map (atomic: tmp+rename; root dir created if missing). Throws on failure. */
export function writeUnattendedMap(map: UnattendedProjectMap, root = resolveStateRoot()): void {
	mkdirSync(root, { recursive: true });
	const p = unattendedMapFilePath(root);
	const tmp = `${p}.tmp.${process.pid}`;
	writeFileSync(tmp, JSON.stringify(map) + "\n");
	renameSync(tmp, p);
}

/** Trace (trace failure never affects the switch). */
function trace(by: string, note: string, project: string, root: string): void {
	try {
		emitEvent(
			{ type: "system", subtype: "unattended-set", by, note: project ? `[${project}] ${note}` : note },
			{ stateRoot: root },
		);
	} catch { /* trace failure does not affect the switch */ }
}

/** Merge one project entry into the cached map and persist it. Internal single write path. */
function putEntry(state: UnattendedState, root: string): void {
	const map = readUnattendedMap(root) ?? { projects: {} };
	map.projects[state.project] = state;
	try {
		writeUnattendedMap(map, root);
		lastMtime = statMtime(unattendedMapFilePath(root));
	} catch (e) {
		lastMtime = undefined; // next refresh retries the read
		trace("write-error", `persist failed (${e instanceof Error ? e.message : String(e)}); in-memory ${state.unattended ? "on" : "off"}`, state.project, root);
	}
	mapCache = map.projects;
}

function statMtime(p: string): number | undefined {
	try {
		return statSync(p).mtimeMs;
	} catch {
		return undefined;
	}
}

/** Cached value for one project (default off). */
function cachedState(project: string): UnattendedState | undefined {
	return mapCache[project];
}

/**
 * Runtime switch for the current project (/unattended entry): cache + disk
 * updated together plus a system(unattended-set) trace. Persist failure keeps
 * the in-memory value (no flip-back within this process) and traces write-error.
 */
export function setUnattendedForProject(v: boolean, project: string, by = BY_USER, root = resolveStateRoot()): void {
	const state: UnattendedState = { unattended: v, updatedAt: new Date().toISOString(), by, project };
	putEntry(state, root);
	trace(by, v ? "on" : "off", project, root);
}

/**
 * Startup init (session_start and module load): disk is the source of truth
 * for every project present in the map. When the map file is missing entirely,
 * the FIRST default for this process's own project comes from env
 * (PI_PPS_UNATTENDED=1 -> on, signed env-init; otherwise off, signed default).
 * Read failure fails safe to off with a trace.
 */
export function initUnattendedFromEnv(
	project: string,
	env: Record<string, string | undefined> = process.env,
	root = resolveStateRoot(),
): void {
	const p = unattendedMapFilePath(root);
	const m = statMtime(p);
	const map = readUnattendedMap(root);
	if (map) {
		mapCache = map.projects;
		lastMtime = m;
		const own = mapCache[project];
		if (own) trace(own.by, `init-from-file: ${own.unattended ? "on" : "off"}`, project, root);
		return;
	}
	// No map file at all: seed the caller's own project from env (first default).
	const envOn = (env[UNATTENDED_ENV_VAR] ?? "").trim() === "1";
	const by = envOn ? "env-init" : "default";
	mapCache = {};
	lastMtime = undefined;
	const state: UnattendedState = { unattended: envOn, updatedAt: new Date().toISOString(), by, project };
	putEntry(state, root);
	trace(by, `init-missing-file: ${envOn ? "on" : "off"}`, project, root);
}

/** Load the map into cache; returns true when the file changed since last load. */
function applyLoaded(m: number | undefined, root: string): boolean {
	const map = readUnattendedMap(root);
	if (!map) return false;
	const prev = mapCache;
	mapCache = map.projects;
	lastMtime = m;
	// Cross-process trace: one line per project whose value changed.
	for (const [k, e] of Object.entries(mapCache)) {
		const before = prev[k];
		if (before && before.unattended !== e.unattended) {
			trace("disk-reload", `cross-process: ${e.unattended ? "on" : "off"} (by ${e.by})`, k, root);
		}
	}
	return true;
}

/**
 * Tick low-frequency reread (one stat per tick): reload the in-memory cache
 * only when the map file mtime changed (or the file disappeared) — another
 * process's /unattended write becomes visible within one tick. The injection
 * decision path (isUnattendedForProject) does zero extra IO. A disappeared
 * file fails closed: all projects revert to off, traced once.
 */
export function refreshUnattendedFromDisk(root = resolveStateRoot()): void {
	const m = statMtime(unattendedMapFilePath(root));
	if (m !== undefined && lastMtime !== undefined && m === lastMtime) return; // unchanged: zero cost
	if (m !== undefined) {
		applyLoaded(m, root);
		return;
	}
	// File disappeared (hand-deleted / write window): fail closed.
	if (lastMtime !== undefined && Object.keys(mapCache).length > 0) {
		mapCache = {};
		lastMtime = undefined;
		trace("missing-file", "map file disappeared; fail-closed off", "", root);
	} else {
		lastMtime = undefined;
	}
}

/**
 * Current unattended flag for one project (idle-wake gate reads this; cached,
 * zero IO). Unknown project -> off.
 */
export function isUnattendedForProject(project: string): boolean {
	return mapCache[project]?.unattended ?? false;
}

/** Stored signature for one project (no-argument command display; "" = no entry). */
export function unattendedSourceForProject(project: string): string {
	return mapCache[project]?.by ?? "";
}

/** Test reset: memory back to default empty + delete the map file. */
export function resetUnattendedForTest(root = resolveStateRoot()): void {
	resetUnattendedMemoryForTest();
	try {
		unlinkSync(unattendedMapFilePath(root));
	} catch { /* absent is the goal state */ }
}

/** Test reset, memory only (simulates a fresh process on the same disk). */
export function resetUnattendedMemoryForTest(): void {
	mapCache = {};
	lastMtime = undefined;
}
