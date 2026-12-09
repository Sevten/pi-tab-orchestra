/**
 * gc-snapshots — snapshot GC wiring (U1 rewrite, DESIGN-DELIVERY-LOOP §4.7).
 *
 * One rule: a ctl snapshot moves to trash iff its (pid, startedTicks) is dead
 * per the four-step check (planSnapshotGc). Nothing else. Living owners are
 * untouchable by construction (a live process's snapshot always verifies);
 * no tmux call, no freshness judgment anywhere in this module.
 * - move-to-trash (board/.trash/<stamp>/ + manifest.jsonl), never unlink -
 *   reversible, harmless;
 * - every GC action appends one snapshot-gc event (cheap audit);
 * - default dry-run; confirm=true moves files. Idempotent.
 * - One runner: the PM-role ticker (maybeAutoGcSnapshots gates on the PM
 *   pinned role); the per-tab automatic GC is retired. Manual entry:
 *   /tab-board --gc-snapshots [--confirm].
 */
import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { STATE_ROOT, STATE_ROOT_ENV_VAR, ctlDir } from "../domain/snapshot.ts";
import { emitEvent } from "../core/events.ts";
import {
	planSnapshotGc,
	type FreshContext,
	type SnapshotGcCandidate,
	type SnapshotGcFile,
	type SnapshotGcSkip,
} from "../domain/reconcile-core.ts";
import { rowSessionIdOf } from "../domain/window-ownership.ts";

/** 台账目录覆盖（与 board.ts BOARD_DIR_ENV_VAR 同值；避免环 import 在此复述）。 */
const BOARD_DIR_OVERRIDE = "PI_TAB_ORCHESTRA_BOARD_DIR";

function boardDir(): string {
	return process.env[BOARD_DIR_OVERRIDE] || join(STATE_ROOT, "board");
}

function ctlDirNow(): string {
	return ctlDir(process.env[STATE_ROOT_ENV_VAR]?.trim() || STATE_ROOT);
}

export interface GcSnapshotsResult {
	/** 将清理（dry-run）或已清理（confirm）的快照文件。 */
	candidates: SnapshotGcCandidate[];
	/** 跳过的文件及理由。 */
	skipped: SnapshotGcSkip[];
	/** 本轮是否实际搬盘。 */
	written: boolean;
	/** trash 落位目录（confirm 且有候选时才有）。 */
	trashDir?: string;
	/** The whole round was skipped (context unavailable etc.); nothing was read or written. */
	skippedRound?: string;
}

/**
 * Scan all ledger <sessionId>.json files and collect every sessionId seen (any phase).
 * Sessions present in any ledger never enter the GC candidates - ledger rows belong to the ledger GC; no boundary crossing.
 */
function ledgerSessionsIn(dir: string): Set<string> {
	const out = new Set<string>();
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json") || name.startsWith(".")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as { tabs?: Record<string, unknown> };
			const tabs = parsed?.tabs && typeof parsed.tabs === "object" ? parsed.tabs : null;
			if (tabs)
				for (const rec of Object.values(tabs))
					if (rec && typeof rec === "object") {
						const sid = rowSessionIdOf(rec as { sessionId?: string; sessionFile?: string });
						if (sid) out.add(sid);
					}
		} catch {
			/* bad ledger file: skip */
		}
	}
	return out;
}

/** Scan ctl snapshot files (label only; freshness is not a GC criterion). */
function scanSnapshotFiles(): SnapshotGcFile[] {
	const ctl = ctlDirNow();
	const out: SnapshotGcFile[] = [];
	if (!existsSync(ctl)) return out;
	for (const name of readdirSync(ctl)) {
		if (!name.endsWith(".status.json")) continue;
		try {
			const path = join(ctl, name);
			const st = statSync(path);
			// Snapshot file name = <sessionId>.status.json (mechanical fact)
			const sessionId = name.slice(0, -".status.json".length);
			let label: string | undefined;
			try {
				const parsed = JSON.parse(readFileSync(path, "utf8")) as { label?: unknown };
				if (typeof parsed?.label === "string") label = parsed.label;
			} catch {
				/* corrupt snapshot: name only */
			}
			out.push({ name, sessionId, ...(label ? { label } : {}), mtimeMs: st.mtimeMs });
		} catch {
			/* race delete: skip */
		}
	}
	return out;
}

/** Trash dir name: a timestamp (the directory IS the time record), e.g. 2026-11-09T02-00-00-000Z. */
function trashStamp(now = new Date()): string {
	return now.toISOString().replace(/:/g, "-");
}

/** Audit trail: one event per GC action (cheap, same discipline as every other action). */
function emitGcEvent(sessionId: string, pid: number | undefined, reason: string): void {
	try {
		emitEvent(
			{ type: "system", subtype: "snapshot-gc", sessionId, ...(typeof pid === "number" ? { pid } : {}), reason, by: "snapshot-gc" },
			{},
		);
	} catch {
		/* event face unavailable: the move itself is already logged */
	}
}

/**
 * One snapshot GC round (U1 rewrite, DESIGN section 4.7 one rule): a snapshot whose (pid, startedTicks)
 * is dead (four-step check) moves to trash; live ones are untouched. No tmux call, no freshness
 * judgment - mis-killing is impossible by construction (a live process's snapshot always verifies).
 * No step ever throws.
 */
