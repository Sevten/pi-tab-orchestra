/**
 * delivery-pipeline — the ONE delivery pipeline (DSM delivery-loop design
 * 2026-12-09, sections 5-6; U2 closeout). Every dispatch (spawn task book /
 * message / steer) becomes a delivery entity in the event ledger; the
 * P-number is the delivery id.
 *
 *   enqueue: ONE admission branch (design 5.3/6.1). Admitted now -> the caller
 *            writes the file in the same act and the birth event reaches
 *            WRITTEN. Not admitted -> birth reaches QUEUED (behind/reason on
 *            the event); each drain tick re-evaluates G1/G2/G3 from repo
 *            facts; pass -> QUEUED -> WRITTEN (gate and write are one act,
 *            no ADMITTED stay); write failure -> QUEUED -> FAILED.
 *            message/steer deliveries have NO dispatch gate (design 3.2:
 *            appended messages land directly) - QUEUED -> WRITTEN in one act.
 *   expired: a QUEUED delivery older than the queue timeout (default 4h,
 *            env PI_PPS_DSM_QUEUE_EXPIRE_MS) -> EXPIRED (reason queue-timeout).
 *
 * queue.json is GONE: the derived snapshot (delivery-snapshot.ts) is the
 * only cache; the event stream is the only truth. No holder concept, no
 * idle probe, no coordination-vs-start split (deleted with the tree probe
 * of workers - design 1.4/§7).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolveStateRoot } from "../dispositions.ts";
import { recordDeliveryTransition, readAllDeliveryEvents } from "./ledger.ts";
import type { DeliveryEventEntry, DeliveryState } from "./state-machine.ts";
import { DELIVERY_TRANSITIONS } from "./state-machine.ts";
import { evaluateDispatchGates, gateBlockedReceipt, type DispatchGateFacts } from "./dispatch-gate.ts";
import { gateRealpath } from "./dispatch-gate.ts";
import { execGit } from "../evidence.ts";
import { join } from "node:path";
import type { DispatchPlan } from "../../dispatch/dispatch.ts";
import { resolveStallSlas } from "./stall-query.ts";

/** Queue timeout (design 6.2): a QUEUED delivery older than this expires
 *  (QUEUED -> EXPIRED, reason "queue-timeout"). Env-tunable. */
const MIN = 60_000;
const DEFAULT_QUEUE_EXPIRE_MS = 4 * 60 * MIN;
export function resolveQueueExpireMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env["PI_PPS_DSM_QUEUE_EXPIRE_MS"]);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_QUEUE_EXPIRE_MS;
}

/** The payload face of a queued delivery (what the drain executes on admit). */
export interface QueuedDelivery {
	id: string;
	kind: "spawn" | "message" | "steer";
	/** spawn: the full dispatch plan + origin (both JSON-safe). */
	plan?: DispatchPlan;
	origin?: { cwd: string; sessionId: string; file?: string };
	/** message/steer: target resolution + text. */
	targetRef?: string;
	targetSessionId?: string;
	text?: string;
	task?: boolean;
	/** Force-admit past G3 (recorded on the admit event). */
	dirtyOk?: boolean;
	/** Repo key at enqueue time (audit face; gates re-derive facts). */
	lockKey?: string;
}

/* ------------------------------------------------------------------ */
/* Derived snapshot cache (replaces queue.json; delete-and-rebuild)    */
/* ------------------------------------------------------------------ */

const SNAPSHOT_VERSION = 2 as const;

export interface DeliverySnapshotRow {
	id: string;
	kind: QueuedDelivery["kind"];
	payload: Omit<QueuedDelivery, "id" | "kind">;
	enqueuedAt: string;
	state: DeliveryState;
	/** G3 force-admit declaration (receipt/event face carries it too). */
	dirtyOk?: boolean;
}

export interface DeliverySnapshotFile {
	v: typeof SNAPSHOT_VERSION;
	rebuiltAt: string;
	entries: DeliverySnapshotRow[];
}

export function snapshotPath(root = resolveStateRoot()): string {
	return join(root, "delivery-snapshot.json");
}

/**
 * Pure derivation: delivery events -> snapshot rows. Birth = first event of
 * the chain departing QUEUED (generalized birth rule, design 5.3 — the `to`
 * face may be QUEUED or WRITTEN); every later event advances the state
 * (illegal chains are the reducer's corruption face, not ours here - the
 * derivation replays with the state machine's table).
 */
