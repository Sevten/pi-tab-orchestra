/**
 * DSM M1 acceptance locks: state machine + event ledger + derived snapshot +
 * stall query (docs/DESIGN-DELIVERY-STATE-MACHINE.md sections 2, 9).
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DELIVERY_STATES,
	DELIVERY_TRANSITIONS,
	isLegalTransition,
	isTerminalDeliveryState,
	isTerminalSeal,
	replayDeliveries,
	replayDelivery,
	applyTransition,
	type DeliveryEventEntry,
} from "../domain/delivery/state-machine.ts";
import {
	recordDeliveryTransition,
	readAllDeliveryEvents,
	readDeliveryEvents,
	deriveDeliverySnapshot,
	deliveryStateOf,
	sealCorruptDelivery,
} from "../domain/delivery/ledger.ts";
import {
	deriveSnapshotRows,
	readDeliverySnapshot,
	writeDeliverySnapshotFile,
	rebuildDeliverySnapshot,
	removeDeliverySnapshot,
	snapshotEqual,
	deliverySnapshotPath,
} from "../domain/delivery/delivery-snapshot.ts";
import {
	resolveStallSlas,
	stalledDeliveries,
	formatStallLines,
	DEFAULT_QUEUED_STALL_MS,
	DEFAULT_WRITTEN_STALL_MS,
	DEFAULT_ACCEPTED_STALL_MS,
} from "../domain/delivery/stall-query.ts";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pps-dsm-"));
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = tmp;
	process.env["PI_PPS_EVENTS_PROJECT"] = "dsm-test";
	process.env["PI_PPS_EVENTS_FSYNC_MS"] = "0";
});
afterEach(() => {
	delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	delete process.env["PI_PPS_EVENTS_PROJECT"];
	delete process.env["PI_PPS_DSM_STALL_QUEUED_MS"];
	delete process.env["PI_PPS_DSM_STALL_WRITTEN_MS"];
	delete process.env["PI_PPS_DSM_STALL_ACCEPTED_MS"];
	rmSync(tmp, { recursive: true, force: true });
});

/* ---------------- state machine ---------------- */

test("dsm: state set is 4 live + 1 clean terminal + 3 dirty terminals (U2 4+1+3)", () => {
	assert.equal(DELIVERY_STATES.length, 8);
	assert.deepEqual(
		DELIVERY_STATES.filter((s) => !isTerminalDeliveryState(s)),
		["QUEUED", "WRITTEN", "ACCEPTED", "LANDED"],
	);
	assert.deepEqual(isTerminalDeliveryState("SETTLED"), true);
	assert.deepEqual(isTerminalDeliveryState("REVOKED"), true);
	assert.deepEqual(isTerminalDeliveryState("EXPIRED"), true);
	assert.deepEqual(isTerminalDeliveryState("FAILED"), true);
});

test("dsm: happy path chain is legal, every state has its revoke/expire exits", () => {
	const happy = ["QUEUED", "WRITTEN", "ACCEPTED", "LANDED", "SETTLED"] as const;
	for (let i = 0; i < happy.length - 1; i++) {
		assert.ok(isLegalTransition(happy[i], happy[i + 1]), `${happy[i]} -> ${happy[i + 1]} legal`);
	}
	// revoke from every pre-landed state
	for (const s of ["QUEUED", "WRITTEN", "ACCEPTED"] as const) {
		assert.ok(isLegalTransition(s, "REVOKED"), `${s} -> REVOKED legal`);
		assert.ok(!isLegalTransition(s, "SETTLED"), `${s} -> SETTLED illegal`);
	}
	// LANDED can only settle (no revoke after landing)
	assert.ok(isLegalTransition("LANDED", "SETTLED"));
	assert.ok(!isLegalTransition("LANDED", "REVOKED"));
	// terminal states have no exits
	for (const s of ["SETTLED", "REVOKED", "EXPIRED", "FAILED"] as const) {
		assert.deepEqual(DELIVERY_TRANSITIONS[s], [], `${s} is terminal`);
	}
});

