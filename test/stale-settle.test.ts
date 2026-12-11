/**
 * stale-settle regression locks (closeout 0d, 2026-12-10).
 *
 * Root cause: the LANDED/SETTLED face was keyed to the downlink poll — once
 * the carrier file was consumed (or the poller died), no code path ever
 * re-derived LANDED from durable facts, so chains stalled in ACCEPTED
 * forever (production dl-mxgxe10v-00c1c1 / dl-mxgxi0ck-008853).
 *
 * Locks:
 *   ① durable-facts derivation: ACCEPTED chain + carrier file gone +
 *     landed text present in the target session file -> sweep advances
 *     ACCEPTED->LANDED->SETTLED (from the event blob + session file only).
 *   ② never ahead of the fact: landed text NOT in the session file ->
 *     chain untouched (stays ACCEPTED for diagnosis).
 *   ③ idempotent: already-SETTLED chains are never touched.
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync as mkd, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";

/** Synthetic /proc row facts for the alive-target negative lock (test ⑦). */
const PROC_PID = 424242;
const PROC_TICKS = "999999";

const ROOT = mkdtempSync(join(tmpdir(), "pps-stale-settle-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = ROOT;
process.env.PI_PPS_EVENTS_PROJECT = "stale-settle-test";
process.env.PI_TAB_ORCHESTRA_REGISTRY = join(ROOT, "tabs.json");
after(() => rmSync(ROOT, { recursive: true, force: true }));

const SID = "11111111-2222-3333-4444-555555555555";
const TEXT = "stale-settle: work the stuck task";

async function seedChain(id: string, sessionId = SID) {
	const { writeDownlink } = await import("../core/tab-env.ts");
	const { recordBirth, recordDeliveryTransition } = await import("../domain/delivery/ledger.ts");
	const dl = writeDownlink(join(ROOT, "mailbox"), {
		targetSessionId: sessionId,
		sender: { label: "stale-test", project: "/p" },
		text: TEXT,
		task: true,
		at: new Date().toISOString(),
	});
	void id;
	recordBirth(dl.id, "spawn", "agent:dispatch(test)", { stateRoot: ROOT, reached: "WRITTEN" });
	recordDeliveryTransition(
		{ deliveryId: dl.id, from: "WRITTEN", to: "ACCEPTED", by: "worker:poll-claim", direction: "down", kind: "downlink", sessionId, project: "stale-settle-test" },
		{ stateRoot: ROOT },
	);
	// Remove the carrier file: the poll-keyed settle face can never see this chain again.
	const { discardDownlink } = await import("../delivery/downlink.ts");
	discardDownlink(join(ROOT, "mailbox"), dl.id);
	return dl.id;
}

function seedSessionFile(id: string, sessionId = SID, withText = true) {
	const dir = join(ROOT, "sessions", "proj-" + id.slice(0, 6));
	mkd(dir, { recursive: true });
	const lines: string[] = [
		JSON.stringify({ type: "session", id: sessionId, timestamp: new Date().toISOString(), cwd: "/p" }),
	];
	if (withText) {
		lines.push(JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: `${TEXT}\n\n[delivery accept:${id}]` }] } }));
	}
	const file = join(dir, `${sessionId}.jsonl`);
	writeFileSync(file, lines.join("\n") + "\n");
	return file;
}