export function deriveSnapshotRows(events: readonly DeliveryEventEntry[], rebuiltAt: string): DeliverySnapshotFile {
	const rows = new Map<string, DeliverySnapshotRow>();
	const corrupt = new Set<string>();
	for (const e of events) {
		const id = typeof e.deliveryId === "string" ? e.deliveryId : undefined;
		if (!id) continue;
		const from = e.from as DeliveryState | undefined;
		const to = e.to as DeliveryState | undefined;
		const at = typeof e.at === "string" ? e.at : "";
		let row = rows.get(id);
		if (!row) {
			if (from !== "QUEUED") continue; // chain must start at the birth event
			row = {
				id,
				kind: (e.kind as QueuedDelivery["kind"]) ?? "message",
				payload: (e.payload as DeliverySnapshotRow["payload"]) ?? {},
				enqueuedAt: at,
				state: to ?? "QUEUED",
				...((e as { dirtyOk?: boolean }).dirtyOk ? { dirtyOk: true } : {}),
			};
			rows.set(id, row);
			continue;
		}
		// Poison guard (C-fix, U2 follow-up 2026-12-10): a transition whose
		// `from` does not match the current replayed state is a corrupt chain
		// (the first-night 00e30f: stray WRITTEN->ACCEPTED claim faces on a
		// QUEUED birth). The naive `if (to) row.state = to` swallowed them and
		// MOVED the row off QUEUED - which permanently disqualified the drain's
		// expiry check (the entry outlived its 4h window for 7h+). Corruption
		// freezes the row at its last legal state: judgment reads the truth,
		// repair goes through the sanctioned writer (seal/expiry), never a
		// silent state jump.
		if (from !== undefined && to !== undefined && from !== row.state) {
			// U3 (D10/E2 root cause): a duplicate claim face (`to` equal to the
			// replayed state, legally departing that state) is an idempotent
			// duplicate, not corruption — production had poll-claim + input-hook
			// both writing WRITTEN->ACCEPTED, freezing the chains past every SLA.
			// Skip the duplicate, keep the chain live for settle/expiry.
			if (to === row.state && DELIVERY_TRANSITIONS[from]?.includes(to)) continue;
			corrupt.add(id);
			continue;
		}
		void 0;
		if (to) row.state = to;
	}
	// Corrupt rows stay frozen at their last legal state (kept above).
	lastCorruptChainIds = corrupt;
	return {
		v: SNAPSHOT_VERSION,
		rebuiltAt,
		entries: [...rows.values()].sort((a, b) =>
			a.enqueuedAt < b.enqueuedAt ? -1 : a.enqueuedAt > b.enqueuedAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
		),
	};
}

export function writeSnapshotFile(snap: DeliverySnapshotFile, root = resolveStateRoot()): void {
	mkdirSync(root, { recursive: true });
	const tmp = `${snapshotPath(root)}.tmp`;
	writeFileSync(tmp, JSON.stringify(snap, null, "\t") + "\n");
	renameSync(tmp, snapshotPath(root));
}

/** Rebuild from the event stream and persist (the ONLY writer of the file). */
export function rebuildDeliverySnapshot(opts: { stateRoot?: string; now?: () => string } = {}): DeliverySnapshotFile {
	const stateRoot = opts.stateRoot ?? resolveStateRoot();
	const snap = deriveSnapshotRows(readAllDeliveryEvents({ stateRoot }), opts.now ? opts.now() : new Date().toISOString());
	writeSnapshotFile(snap, stateRoot);
	return snap;
}

/** Read the cache; missing/corrupt -> rebuild (cache, never authoritative). */
export function readDeliverySnapshot(root = resolveStateRoot()): DeliverySnapshotFile {
	try {
		const parsed = JSON.parse(readFileSync(snapshotPath(root), "utf8")) as DeliverySnapshotFile;
		if (parsed?.v === SNAPSHOT_VERSION && Array.isArray(parsed.entries)) return parsed;
	} catch {
		/* fall through */
	}
	return rebuildDeliverySnapshot({ stateRoot: root });
}

export function removeDeliverySnapshot(root = resolveStateRoot()): void {
	try {
		unlinkSync(snapshotPath(root));
	} catch {
		/* already gone */
	}
}

/** Delete-then-rebuild equality (acceptance lock helper). */
export function snapshotEqual(a: DeliverySnapshotFile, b: DeliverySnapshotFile): boolean {
	return JSON.stringify({ ...a, rebuiltAt: null }) === JSON.stringify({ ...b, rebuiltAt: null });
}

/* ------------------------------------------------------------------ */
/* Enqueue / state face                                                */
/* ------------------------------------------------------------------ */