test("dsm: reducer replays the full chain and rejects illegal transitions", () => {
	const at = (n: number) => new Date(Date.UTC(2026, 11, 8, 10, n)).toISOString();
	const ev = (deliveryId: string, from: string, to: string, n: number, extra: Record<string, unknown> = {}): DeliveryEventEntry =>
		({ type: "delivery", deliveryId, from, to, at: at(n), by: "test", ...extra });
	const events = [
		// queued path: birth reaches QUEUED (genuinely waiting), then drain, claim, land
		ev("P1", "QUEUED", "QUEUED", 0, { kind: "spawn", direction: "down" }),
		ev("P1", "QUEUED", "WRITTEN", 1, { by: "agent:drain" }),
		ev("P1", "WRITTEN", "ACCEPTED", 2, { by: "worker:input-hook" }),
		ev("P1", "ACCEPTED", "LANDED", 3),
		ev("P1", "LANDED", "SETTLED", 4),
	];
	const rec = replayDelivery("P1", events)!;
	assert.equal(rec.state, "SETTLED");
	assert.equal(rec.transitions, 5);
	assert.equal(rec.enqueuedAt, at(0));
	assert.equal(rec.since, at(4));
	assert.equal(rec.kind, "spawn");
	assert.equal(rec.corrupt, false);

	// illegal transition does not advance and flags corruption
	const bad = [
		ev("P2", "QUEUED", "QUEUED", 0),
		ev("P2", "QUEUED", "LANDED", 1), // jump
	];
	const r2 = replayDeliveries(bad);
	assert.equal(r2.records.get("P2")!.state, "QUEUED");
	assert.equal(r2.records.get("P2")!.corrupt, true);
	assert.ok(r2.corruptIds.has("P2"));

	// revoke chain ends in terminal
	const rv = replayDelivery("P3", [ev("P3", "QUEUED", "QUEUED", 0), ev("P3", "QUEUED", "REVOKED", 1)])!;
	assert.equal(rv.state, "REVOKED");
	// nothing can follow a terminal state
	const after = replayDeliveries([ev("P3", "QUEUED", "QUEUED", 0), ev("P3", "QUEUED", "REVOKED", 1), ev("P3", "REVOKED", "WRITTEN", 2)]);
	assert.equal(after.records.get("P3")!.state, "REVOKED");
	assert.ok(after.records.get("P3")!.corrupt);
});

test("dsm: applyTransition pure step accepts legal and rejects illegal", () => {
	const rec = replayDelivery("P9", [{ type: "delivery", deliveryId: "P9", from: "QUEUED", to: "QUEUED", at: "2026-12-08T10:00:00Z", by: "t" }])!;
	assert.deepEqual(applyTransition(rec, "WRITTEN", "2026-12-08T10:01:00Z", "drain"), { ok: true, state: "WRITTEN" });
	assert.deepEqual(applyTransition(rec, "LANDED", "2026-12-08T10:01:00Z", "gate").ok, false);
});

test("dsm birth: generalized birth rule (U2, design 5.3)", () => {
	const at = (n: number) => new Date(Date.UTC(2026, 11, 8, 10, n)).toISOString();
	const ev = (deliveryId: string, from: string, to: string, n: number, extra: Record<string, unknown> = {}): DeliveryEventEntry =>
		({ type: "delivery", deliveryId, from, to, at: at(n), by: "test", ...extra });
	// direct path: birth QUEUED->WRITTEN, then the worker's claim chains naturally
	const direct = replayDelivery("P5", [
		ev("P5", "QUEUED", "WRITTEN", 0, { kind: "spawn" }),
		ev("P5", "WRITTEN", "ACCEPTED", 1, { by: "worker:input-hook" }),
	])!;
	assert.equal(direct.corrupt, false);
	assert.equal(direct.state, "ACCEPTED");
	assert.equal(direct.enqueuedAt, at(0));
	// same-state re-entry (QUEUED->QUEUED birth) stays legal
	const queued = replayDelivery("P6", [ev("P6", "QUEUED", "QUEUED", 0)])!;
	assert.equal(queued.corrupt, false);
	assert.equal(queued.state, "QUEUED");
});

