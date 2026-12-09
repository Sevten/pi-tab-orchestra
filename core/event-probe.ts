/**
 * event-probe — events.jsonl event-face self-probe (evfix unit 2026-12-08,
 * taskbook deliverable 4).
 *
 * Background: the dqfix unit's lesson - isolated-replica greenlights do not
 * count; the event face must prove "write one -> read it back" inside the real
 * production process. This probe runs at a low frequency (once every N board
 * ticks):
 *   1. writes one subtype=event-probe event through the production emitEvent;
 *   2. immediately readEvents and verifies the event landed;
 *   3. readback miss -> the face is degraded: the result is persisted to
 *      degraded/event-probe.json under the fixed state root, and the board
 *      header renders a one-line degraded note via probeDegradedNote (NO new
 *      watchdog signal - red line of this unit: a broken face is expressed as
 *      a board degraded note, not a new alert dimension).
 *
 * The probe event is additive (new subtype, no change to existing line
 * format); the readback replays the same real file, no writer is injected.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { emitEvent, fixedStateRoot, readEvents, resolveEventsRoot } from "./events.ts";
import { assertNotProductionStateRoot } from "./test-guard.ts";
import { debugLog } from "./debug.ts";

/** Probe event subtype (additive to events.jsonl: new subtype, no format change). */
export const EVENT_PROBE_SUBTYPE = "event-probe";

/** Degraded-state persistence file (under fixed root degraded/, same family as emit-failures). */
export function probeStatePath(stateRoot = fixedStateRoot()): string {
	return join(stateRoot, "degraded", "event-probe.json");
}

export interface ProbeResult {
	/** write->readback holds = true. */
	ok: boolean;
	/** Human-readable detail (degraded note / empty on success). */
	detail: string;
	at: string;
}

/** In-process cache of the latest probe result (repeat renders cost nothing). */
let lastResult: ProbeResult | undefined;

/** Latest probe result (for board rendering; undefined = never ran). */
export function lastEventProbe(): ProbeResult | undefined {
	return lastResult;
}

/**
 * Run one self-probe round: write -> readback. The result is also persisted
 * to degraded/event-probe.json (only when ok=false, so a degraded file on
 * disk means "currently degraded"; ok=true clears any stale file).
 */
export function eventFaceSelfProbe(opts: { stateRoot?: string } = {}): ProbeResult {
	const stateRoot = opts.stateRoot ?? fixedStateRoot();
	// Test isolation (U1 follow-up flake root cause, 2026-12-10): a board ticker
	// that outlived its session resolved the FIXED root after env teardown and
	// wrote degraded/event-probe.json into the production state root (test-setup
	// guard LEAK exit 3). A probe that cannot write safely is skipped, not
	// degraded - the probe face itself is the thing being checked.
	try {
		assertNotProductionStateRoot(stateRoot);
	} catch {
		lastResult = { ok: true, detail: "", at: "skipped (test guard: production state root)" };
		return lastResult;
	}
	const at = new Date().toISOString();
	try {
		// Write: production emitEvent path (real writer, nothing injected).
		emitEvent({ type: "system", subtype: EVENT_PROBE_SUBTYPE, action: "roundtrip", note: "event-face self-probe (write->readback)", by: "agent:event-probe", at }, { stateRoot });
		// Readback: real replay of the same root.
		const root = resolveEventsRoot(process.env["PI_PPS_EVENTS_PROJECT"], stateRoot);
		const evs = readEvents(root);
		const hit = evs.some((e) => (e as { subtype?: string }).subtype === EVENT_PROBE_SUBTYPE && (e as { at?: string }).at === at);
		lastResult = hit
			? { ok: true, detail: "", at }
			: { ok: false, detail: "event-probe: write reported success but readback missed the probe event (events.jsonl writer degraded)", at };
	} catch (err) {
		lastResult = { ok: false, detail: `event-probe: write failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`, at };
	}
	persistProbeState(lastResult, stateRoot);
	if (!lastResult.ok) debugLog("[pi-tab-orchestra event-probe]", lastResult.detail);
	return lastResult;
}

/** Persist the probe result (atomic write; ok=true clears the stale file). */
function persistProbeState(r: ProbeResult, stateRoot: string): void {
	const p = probeStatePath(stateRoot);
	try {
		if (r.ok) {
			if (existsSync(p)) unlinkSync(p);
			return;
		}
		mkdirSync(join(stateRoot, "degraded"), { recursive: true });
		const tmp = `${p}.tmp`;
		writeFileSync(tmp, JSON.stringify(r) + "\n");
		renameSync(tmp, p);
	} catch {
		/* degraded bookkeeping itself failing leaves only debug: the probe never breaks the main flow */
	}
}

/**
 * Board-header degraded note (no new watchdog signal - red line): one line
 * while the face is degraded, nothing when healthy. Read order: in-process
 * latest result -> persisted file on the fixed root (cross-process).
 */
export function probeDegradedNote(opts: { stateRoot?: string } = {}): string | undefined {
	const stateRoot = opts.stateRoot ?? fixedStateRoot();
	const local = lastResult;
	if (local && !local.ok) return `⚠ event-face degraded: ${local.detail}`;
	if (local?.ok) return undefined;
	// This process never ran the probe: check for a persisted degraded state
	// (written by another process).
	try {
		const p = probeStatePath(stateRoot);
		if (!existsSync(p)) return undefined;
		const st = statSync(p);
		// A file older than 24h is stale (a recovered write face clears it on
		// the next ok probe; surviving a day = nobody is probing).
		if (Date.now() - st.mtimeMs > 24 * 3600_000) return undefined;
		const raw = JSON.parse(readFileSync(p, "utf8")) as ProbeResult;
		return raw.ok === false ? `⚠ event-face degraded: ${raw.detail}` : undefined;
	} catch {
		return undefined;
	}
}