/** Next P-number: max known P-id + 1 (from the EVENT stream - never from
 *  the stale cache: the ledger must not lag facts at allocation time; ids
 *  never recycle). */
export function nextDeliveryId(root = resolveStateRoot()): string {
	let max = 0;
	for (const e of readAllDeliveryEvents({ stateRoot: root })) {
		const id = typeof e.deliveryId === "string" ? e.deliveryId : "";
		const m = /^P(\d+)$/.exec(id);
		if (m) max = Math.max(max, Number(m[1]));
	}
	return `P${max + 1}`;
}

/**
 * Enqueue admission verdict (design 6.1): the queue rule is "the target
 * directory key is contended", NOT "no worktree used". Contended = another
 * live tab holds the same lock key and is busy, or the tree is dirty. A
 * worktree target never queues (its own key). Fully decided by repo facts
 * the caller already has from the gate evaluation — zero extra probing.
 */
export interface EnqueueAdmission {
	/** Admitted now = write the file in the same act (birth reached WRITTEN). */
	admitted: boolean;
	/** When not admitted: who blocks (tab id + label; the dispatcher itself when
	 *  the PM's own tree is dirty) and why ("dirty/N files" | "busy"). */
	behind?: string;
	reason?: string;
}

/**
 * ONE enqueue for direct and queued dispatch (design 5.3/6.1, U2 structural
 * closeout): evaluate the admission branch once —
 *   admitted now -> write the file in the same act + birth reached WRITTEN;
 *   not admitted -> birth reached QUEUED; the drain later writes QUEUED->WRITTEN.
 * No second birth discipline anywhere; tab_message/alias paths take the same
 * function. Returns the id and, for the admitted path, the written envelope.
 */
export function enqueueDelivery(
	kind: QueuedDelivery["kind"],
	payload: Omit<QueuedDelivery, "id" | "kind">,
	opts: {
		stateRoot?: string;
		project?: string;
		now?: () => string;
		dispatcherSessionId?: string;
		/** Admission verdict (design 6.1). Default: admitted (direct path).
		 *  The caller passes the gate-derived verdict — no re-probing here. */
		admission?: EnqueueAdmission;
	} = {},
): QueuedDelivery {
	const stateRoot = opts.stateRoot ?? resolveStateRoot();
	const id = nextDeliveryId(stateRoot);
	const at = opts.now ? opts.now() : new Date().toISOString();
	const admitted = opts.admission?.admitted ?? true;
	const by = opts.dispatcherSessionId ? `agent:dispatch(${opts.dispatcherSessionId})` : "agent:dispatch";
	recordDeliveryTransition(
		{
			deliveryId: id,
			from: "QUEUED",
			// Generalized birth rule: `to` = the state the synchronous action actually
			// reached. Admitted = file written in this act; else genuinely queued.
			to: admitted ? "WRITTEN" : "QUEUED",
			at,
			by,
			kind,
			payload: payload as unknown as Record<string, unknown>,
			...(payload.dirtyOk ? { dirtyOk: true } : {}),
			...(payload.lockKey ? { lockKey: payload.lockKey } : {}),
			// Queue facts (design 6.2): who blocks and why, as EVENT facts — the
			// board renders them, never re-probes.
			...(admitted ? {} : { behind: opts.admission?.behind ?? "unknown", reason: opts.admission?.reason ?? "contended" }),
		},
		{ stateRoot, ...(opts.project ? { project: opts.project } : {}) },
	);
	return { id, kind, ...payload } as QueuedDelivery;
}

/** Current state of one delivery: derived fresh from the EVENT stream (the
 *  cache is only a board face; judgment never trusts a possibly-stale cache). */
export function deliveryState(id: string, root = resolveStateRoot()): { state: DeliveryState; row?: DeliverySnapshotRow } {
	const snap = deriveSnapshotRows(readAllDeliveryEvents({ stateRoot: root }), "");
	const row = snap.entries.find((e) => e.id === id);
	return row ? { state: row.state, row } : { state: "QUEUED" };
}

/** Terminal face: is this id done (REVOKED/EXPIRED/FAILED/SETTLED)? */
export function isTerminalDelivery(id: string, root = resolveStateRoot()): boolean {
	const { state } = deliveryState(id, root);
	return state === "REVOKED" || state === "EXPIRED" || state === "FAILED" || state === "SETTLED";
}