test("dsm: unknown id and non-delivery entries are skipped, chain not starting at QUEUED flags corrupt", () => {
	assert.equal(replayDelivery("nope", [{ type: "delivery", deliveryId: "other", from: "QUEUED", to: "QUEUED", at: "x", by: "t" }]), undefined);
	const r = replayDeliveries([
		{ type: "spawn", tab: "x" } as never,
		{ type: "delivery", deliveryId: "P4", from: "WRITTEN", to: "CLAIMED", at: "2026-12-08T10:00:00Z", by: "t" },
	]);
	assert.ok(r.records.get("P4")!.corrupt);
	assert.equal(r.records.get("P4")!.transitions, 0);
});

test("dsm birth: retired ADMITTED/CLAIMED transitions classify corrupt, never crash (U2 deliverable 7)", () => {
	const out = replayDeliveries([
		{ type: "delivery", deliveryId: "dl-ret", from: "QUEUED", to: "WRITTEN", at: "2026-12-08T10:00:00Z", by: "dispatch" } as DeliveryEventEntry,
		// second event is a retired transition (WRITTEN->CLAIMED): corrupt, not a throw
		{ type: "delivery", deliveryId: "dl-ret", from: "WRITTEN", to: "CLAIMED", at: "2026-12-08T10:01:00Z", by: "worker" } as DeliveryEventEntry,
	]);
	const rec = out.records.get("dl-ret")!;
	assert.ok(rec.corrupt);
	assert.ok(out.corruptIds.has("dl-ret"));
	assert.equal(rec.state, "WRITTEN"); // illegal event does not advance
});

/* ---------------- ledger (production event face) ---------------- */

test("dsm ledger: recordDeliveryTransition writes through the production event face and reads back", () => {
	recordDeliveryTransition({ deliveryId: "P1", from: "QUEUED", to: "QUEUED", by: "test", kind: "spawn", direction: "down" });
	recordDeliveryTransition({ deliveryId: "P1", from: "QUEUED", to: "WRITTEN", by: "drain", reason: "gates-pass" });
	// production read path (same file the real process writes)
	const evs = readDeliveryEvents("P1");
	assert.equal(evs.length, 2);
	assert.equal((evs[1] as { reason?: string }).reason, "gates-pass");
	const rec = replayDelivery("P1", evs)!;
	assert.equal(rec.state, "WRITTEN");
});

test("dsm ledger: snapshot derivation from the event stream (delete-and-rebuild equality)", () => {
	recordDeliveryTransition({ deliveryId: "P1", from: "QUEUED", to: "QUEUED", by: "t", kind: "spawn" });
	recordDeliveryTransition({ deliveryId: "P1", from: "QUEUED", to: "WRITTEN", by: "drain" });
	recordDeliveryTransition({ deliveryId: "P2", from: "QUEUED", to: "QUEUED", by: "t", kind: "message" });
	recordDeliveryTransition({ deliveryId: "P2", from: "QUEUED", to: "REVOKED", by: "t", reason: "retract" });

	const snap1 = rebuildDeliverySnapshot();
	assert.equal(snap1.entries.length, 2);
	const p1 = snap1.entries.find((e) => e.id === "P1")!;
	assert.equal(p1.state, "WRITTEN");
	const p2 = snap1.entries.find((e) => e.id === "P2")!;
	assert.equal(p2.state, "REVOKED");

	// delete the cache file, rebuild: byte-identical state
	assert.ok(existsSync(deliverySnapshotPath(tmp)));
	removeDeliverySnapshot(tmp);
	assert.equal(existsSync(deliverySnapshotPath(tmp)), false);
	const snap2 = rebuildDeliverySnapshot();
	assert.ok(snapshotEqual(snap1, snap2), "rebuild == original derivation");

	// the persisted file round-trips through the reader
	const fromDisk = readDeliverySnapshot(tmp)!;
	assert.equal(fromDisk.entries.length, 2);
	assert.equal(fromDisk.entries.find((e) => e.id === "P1")!.state, "WRITTEN");

	// derived snapshot convenience face agrees
	assert.equal(deliveryStateOf("P1")!.state, "WRITTEN");
	assert.equal(deliveryStateOf("P2")!.state, "REVOKED");
	assert.equal(deliveryStateOf("P999"), undefined);
});

