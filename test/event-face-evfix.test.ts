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

import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { readQueue, writeQueue, enqueue, emptyQueue } from "../domain/dir-queue.ts";
import { runQueueDrain, type QueueDrainDeps } from "../domain/dir-queue-runner.ts";
import { takeQueued } from "../domain/dir-queue-wiring.ts";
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

function dirQueueEvents(stateRoot = tmp): { action?: string; queueId?: string; note?: string; queueKind?: string; dirtyOk?: boolean }[] {
	const eventsDir = join(stateRoot, "events");
	const out: { action?: string; queueId?: string; note?: string; queueKind?: string; dirtyOk?: boolean }[] = [];
	for (const slug of existsSync(eventsDir) ? readdirSync(eventsDir) : []) {
		for (const e of readEvents(join(eventsDir, slug))) {
			if (e.type === "system" && (e as { subtype?: string }).subtype === "dir-queue") {
				out.push(e as never);
			}
		}
	}
	return out;
}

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

/* 2. physical queue mutations are observable --------------------------- */

test("evfix·takeQueued emits a dir-queue taken event (F5: P22's silent exit path)", () => {
	const q = emptyQueue();
	enqueue(q, { lockKey: "/repo", kind: "steer", payload: { kind: "steer", tabRef: "T9", text: "x" }, dispatcherSessionId: "disp" }, new Date().toISOString());
	writeQueue(q);
	const { entry } = takeQueued("P1");
	assert.ok(entry, "entry removed");
	assert.equal(readQueue().entries.length, 0);
	const evs = dirQueueEvents();
	const taken = evs.find((e) => e.action === "taken" && e.queueId === "P1");
	assert.ok(taken, "taken event emitted");
	assert.equal(taken?.queueKind, "steer");
});

test("evfix·runner: orphan mark emits (F6), long-wait stamp emits (F6), dirtyOk carries on dequeued", async () => {
	// orphan: dispatcher session file gone
	const q = emptyQueue();
	enqueue(q, { lockKey: "/r1", kind: "steer", payload: { kind: "steer", tabRef: "T1", text: "x" }, dispatcherSessionId: "dead-sess" }, new Date().toISOString());
	writeQueue(q);
	const deps: QueueDrainDeps = {
		holderOf: async () => null,
		isIdle: () => true,
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		sessionFileOf: () => join(tmp, "missing.jsonl"),
		fileExists: () => false,
	};
	const r1 = await runQueueDrain(deps);
	assert.equal(r1.marked.length, 1);
	assert.ok(dirQueueEvents().some((e) => e.action === "orphan-marked" && e.queueId === "P1"), "orphan-marked event emitted");

	// long-wait: waiting entry older than QUEUE_LONG_WAIT_MS
	const q2 = emptyQueue();
	enqueue(q2, { lockKey: "/r2", kind: "steer", payload: { kind: "steer", tabRef: "T2", text: "x" }, dispatcherSessionId: "alive" }, new Date(Date.now() - 31 * 60_000).toISOString());
	writeQueue(q2);
	const holder = { sessionId: "s1", tmuxWindowId: "@1", label: "main", cwd: "/r2" };
	await runQueueDrain({
		...deps,
		holderOf: async () => holder,
		isIdle: () => false, // holder in-turn -> stays queued, long-wait fires
		sessionFileOf: () => join(tmp, "alive.jsonl"),
		fileExists: () => true,
	});
	assert.ok(dirQueueEvents().some((e) => e.action === "long-wait" && e.queueId === "P1"), "long-wait event emitted");
	assert.ok(readQueue().entries[0]?.waitingSince, "waitingSince stamped");

	// dirtyOk release: dirty tree + dirtyOk -> dequeued with the flag
	const q3 = emptyQueue();
	enqueue(q3, { lockKey: "/r3", kind: "steer", payload: { kind: "steer", tabRef: "T3", text: "x" }, dispatcherSessionId: "alive", dirtyOk: true }, new Date().toISOString());
	writeQueue(q3);
	await runQueueDrain({
		holderOf: async () => holder,
		isIdle: () => true,
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		git: async (args) => (args[0] === "status" ? { code: 0, stdout: "?? f\n" } : { code: 0, stdout: "" }),
	});
	const ev = dirQueueEvents().find((e) => e.action === "dequeued" && e.queueId === "P1");
	assert.ok(ev, "dequeued event emitted");
	assert.equal(ev?.dirtyOk, true, "dequeued event carries dirtyOk");
	assert.equal(readQueue().entries.length, 0);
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

/* 4. P22 shape end-to-end: queued steer -> idle holder -> next drain tick delivers */

test("evfix·P22-shape: queued steer + idle holder -> real drainQueues delivers and dequeued event lands", async () => {
	// Full production deps face (same harness as the dqfix wiring lock): live
	// registry row + live ctl socket answering getState(isIdle=true) + isolated
	// mailbox; real emitEvent, real runQueueDrain, real writeQueue.
	const { drainQueues } = await import("../delivery/dir-queue-drain.ts");
	const reg = join(tmp, "tabs.json");
	writeFileSync(reg, JSON.stringify({ tabs: [{ windowId: "@1", label: "w1", project: "/repo", cwd: "/repo", sessionId: "s1", createdAt: "t" }] }));
	process.env["PI_TAB_ORCHESTRA_REGISTRY"] = reg;
	const mailbox = join(tmp, "mailbox");
	mkdirSync(mailbox, { recursive: true });
	process.env["PI_TAB_ORCHESTRA_MAILBOX"] = mailbox;
	const { ctlSocketPath } = await import("../domain/snapshot.ts");
	const net = await import("node:net");
	const sockPath = ctlSocketPath("s1");
	mkdirSync(dirname(sockPath), { recursive: true });
	try { rmSync(sockPath, { force: true }); } catch { /* not present */ }
	const steered: string[] = [];
	const srv = net.createServer((sock) => {
		sock.on("data", (chunk) => {
			const line = String(chunk).trim();
			if (line.includes("getState")) {
				sock.write(JSON.stringify({ type: "response", command: "getState", success: true, data: { isIdle: true } }) + "\n");
			} else if (line.includes("steer")) {
				steered.push(line);
				sock.write(JSON.stringify({ type: "response", command: "steer", success: true, data: {} }) + "\n");
			}
		});
	});
	await new Promise<void>((r) => srv.listen(sockPath, () => r()));
	try {
		// P22 shape: steer entry waiting on a lock held by an idle worktree worker.
		const q = emptyQueue();
		enqueue(q, { lockKey: "/repo", kind: "steer", payload: { kind: "steer", tabRef: "w1", text: "[drain e2e probe]" }, dispatcherSessionId: "disp-e2e" }, new Date().toISOString());
		writeQueue(q);
		const res = await drainQueues(async () => { throw new Error("dispatch must not fire for steer"); });
		assert.equal(res.dequeued, 1, "steer dequeued on this tick");
		assert.equal(readQueue().entries.length, 0, "queue emptied");
		assert.equal(steered.length, 1, "steer delivered over ctl");
		assert.ok(dirQueueEvents().some((e) => e.action === "dequeued" && e.queueKind === "steer" && e.queueId === "P1"), "dequeued event present (P22 shape locked)");
	} finally {
		srv.close();
	}
});
