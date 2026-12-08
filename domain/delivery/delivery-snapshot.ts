/**
 * delivery-snapshot — derived queue snapshot cache (DSM design 2026-12-08,
 * section 2.1): queue.json is DEMOTED from a mutable state file to a
 * read-only projection of the delivery event stream. It can be deleted at
 * any time and rebuilt from events with an identical result (the acceptance
 * lock "queue.json rebuild == replay" is enforced in tests).
 *
 * Invariants:
 *  - The ONLY writer of queue.json is rebuildDeliverySnapshot.
 *  - All judgment (gates, revoke, stall) reads the event stream or the
 *    derived snapshot; nobody mutates a cached entry's state fields.
 *  - The snapshot file is a cache: its absence never blocks dispatch
 *    (judgment falls back to the event replay directly).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "../dispositions.ts";
import { replayDeliveries, type DeliveryRecord, type DeliveryState } from "./state-machine.ts";
import type { DeliveryEventEntry } from "./state-machine.ts";
import { readAllDeliveryEvents } from "./ledger.ts";

/** Derived snapshot shape (one row per known delivery id). */
export interface DeliverySnapshotFile {
	/** Format version (no legacy compat: never published, zero users). */
	v: 2;
	/** ISO time of the rebuild. */
	rebuiltAt: string;
	entries: (DeliveryRecord & { direction?: "down" | "up"; kind?: string })[];
}

export function deliverySnapshotPath(root = resolveStateRoot()): string {
	return join(root, "delivery-snapshot.json");
}

/**
 * Pure derivation: replay events -> snapshot rows (sorted by enqueuedAt,
 * then id, for stable output). Exported for the rebuild-equality test.
 */
export function deriveSnapshotRows(events: readonly DeliveryEventEntry[], rebuiltAt: string): DeliverySnapshotFile {
	const { records } = replayDeliveries(events);
	const entries = [...records.values()].sort((a, b) =>
		a.enqueuedAt < b.enqueuedAt ? -1 : a.enqueuedAt > b.enqueuedAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
	);
	return { v: 2, rebuiltAt, entries };
}

/** Read the snapshot cache (missing/corrupt -> null: caller falls back to replay). */
export function readDeliverySnapshot(root = resolveStateRoot()): DeliverySnapshotFile | null {
	try {
		const parsed = JSON.parse(readFileSync(deliverySnapshotPath(root), "utf8")) as DeliverySnapshotFile;
		if (parsed?.v !== 2 || !Array.isArray(parsed.entries)) return null;
		return parsed;
	} catch {
		return null;
	}
}

/** Write the snapshot cache atomically (tmp + rename). */
export function writeDeliverySnapshotFile(snap: DeliverySnapshotFile, root = resolveStateRoot()): void {
	mkdirSync(root, { recursive: true });
	const tmp = `${deliverySnapshotPath(root)}.tmp`;
	writeFileSync(tmp, JSON.stringify(snap, null, "\t") + "\n");
	renameSync(tmp, deliverySnapshotPath(root));
}

/** Delete the snapshot cache (proves it is a cache: everything keeps working). */
export function removeDeliverySnapshot(root = resolveStateRoot()): void {
	try {
		unlinkSync(deliverySnapshotPath(root));
	} catch {
		/* already gone */
	}
}

/**
 * Rebuild from the event stream and persist. This is the ONLY writer.
 * Returns the derived snapshot.
 */
export function rebuildDeliverySnapshot(opts: { stateRoot?: string; now?: () => string } = {}): DeliverySnapshotFile {
	const stateRoot = opts.stateRoot ?? resolveStateRoot();
	const events = readAllDeliveryEvents({ stateRoot });
	const snap = deriveSnapshotRows(events, opts.now ? opts.now() : new Date().toISOString());
	writeDeliverySnapshotFile(snap, stateRoot);
	return snap;
}

/** Delete-then-rebuild equality helper (acceptance lock): two derivations from
 *  the same event stream produce byte-identical snapshot files. */
export function snapshotEqual(a: DeliverySnapshotFile, b: DeliverySnapshotFile): boolean {
	return JSON.stringify({ ...a, rebuiltAt: null }) === JSON.stringify({ ...b, rebuiltAt: null });
}

/** Convenience for judgment faces: current state of one id (event replay, cache-independent). */
export function deliveryStateFromReplay(id: string, events: readonly DeliveryEventEntry[]): { state: DeliveryState; record?: DeliveryRecord } {
	const rec = replayDeliveries(events).records.get(id);
	return rec ? { state: rec.state, record: rec } : { state: "QUEUED" };
}

/** Does the snapshot cache file exist? (test/ops face only). */
export const SNAPSHOT_EXISTS = (root = resolveStateRoot()): boolean => existsSync(deliverySnapshotPath(root));