/** Transition helper: advance one delivery and persist through the event face. */
export function advanceDelivery(
	id: string,
	from: DeliveryState,
	to: DeliveryState,
	by: string,
	opts: { stateRoot?: string; project?: string; reason?: string; note?: string; at?: string; [k: string]: unknown } = {},
): void {
	recordDeliveryTransition(
		{
			deliveryId: id,
			from,
			to,
			by,
			...(opts.reason ? { reason: opts.reason } : {}),
			...(opts.note ? { note: opts.note } : {}),
			...(("at" in opts && typeof opts.at === "string" ? { at: opts.at } : {}) as object),
			...(opts.dirtyOk ? { dirtyOk: true } : {}),
		},
		{ stateRoot: opts.stateRoot ?? resolveStateRoot(), ...(opts.project ? { project: opts.project } : {}) },
	);
}

/* ------------------------------------------------------------------ */
/* Drain: re-evaluate gates, execute, advance                          */
/* ------------------------------------------------------------------ */

export interface DrainDeps {
	/** spawn execution (runDispatch adapter; injected to avoid cycles). */
	dispatch: (payload: QueuedDelivery, id: string) => Promise<{ ok: boolean; message: string }>;
	/** message execution (writeDownlink adapter). */
	sendMessage: (payload: QueuedDelivery, id: string) => Promise<{ ok: boolean; message: string }>;
	/** steer execution (ctl steer adapter). */
	steer: (payload: QueuedDelivery, id: string) => Promise<{ ok: boolean; message: string }>;
	/** Live registry rows (G1 face; only cwd/project/branch read). */
	rows: readonly { label?: string; project?: string; cwd?: string; branch?: string }[];
	/** Injected git runner (tests stub; default execGit). */
	git?: typeof execGit;
	/** Events root override (tests). */
	stateRoot?: string;
	/** Guard-leg-C carryover: target liveness for message/steer (ref -> alive?).
	 *  False = dropped at drain with a FAILED transition (never stuck). */
	targetAlive?: (ref: string) => boolean;
	now?: () => number;
}

export interface DrainOutcome {
	/** Ids admitted and executed this tick. */
	dispatched: string[];
	/** Ids that stayed QUEUED (gate reason / executor failure). */
	blocked: { id: string; reason: string }[];
	/** Ids dropped (stale target). */
	dropped: string[];
}

/**
 * One drain tick: re-derive the snapshot from events, then for every
 * non-terminal QUEUED entry re-evaluate repo facts (spawn) or flow through
 * (message/steer, no gate), execute, and advance. Nothing here probes any
 * worker's runtime state; nothing here blocks on LLMs.
 */
/**
 * C-fix (U2 follow-up): corrupt-chain detection for the drain. A chain is
 * corrupt when any transition departs a state the replay is not in (the
 * reducer's corruption face, here re-derived cheaply from the raw events
 * feeding this snapshot). Such rows are frozen (see deriveSnapshotRows) and
 * the drain must not expire/execute them - repair is a sanctioned writer.
 */
function isCorruptChain(rows: readonly DeliverySnapshotRow[], id: string): boolean {
	// Cheap face: a row whose snapshot state cannot be reached by chaining the
	// birth -> transitions is flagged by the state machine's replay; the
	// pipeline derive keeps the row but loses the flag, so re-run the reducer.
	// Kept event-driven (no IO): the caller passes the events it already read.
	return corruptChainIds().has(id);
}

/** Module-level set rebuilt by deriveSnapshotRows (same process, one pass). */
let lastCorruptChainIds: Set<string> = new Set();
function corruptChainIds(): Set<string> {
	return lastCorruptChainIds;
}

