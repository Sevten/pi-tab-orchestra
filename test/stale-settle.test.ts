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
import { mkdtempSync, rmSync, writeFileSync, mkdirSync as mkd } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";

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

test("stale-settle ②: landed text NOT in session file -> chain untouched (never ahead of the fact)", async () => {
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	const { deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = await seedChain("chain-b");
	seedSessionFile(id, SID, false); // session file exists but lacks the landed text
	const out = settleStaleAccepted({ stateRoot: ROOT, sessionsRoot: join(ROOT, "sessions") });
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