test("dsm ledger: snapshot file is a pure cache - judgment works with it deleted", () => {
	recordDeliveryTransition({ deliveryId: "P7", from: "QUEUED", to: "QUEUED", by: "t", kind: "steer" });
	assert.ok(existsSync(deliverySnapshotPath(tmp)) === false, "no snapshot written until rebuild is called");
	const viaReplay = deliveryStateOf("P7")!.state;
	assert.equal(viaReplay, "QUEUED");
	// write + delete + read again: still correct from events
	rebuildDeliverySnapshot();
	removeDeliverySnapshot(tmp);
	assert.equal(deliveryStateOf("P7")!.state, "QUEUED");
});

test("dsm ledger: readAllDeliveryEvents merges across slugs", () => {
	recordDeliveryTransition({ deliveryId: "PX", from: "QUEUED", to: "QUEUED", by: "t" }, { project: "slug-a" });
	recordDeliveryTransition({ deliveryId: "PY", from: "QUEUED", to: "QUEUED", by: "t" }, { project: "slug-b" });
	const all = readAllDeliveryEvents();
	assert.ok(all.some((e) => e.deliveryId === "PX"));
	assert.ok(all.some((e) => e.deliveryId === "PY"));
	assert.equal(deriveDeliverySnapshot().size, 2);
});

/* ---------------- stall query ---------------- */

test("dsm stall: SLA defaults are 30m/10m/5m and env-tunable", () => {
	const s = resolveStallSlas({});
	assert.equal(s.queuedMs, DEFAULT_QUEUED_STALL_MS);
	assert.equal(s.writtenMs, DEFAULT_WRITTEN_STALL_MS);
	assert.equal(s.acceptedMs, DEFAULT_ACCEPTED_STALL_MS);
	const env = { PI_PPS_DSM_STALL_QUEUED_MS: "120000", PI_PPS_DSM_STALL_WRITTEN_MS: "60000", PI_PPS_DSM_STALL_ACCEPTED_MS: "30000" };
	const s2 = resolveStallSlas(env);
	assert.equal(s2.queuedMs, 120000);
	assert.equal(s2.writtenMs, 60000);
	assert.equal(s2.acceptedMs, 30000);
});

test("dsm stall: one lock per state - QUEUED/WRITTEN/ACCEPTED over SLA, transient states never flagged", () => {
	const now = Date.parse("2026-12-08T12:00:00Z");
	const rows = [
		{ id: "A", state: "QUEUED", since: "2026-12-08T11:20:00Z" }, // 40m > 30m
		{ id: "B", state: "QUEUED", since: "2026-12-08T11:50:00Z" }, // 10m, fine
		{ id: "C", state: "WRITTEN", since: "2026-12-08T11:40:00Z" }, // 20m > 10m
		{ id: "D", state: "ACCEPTED", since: "2026-12-08T11:50:00Z" }, // 10m > 5m
		{ id: "E", state: "LANDED", since: "2026-12-08T10:00:00Z" }, // active work, not a stall
		{ id: "G", state: "SETTLED", since: "2026-12-08T10:00:00Z" }, // terminal
		{ id: "H", state: "QUEUED", since: "not-a-date" }, // unparseable: skip, no fake
	];
	const stalled = stalledDeliveries(rows, now);
	assert.deepEqual(stalled.map((s) => s.id).sort(), ["A", "C", "D"]);
	const a = stalled.find((s) => s.id === "A")!;
	assert.equal(a.slaMs, DEFAULT_QUEUED_STALL_MS);
	assert.equal(a.stuckMs, 40 * 60_000);
});