test("stale-settle ①: ACCEPTED + carrier gone + landed text in session file -> LANDED->SETTLED", async () => {
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	const { deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = await seedChain("chain-a");
	seedSessionFile(id);
	const out = settleStaleAccepted({ stateRoot: ROOT, sessionsRoot: join(ROOT, "sessions") });
	assert.ok(out.some((o) => o.id === id && o.from === "ACCEPTED" && o.to === "LANDED"), "LANDED written");
	assert.ok(out.some((o) => o.id === id && o.to === "SETTLED"), "SETTLED written");
	const rec = deriveDeliverySnapshot({ stateRoot: ROOT }).get(id);
	assert.equal(rec?.state, "SETTLED", "terminal state reached from durable facts only");
});

test("stale-settle ②: landed text NOT in session file + LIVE target -> chain untouched (never ahead of the fact)", async () => {
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	const { deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = await seedChain("chain-b");
	seedSessionFile(id, SID, false); // session file exists but lacks the landed text
	// A LIVE target: the synthetic /proc + snapshot + declaration all agree, so
	// the chain legitimately waits for the turn boundary to land/settle.
	const proc = join(ROOT, "proc");
	mkdirSync(join(proc, String(PROC_PID)), { recursive: true });
	writeFileSync(join(proc, String(PROC_PID), "stat"), `${PROC_PID} (pi) S ${Array(18).fill("0").join(" ")} ${PROC_TICKS} 0 0 0\n`);
	const { writeProcDeclare } = await import("../domain/proc-liveness.ts");
	writeProcDeclare({ pid: PROC_PID, startedAt: new Date().toISOString(), startedTicks: PROC_TICKS, currentSession: SID }, ROOT);
	mkdirSync(join(ROOT, "ctl"), { recursive: true });
	writeFileSync(join(ROOT, "ctl", `${SID}.status.json`), JSON.stringify({ pid: PROC_PID, startedTicks: PROC_TICKS }));
	const out = settleStaleAccepted({ stateRoot: ROOT, sessionsRoot: join(ROOT, "sessions"), procRoot: proc });
	assert.equal(out.some((o) => o.id === id), false, "no advance without the landed fact");
	const rec = deriveDeliverySnapshot({ stateRoot: ROOT }).get(id);
	assert.equal(rec?.state, "ACCEPTED", "still ACCEPTED (diagnosable stall, not a fabricated settle)");
});

test("stale-settle ③: idempotent — SETTLED chains never touched", async () => {
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	const { deriveDeliverySnapshot, recordDeliveryTransition } = await import("../domain/delivery/ledger.ts");
	const id = await seedChain("chain-c");
	seedSessionFile(id);
	settleStaleAccepted({ stateRoot: ROOT, sessionsRoot: join(ROOT, "sessions") });
	assert.equal(deriveDeliverySnapshot({ stateRoot: ROOT }).get(id)?.state, "SETTLED");
	// Second sweep must not touch it (no new transitions).
	const eventsBefore = (await import("../domain/delivery/ledger.ts")).readDeliveryEvents(id, { stateRoot: ROOT }).length;
	settleStaleAccepted({ stateRoot: ROOT, sessionsRoot: join(ROOT, "sessions") });
	const eventsAfter = (await import("../domain/delivery/ledger.ts")).readDeliveryEvents(id, { stateRoot: ROOT }).length;
	assert.equal(eventsAfter, eventsBefore, "no duplicate transitions on the settled chain");
	void recordDeliveryTransition;
});

/* ------------------------------------------------------------------ */
/* Post-u4 unit (2026-12-11): consumed chains of dead sessions          */
/* ------------------------------------------------------------------ */

const SID2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

/**
 * The exact production shape (post-u4): the chain was consumed (the origin
 * poll landed the text into the live session and wrote ACCEPTED from a real
 * claim face), but the target session is now DEAD — no pid declaration, no
 * ctl status snapshot — so no live settle face can ever see it again.
 */
async function seedConsumedDeadChain(id: string, sessionId = SID2, opts?: { sessionFile?: boolean; reported?: boolean }) {
	const { writeDownlink, discardDownlink } = await import("../delivery/downlink.ts");
	const { recordBirth, recordDeliveryTransition } = await import("../domain/delivery/ledger.ts");
	const { emitEvent } = await import("../core/events.ts");
	const dl = writeDownlink(join(ROOT, "mailbox"), {
		targetSessionId: sessionId,
		sender: { label: "post-u4-test", project: "/p" },
		text: TEXT,
		task: true,
		at: new Date().toISOString(),
	});
	void id;
	recordBirth(dl.id, "spawn", "agent:dispatch(test)", { stateRoot: ROOT, reached: "WRITTEN" });
	// Landed fact: the origin poll confirmed the text landed (consume event,
	// confirmed="landed-text") and the claim face wrote ACCEPTED.
	emitEvent({ type: "consume", sessionId, downlinkId: dl.id, messageId: dl.id, by: "origin-poll", confirmed: "landed-text" } as never, {});
	recordDeliveryTransition(
		{ deliveryId: dl.id, from: "WRITTEN", to: "ACCEPTED", by: "session_start-claim", direction: "down", kind: "downlink", sessionId, project: "stale-settle-test" },
		{ stateRoot: ROOT },
	);
	discardDownlink(join(ROOT, "mailbox"), dl.id); // consumed: the carrier file is gone
	if (opts?.sessionFile !== false) {
		// Landed text present in the target session file (the U2/U3 landed fact).
		seedSessionFile(dl.id, sessionId);
	}
	if (opts?.reported) {
		// The session ended its turn with a report bound to this delivery.
		emitEvent({ type: "report-ready", sessionId, turnId: "t1", dlId: dl.id, origin: "injected", kind: "结论", by: "tab" } as never, {});
	}
	return dl.id;
}

test("post-u4 ④: consumed + ACCEPTED + dead session + landed text present -> LANDED->SETTLED (normally delivered)", async () => {
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	const { deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = await seedConsumedDeadChain("chain-d");
	const out = settleStaleAccepted({ stateRoot: ROOT, sessionsRoot: join(ROOT, "sessions") });
	assert.ok(out.some((o) => o.id === id && o.to === "SETTLED"), "settled from durable facts");
	assert.equal(deriveDeliverySnapshot({ stateRoot: ROOT }).get(id)?.state, "SETTLED");
});

test("post-u4 ⑤: consumed + ACCEPTED + dead session + text NOT in file + report-ready written -> SETTLED (consumed-then-ended)", async () => {
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	const { deriveDeliverySnapshot, readDeliveryEvents } = await import("../domain/delivery/ledger.ts");
	const id = await seedConsumedDeadChain("chain-e", SID2, { sessionFile: false, reported: true });
	const out = settleStaleAccepted({ stateRoot: ROOT, sessionsRoot: join(ROOT, "sessions") });
	assert.ok(out.some((o) => o.id === id && o.to === "SETTLED" && o.reason === "consumed-then-ended"), `reason stamped: ${JSON.stringify(out)}`);
	const rec = deriveDeliverySnapshot({ stateRoot: ROOT }).get(id);
	assert.equal(rec?.state, "SETTLED");
	assert.equal(rec?.reason, "consumed-then-ended");
	const events = readDeliveryEvents(id, { stateRoot: ROOT });
	assert.ok(events.some((e) => e.to === "SETTLED" && e.reason === "consumed-then-ended"), "reason on the ledger event");
	// No retry/no re-queue/no seal: the only new lines are the LANDED/SETTLED jumps.
	assert.ok(!events.some((e) => (e.to === "REVOKED" || e.to === "FAILED" || e.to === "EXPIRED")), "never sealed");
});

test("post-u4 ⑥: consumed + ACCEPTED + dead session + no landed text + no report -> SETTLED (target-gone)", async () => {
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	const { deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = await seedConsumedDeadChain("chain-f", SID2, { sessionFile: false });
	const out = settleStaleAccepted({ stateRoot: ROOT, sessionsRoot: join(ROOT, "sessions") });
	assert.ok(out.some((o) => o.id === id && o.to === "SETTLED" && o.reason === "target-gone"), `reason stamped: ${JSON.stringify(out)}`);
	assert.equal(deriveDeliverySnapshot({ stateRoot: ROOT }).get(id)?.reason, "target-gone");
});

test("post-u4 ⑦: alive target keeps chain untouched (dead-session settle is for dead sessions only)", async () => {
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	const { deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = await seedConsumedDeadChain("chain-g", SID2, { sessionFile: false });
	// Resurrect the target: a synthetic /proc with a live pid + a status snapshot
	// + a proc declaration that all agree (the four-step check passes = alive).
	const proc = join(ROOT, "proc");
	mkdirSync(join(proc, String(PROC_PID)), { recursive: true });
	writeFileSync(join(proc, String(PROC_PID), "stat"), `${PROC_PID} (pi) S ${Array(18).fill("0").join(" ")} ${PROC_TICKS} 0 0 0\n`);
	const { writeProcDeclare } = await import("../domain/proc-liveness.ts");
	writeProcDeclare({ pid: PROC_PID, startedAt: new Date().toISOString(), startedTicks: PROC_TICKS, currentSession: SID2 }, ROOT);
	mkdirSync(join(ROOT, "ctl"), { recursive: true });
	writeFileSync(join(ROOT, "ctl", `${SID2}.status.json`), JSON.stringify({ pid: PROC_PID, startedTicks: PROC_TICKS }));
	const out = settleStaleAccepted({ stateRoot: ROOT, sessionsRoot: join(ROOT, "sessions"), procRoot: proc });
	assert.equal(out.some((o) => o.id === id), false, "live target is never swept");
	assert.equal(deriveDeliverySnapshot({ stateRoot: ROOT }).get(id)?.state, "ACCEPTED");
});