export async function gcOrphanSnapshots(opts?: {
	confirm?: boolean;
	boardDir?: string;
	registryFile?: string;
	/** Test injection: override the judgment root (where snapshots and proc declarations live). */
	stateRoot?: string;
	/** Test injection: override the /proc root (a synthetic process table). */
	procRoot?: string;
	/** Retired parameter (pre-U1 signature compat; no longer consumed). */
	aliveWindowIds?: Set<string>;
	/** Retired parameter (pre-U1 signature compat; no longer consumed). */
	fresh?: FreshContext;
	/** Retired parameter (pre-U1 signature compat; no longer consumed). */
	maxAgeMs?: number;
	/** 测试注入：覆盖 now（trash 时间戳）。 */
	now?: Date;
	log?: (msg: string) => void;
}): Promise<GcSnapshotsResult> {
	const log = opts?.log ?? (() => {});
	void opts?.aliveWindowIds;
	void opts?.fresh;
	void opts?.maxAgeMs;
	const files = scanSnapshotFiles();
	const stateRoot = opts?.stateRoot ?? (process.env[STATE_ROOT_ENV_VAR]?.trim() || STATE_ROOT);
	const plan = planSnapshotGc(files, ledgerSessionsIn(opts?.boardDir ?? boardDir()), { available: true, stateRoot, ...(opts?.procRoot ? { procRoot: opts.procRoot } : {}) });
	const result: GcSnapshotsResult = { candidates: plan.candidates, skipped: plan.skipped, written: false };
	if (!opts?.confirm || plan.candidates.length === 0) return result;
	// confirm: move into trash (board/.trash/<stamp>/); the manifest records destinations + one event per action
	const stamp = trashStamp(opts?.now);
	const trashDir = join(opts?.boardDir ?? boardDir(), ".trash", stamp);
	mkdirSync(trashDir, { recursive: true });
	const ctl = ctlDirNow();
	const at = (opts?.now ?? new Date()).toISOString();
	for (const c of plan.candidates) {
		try {
			const from = join(ctl, c.file);
			const to = join(trashDir, c.file);
			renameSync(from, to);
			appendFileSync(join(trashDir, "manifest.jsonl"), `${JSON.stringify({ file: c.file, label: c.label, from, to, reason: c.reason, at })}\n`);
			let pid: number | undefined;
			try {
				const d = JSON.parse(readFileSync(to, "utf8")) as { pid?: unknown };
				if (typeof d?.pid === "number") pid = d.pid;
			} catch { /* no pid recorded */ }
			emitGcEvent(c.file.replace(/\.status\.json$/, ""), pid, c.reason);
			result.written = true;
			log(`snapshot-gc: moved dead snapshot ${c.file} (label=${c.label}) -> ${to}`);
		} catch (err) {
			log(`snapshot-gc: move failed ${c.file}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	if (result.written) result.trashDir = trashDir;
	return result;
}

/* ------------------------------------------------------------------ */
/* One runner (DESIGN §4.7): PM-role ticker only; per-tab auto GC retired */
/* ------------------------------------------------------------------ */

/** Auto sweep switch env: set 0/false to disable. */
export const SNAPSHOT_GC_AUTO_ENV_VAR = "PI_PPS_SNAPSHOT_GC_AUTO";

let lastAutoGcAt = 0;
const AUTO_GC_THROTTLE_MS = 60 * 60 * 1000;

/** Auto sweep switch (default on; env 0/false disables). */
export function snapshotGcAutoEnabled(env: Record<string, string | undefined> = process.env): boolean {
	const flag = env[SNAPSHOT_GC_AUTO_ENV_VAR];
	return !(flag === "0" || flag === "false");
}

/** Whether this process may run the sweep (single-runner gate: PM role only). */
export function mayRunSnapshotGc(env: Record<string, string | undefined> = process.env): boolean {
	if (!snapshotGcAutoEnabled(env)) return false;
	return readPinnedRoleGc(env) === "pm";
}

/** GC runner gate read point (injected; default = registry pinned role by session id). */
let readPinnedRoleGc: (env: Record<string, string | undefined>) => "pm" | "worker" | undefined = () => undefined;

/** Wire the single-runner gate (board.ts passes its readPinnedRole view). */
export function setSnapshotGcRoleGate(fn: (env: Record<string, string | undefined>) => "pm" | "worker" | undefined): void {
	readPinnedRoleGc = fn;
}

/**
 * The single sweeper entry: called by the PM-role ticker each tick; non-PM/unwired = a zero-cost
 * return; when on, a module-level 1h throttle applies and confirm runs fire-and-forget.
 */
export function maybeAutoGcSnapshots(log?: (msg: string) => void): void {
	if (!mayRunSnapshotGc()) return;
	if (Date.now() - lastAutoGcAt < AUTO_GC_THROTTLE_MS) return;
	lastAutoGcAt = Date.now();
	gcOrphanSnapshots({ confirm: true, log })
		.then((res) => {
			if (res.candidates.length > 0) log?.(`snapshot-gc: moved ${res.candidates.length} dead snapshot file(s) to ${res.trashDir}`);
		})
		.catch((err) => log?.(`snapshot-gc failed: ${err instanceof Error ? err.message : String(err)}`));
}