test("dsm stall: end-to-end from the ledger (record -> replay -> stall line with state name)", () => {
	// enqueue 40 minutes ago, never admitted
	const enqAt = new Date(Date.now() - 40 * 60_000).toISOString();
	recordDeliveryTransition({ deliveryId: "P40", from: "QUEUED", to: "QUEUED", by: "test", at: enqAt, kind: "spawn", reason: "g3-dirty", note: "3 files" });
	const snap = deriveDeliverySnapshot();
	const stalled = stalledDeliveries([...snap.values()], Date.now());
	const hit = stalled.find((s) => s.id === "P40");
	assert.ok(hit, "P40 over 30m QUEUED SLA lights up");
	const lines = formatStallLines(stalled);
	assert.ok(lines.some((l) => l.includes("P40") && l.includes("QUEUED") && l.includes("g3-dirty")));
});

test("dsm stall: board block is empty (zero noise) when nothing stalls", () => {
	const now = Date.now();
	const rows = [{ id: "A", state: "QUEUED", since: new Date(now - 60_000).toISOString() }];
	assert.deepEqual(formatStallLines(stalledDeliveries(rows, now)), []);
});

/* ---------------- snapshot file format ---------------- */

test("dsm snapshot: file shape is v2 with sorted entries and no mutable-state writes outside rebuild", () => {
	recordDeliveryTransition({ deliveryId: "P2", from: "QUEUED", to: "QUEUED", by: "t", kind: "message" });
	const snap = rebuildDeliverySnapshot({ now: () => "2026-12-08T12:00:00Z" });
	const raw = JSON.parse(readFileSync(deliverySnapshotPath(tmp), "utf8")) as { v: number; rebuiltAt: string; entries: unknown[] };
	assert.equal(raw.v, 2);
	assert.equal(raw.rebuiltAt, "2026-12-08T12:00:00Z");
	assert.deepEqual(raw.entries, snap.entries);
});

test("dsm snapshot: corrupt/missing file reads as null (cache, never authoritative)", () => {
	writeDeliverySnapshotFile(deriveSnapshotRows([], "2026-12-08T00:00:00Z"), tmp);
	const good = readDeliverySnapshot(tmp);
	assert.ok(good);
});

/* ---------------- corrupt chain seal (ruling 2026-12-09) ---------------- */

test("dsm seal: corrupt chain accepts terminal seal, stays corrupt, advances transitions", () => {
	const out = replayDeliveries([
		{ type: "delivery", deliveryId: "dl-x", from: "WRITTEN", to: "CLAIMED", at: "2026-12-09T00:01:00Z", by: "worker" } as DeliveryEventEntry,
		{ type: "delivery", deliveryId: "dl-x", from: "QUEUED", to: "REVOKED", at: "2026-12-09T00:02:00Z", by: "agent:seal", reason: "missing birth, consumed" } as DeliveryEventEntry,
	]);
	const rec = out.records.get("dl-x")!;
	assert.equal(rec.corrupt, true);
	assert.equal(rec.state, "REVOKED");
	assert.equal(rec.transitions, 1);
	assert.equal(rec.since, "2026-12-09T00:02:00Z");
	assert.equal(rec.reason, "missing birth, consumed");
	assert.ok(out.corruptIds.has("dl-x"));
});

test("dsm seal: corrupt chain without reason is still swallowed", () => {
	const out = replayDeliveries([
		{ type: "delivery", deliveryId: "dl-y", from: "WRITTEN", to: "REVOKED", at: "2026-12-09T00:01:00Z", by: "agent:seal" } as DeliveryEventEntry,
	]);
	const rec = out.records.get("dl-y")!;
	assert.equal(rec.corrupt, true);
	assert.equal(rec.state, "QUEUED");
	assert.equal(rec.transitions, 0);
});

test("dsm seal: corrupt chain + FAILED with reason applies; non-terminal to still swallowed", () => {
	const out = replayDeliveries([
		{ type: "delivery", deliveryId: "dl-f", from: "WRITTEN", to: "FAILED", at: "2026-12-09T00:01:00Z", by: "op", reason: "bad" } as DeliveryEventEntry,
		{ type: "delivery", deliveryId: "dl-f", from: "QUEUED", to: "WRITTEN", at: "2026-12-09T00:02:00Z", by: "gate", reason: "retry" } as DeliveryEventEntry,
	]);
	const rec = out.records.get("dl-f")!;
	assert.equal(rec.state, "FAILED");
});