export async function drainDeliveries(deps: DrainDeps): Promise<DrainOutcome> {
	const stateRoot = deps.stateRoot ?? resolveStateRoot();
	const snap = rebuildDeliverySnapshot({ stateRoot });
	const now = deps.now ?? Date.now;
	const out: DrainOutcome = { dispatched: [], blocked: [], dropped: [] };
	const expireMs = resolveQueueExpireMs();
	for (const row of snap.entries) {
		if (row.state !== "QUEUED") continue;
		if (row.kind === undefined) continue;
		// Queue timeout (design 6.2, U2 deliverable 5): a QUEUED delivery older
		// than the expire window transitions QUEUED -> EXPIRED with reason
		// "queue-timeout"; the entry leaves the queue (snapshot state moves) and
		// the board change key flips (the line disappears, PM is woken).
		// C-fix (U2 follow-up 2026-12-10): a CORRUPT chain (stray transitions
		// that do not chain legally from the birth - production 00e30f had three
		// WRITTEN->ACCEPTED claim faces on a QUEUED birth) is never auto-expired
		// by the drain: its truth needs the sanctioned writer (seal/expiry with
		// an accurate reason), not a timed side effect that would paper over the
		// corruption. Freezing it keeps the diagnosis visible until repaired.
		if (isCorruptChain(snap.entries, row.id)) continue;
		const bornMs = Date.parse(row.enqueuedAt);
		if (Number.isFinite(bornMs) && now() - bornMs > expireMs) {
			advanceDelivery(row.id, "QUEUED", "EXPIRED", "agent:drain", {
				stateRoot,
				reason: "queue-timeout",
				note: "queued delivery exceeded the queue timeout; entry removed",
			});
			out.dropped.push(row.id);
			continue;
		}
		// stale-target drop (message/steer whose tab is gone): FAILED, never stuck
		if (row.kind !== "spawn" && deps.targetAlive) {
			const ref = row.payload.targetRef ?? "";
			if (ref && !deps.targetAlive(ref)) {
				advanceDelivery(row.id, "QUEUED", "FAILED", "agent:drain", {
					stateRoot,
					reason: "target-gone",
					note: `target ${ref} no longer resolvable (closed/retired)`,
				});
				out.dropped.push(row.id);
				continue;
			}
		}
		if (row.kind === "spawn") {
			const plan = row.payload.plan;
			if (!plan) {
				advanceDelivery(row.id, "QUEUED", "FAILED", "agent:drain", { stateRoot, reason: "corrupt-payload" });
				out.dropped.push(row.id);
				continue;
			}
			const facts: DispatchGateFacts = {
				targetCwd: plan.targetCwd,
				...(plan.branch ? { isolation: plan.branch } : {}),
				...(plan.briefing || plan.kickoff ? { briefing: plan.briefing ?? plan.kickoff } : {}),
				rows: deps.rows,
				git: deps.git ?? execGit,
				realpath: gateRealpath,
			};
			const gates = await evaluateDispatchGates(facts, { dirtyOk: row.payload.dirtyOk });
			if (!gates.ok && gates.failed) {
				out.blocked.push({ id: row.id, reason: `${gates.failed.gate}: ${gates.failed.reason ?? "gate failed"}` });
				continue; // stays QUEUED; the gate reason is re-derived each tick (no mutable field)
			}
			// Gate pass and file write are ONE act (design 5.1): no ADMITTED stay.
			// The caller's dispatch adapter writes the downlink file; the QUEUED->WRITTEN
			// transition here is the drain's ledger face (a write failure -> QUEUED->FAILED).
			let outcome: { ok: boolean; message: string };
			try {
				outcome = await deps.dispatch({ id: row.id, kind: row.kind, ...row.payload }, row.id);
			} catch (err) {
				outcome = { ok: false, message: err instanceof Error ? err.message : String(err) };
			}
			if (outcome.ok) {
				advanceDelivery(row.id, "QUEUED", "WRITTEN", "agent:dispatch", { stateRoot, note: outcome.message.slice(0, 120) });
				out.dispatched.push(row.id);
			} else {
				// executor failed: honest FAILED (retrying a spawn whose repo facts
				// passed would re-run the gates; a failed spawn execution is a hard
				// outcome the PM sees on the board, not a silent stuck entry)
				advanceDelivery(row.id, "QUEUED", "FAILED", "agent:dispatch", { stateRoot, reason: "dispatch-failed", note: outcome.message.slice(0, 120) });
				out.dropped.push(row.id);
			}
			continue;
		}
		// message / steer: no dispatch gate (design 3.2) - QUEUED -> WRITTEN in one act
		const executor = row.kind === "message" ? deps.sendMessage : deps.steer;
		let outcome: { ok: boolean; message: string };
		try {
			outcome = await executor({ id: row.id, kind: row.kind, ...row.payload }, row.id);
		} catch (err) {
			outcome = { ok: false, message: err instanceof Error ? err.message : String(err) };
		}
		if (outcome.ok) {
			advanceDelivery(row.id, "QUEUED", "WRITTEN", "agent:drain", { stateRoot, note: outcome.message.slice(0, 120) });
			out.dispatched.push(row.id);
		} else {
			advanceDelivery(row.id, "QUEUED", "FAILED", "agent:drain", { stateRoot, reason: "delivery-failed", note: outcome.message.slice(0, 120) });
			out.dropped.push(row.id);
		}
	}
	return out;
}

/** Receipt text for a gate-blocked spawn (stays QUEUED, nothing created). */
export function deliveryBlockedReceipt(id: string, failed: { gate: string; reason?: string; dirtyFiles?: string[] }, targetCwd: string): string {
	return gateBlockedReceipt(id, failed as never, targetCwd);
}

/** fsync-free re-exports for tests. */
export { existsSync as snapshotExistsSync };
