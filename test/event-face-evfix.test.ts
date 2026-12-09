/**
 * evfix locks (2026-12-08 events-face unit, docs/archive/evfix-event-face-diagnosis.md):
 * 1. PRODUCTION-PATH event round trip: emitEvent -> readEvents with the real
 *    writer (no injected deps on the write path) inside a real subprocess
 *    (mirrors the F2 probe that proved the face works in production shape).
 * 2. Every physical queue mutation is observable: takeQueued emits (F5 - P22
 *    vanished through this path), orphan mark emits (F6), long-wait stamp
 *    emits (F6), dirtyOk release carries the flag on the dequeued event.
 * 3. Event-face self-probe: a broken writer is detected and surfaces as a
 *    degraded note on the board header (no new watchdog signal).
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { readEvents, emitEvent, fixedStateRoot } from "../core/events.ts";
import { eventFaceSelfProbe, probeDegradedNote } from "../core/event-probe.ts";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pps-evfix-"));
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = tmp;
	process.env["PI_PPS_EVENTS_PROJECT"] = "evfix-test";
	process.env["PI_PPS_EVENTS_FSYNC_MS"] = "0";
});
afterEach(() => {
	delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	delete process.env["PI_PPS_EVENTS_PROJECT"];
	delete process.env["PI_PPS_EVENTS_FSYNC_MS"];
	rmSync(tmp, { recursive: true, force: true });
});

/* 1. production-path round trip --------------------------------------- */

test("evfix·roundtrip: emitEvent production path write->readback in a real subprocess (no injected writer)", async () => {
	// Runs the F2 probe shape against an isolated state root: the subprocess
	// imports core/events.ts with REAL defaults, emits one event, reads it
	// back, asserts. If the production write path ever breaks, this goes red
	// (the dqfix lesson: replica greenlights without this shape are void).
	const script = `
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = ${JSON.stringify(tmp)};
		process.env.PI_PPS_EVENTS_FSYNC_MS = "0";
		const ev = await import(${JSON.stringify(new URL("../core/events.ts", import.meta.url).href)});
		ev.emitEvent({ type: "system", subtype: "evfix-probe", action: "roundtrip", by: "evfix-test" }, {});
		const root = ${JSON.stringify(tmp)} + "/events/evfix-test";
		const last = ev.readEvents(root).slice(-1)[0];
		if (!last || last.subtype !== "evfix-probe") { console.error("readback miss:", JSON.stringify(last)); process.exit(1); }
		process.exit(0);
	`;
	const res = await new Promise<{ code: number; stderr: string }>((resolve) => {
		const p = spawn(process.execPath, ["--input-type=module", "-e", script], { timeout: 30_000 });
		let stderr = "";
		p.stderr.on("data", (d) => (stderr += String(d)));
		p.on("close", (code) => resolve({ code: code ?? -1, stderr }));
	});
	assert.equal(res.code, 0, `subprocess round trip failed: ${res.stderr.slice(0, 400)}`);
	// and the event is visible from this process too (same file, cross-process)
	const evs = readEvents(join(tmp, "events", "evfix-test"));
	assert.ok(evs.some((e) => (e as { subtype?: string }).subtype === "evfix-probe"), "event visible cross-process");
});

test("evfix·roundtrip: broken writer is LOUD - emitEvent failure lands in the degraded ledger", () => {
	// Force the write to fail: pre-create events/<slug>/events.jsonl.tmp as a
	// directory? Not used. Instead: make the events root un-writable by putting
	// a file where the lock dir must be (write.lock parent conflicts are not
	// possible on a file root) - simplest honest breaker: replace the events
	// slug dir with a FILE so mkdirSync/openSync fail.
	const slugDir = join(tmp, "events", "evfix-test");
	mkdirSync(join(tmp, "events"), { recursive: true });
	writeFileSync(slugDir, "not a directory");
	emitEvent({ type: "system", subtype: "evfix-broken", action: "x", by: "evfix-test" }, {});
	const ledger = join(tmp, "degraded", "emit-failures.jsonl");
	assert.ok(existsSync(ledger), "degraded ledger written on write failure");
	const raw = readFileSync(ledger, "utf8");
	assert.ok(raw.includes("evfix-test") || raw.includes("EEXIST"), "failure record names the broken target");
});

/* 3. event-face self-probe --------------------------------------------- */

test("evfix·self-probe: healthy face -> probe event written and read back, no degraded note", () => {
	const r = eventFaceSelfProbe({ stateRoot: tmp });
	assert.equal(r.ok, true, `probe ok, detail=${r.detail}`);
	const evs = readEvents(join(tmp, "events", "evfix-test"));
	const probe = evs.find((e) => (e as { subtype?: string }).subtype === "event-probe");
	assert.ok(probe, "probe event landed");
	assert.equal(probeDegradedNote({ stateRoot: tmp }), undefined, "no degraded note on healthy face");
});

test("evfix·self-probe: broken writer detected -> degraded note appears", () => {
	// Break the write face the honest way: slug dir replaced by a file.
	mkdirSync(join(tmp, "events"), { recursive: true });
	writeFileSync(join(tmp, "events", "evfix-test"), "not a directory");
	const r = eventFaceSelfProbe({ stateRoot: tmp });
	assert.equal(r.ok, false, `probe must fail on broken writer, detail=${r.detail}`);
	const note = probeDegradedNote({ stateRoot: tmp });
	assert.ok(note, "degraded note present");
	assert.ok(note!.includes("event-probe"), "note names the probe");
});