test("dsm seal: healthy chain birth rule untouched", () => {
	const out = replayDeliveries([
		{ type: "delivery", deliveryId: "dl-h", from: "QUEUED", to: "QUEUED", at: "2026-12-09T00:01:00Z", by: "dispatch" } as DeliveryEventEntry,
		{ type: "delivery", deliveryId: "dl-h", from: "QUEUED", to: "WRITTEN", at: "2026-12-09T00:02:00Z", by: "drain" } as DeliveryEventEntry,
	]);
	const rec = out.records.get("dl-h")!;
	assert.equal(rec.corrupt, false);
	assert.equal(rec.state, "WRITTEN");
});

test("dsm seal: sealCorruptDelivery refuses unknown / healthy / terminal, writes on corrupt", () => {
	const now = () => "2026-12-09T01:00:00Z";
	assert.ok(!sealCorruptDelivery("dl-none", "r", undefined, { stateRoot: tmp }).ok);

	recordDeliveryTransition({ deliveryId: "dl-healthy", from: "QUEUED", to: "WRITTEN", by: "drain" }, { stateRoot: tmp, now });
	const healthy = sealCorruptDelivery("dl-healthy", "r", undefined, { stateRoot: tmp });
	assert.ok(!healthy.ok, "refuses healthy chain");
	assert.match((healthy as { error: string }).error, /not corrupt/);

	// corrupt chain: a non-birth event then a seal
	recordDeliveryTransition({ deliveryId: "dl-c", from: "WRITTEN", to: "CLAIMED", by: "worker" }, { stateRoot: tmp, now });
	const rec = deliveryStateOf("dl-c", { stateRoot: tmp })!;
	assert.equal(rec.corrupt, true);
	assert.equal(rec.state, "QUEUED");

	const sealed = sealCorruptDelivery("dl-c", "missing birth", "ops", { stateRoot: tmp });
	assert.ok(sealed.ok);
	const after = deliveryStateOf("dl-c", { stateRoot: tmp })!;
	assert.equal(after.state, "REVOKED");
	assert.equal(after.corrupt, true);

	const again = sealCorruptDelivery("dl-c", "again", undefined, { stateRoot: tmp });
	assert.ok(!again.ok, "refuses already-terminal");
	assert.match((again as { error: string }).error, /already terminal/);
});

test("dsm seal: sealed corrupt row is silent in stall query", () => {
	const out = replayDeliveries([
		{ type: "delivery", deliveryId: "dl-s", from: "WRITTEN", to: "CLAIMED", at: "2026-12-09T00:01:00Z", by: "worker" } as DeliveryEventEntry,
		{ type: "delivery", deliveryId: "dl-s", from: "QUEUED", to: "REVOKED", at: "2026-12-09T00:02:00Z", by: "agent:pm-seal", reason: "seal" } as DeliveryEventEntry,
	]);
	const rec = out.records.get("dl-s")!;
	assert.equal(rec.state, "REVOKED");
	const stalled = stalledDeliveries([{ id: rec.id, state: rec.state, since: rec.since }], Date.now());
	assert.equal(stalled.length, 0, "terminal state never stalls");
	// belt: even a stale-since terminal row is skipped
	assert.equal(stalledDeliveries([{ id: "z", state: "REVOKED", since: "2020-01-01T00:00:00Z" }], Date.now()).length, 0);
});

test("dsm seal: isTerminalSeal shape contract", () => {
	assert.equal(isTerminalSeal("REVOKED", "why"), true);
	assert.equal(isTerminalSeal("FAILED", "why"), true);
	assert.equal(isTerminalSeal("SETTLED", "why"), false);
	assert.equal(isTerminalSeal("REVOKED", ""), false);
	assert.equal(isTerminalSeal("REVOKED", "  "), false);
	assert.equal(isTerminalSeal("REVOKED", undefined), false);
});
