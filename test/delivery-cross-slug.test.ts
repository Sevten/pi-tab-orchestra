/**
 * Cross-slug delivery event merge (taskbook loop-followup item 1, root cause):
 *
 * One delivery id's events legitimately span multiple slugs (dispatcher slug
 * for the birth, consuming tab's cwd-derived slug for the claim face). The
 * old per-slug concatenation read the claim BEFORE the birth whenever the
 * tab's slug sorted earlier, which the birth-anchored replay classified as a
 * birthless corrupt chain — production dl-mxhaf44j / dl-mxhkr54z /
 * dl-mxht8xur stalled at WRITTEN past every SLA (2026-12-10).
 *
 * Lock: events from all slugs replay in true event time, so a chain whose
 * claim face lives in an alphabetically-earlier slug still reaches
 * ACCEPTED/LANDED/SETTLED without a corrupt flag.
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";

const ROOT = mkdtempSync(join(tmpdir(), "pps-cross-slug-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = ROOT;
process.env.PI_TAB_ORCHESTRA_REGISTRY = join(ROOT, "tabs.json");
after(() => rmSync(ROOT, { recursive: true, force: true }));

test("claim face in an alphabetically-earlier slug still replays to SETTLED", async () => {
	const { recordDeliveryTransition, deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = "dl-cross-slug-1";
	// Birth into slug "zeta" (dispatcher side), claim into slug "alpha"
	// (consuming tab's cwd-derived slug) — "alpha" < "zeta": the old slug-order
	// concatenation saw the claim first and flagged the chain corrupt.
	recordDeliveryTransition(
		{ deliveryId: id, from: "QUEUED", to: "WRITTEN", by: "agent:dispatch", direction: "down", kind: "spawn", at: "2026-12-10T08:20:53.547Z" },
		{ stateRoot: ROOT, project: "zeta" },
	);
	recordDeliveryTransition(
		{ deliveryId: id, from: "WRITTEN", to: "ACCEPTED", by: "session_start-claim", direction: "down", kind: "downlink", at: "2026-12-10T08:20:57.803Z" },
		{ stateRoot: ROOT, project: "alpha" },
	);
	recordDeliveryTransition(
		{ deliveryId: id, from: "ACCEPTED", to: "LANDED", by: "agent:stale-settle", direction: "down", kind: "spawn", at: "2026-12-10T09:00:00.000Z" },
		{ stateRoot: ROOT, project: "alpha" },
	);
	recordDeliveryTransition(
		{ deliveryId: id, from: "LANDED", to: "SETTLED", by: "agent:stale-settle", direction: "down", kind: "spawn", at: "2026-12-10T09:00:01.000Z" },
		{ stateRoot: ROOT, project: "alpha" },
	);
	const rec = deriveDeliverySnapshot({ stateRoot: ROOT }).get(id);
	assert.equal(rec?.state, "SETTLED", "chain reaches the clean terminal across slugs");
	assert.equal(rec?.corrupt, false, "no corrupt flag: write order reconstructed from event time");
});

test("same-timestamp duplicate claim faces remain idempotent after the merge", async () => {
	const { recordDeliveryTransition, deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = "dl-cross-slug-2";
	recordDeliveryTransition(
		{ deliveryId: id, from: "QUEUED", to: "WRITTEN", by: "agent:dispatch", direction: "down", kind: "spawn" },
		{ stateRoot: ROOT },
	);
	recordDeliveryTransition(
		{ deliveryId: id, from: "WRITTEN", to: "ACCEPTED", by: "worker:poll-claim", direction: "down", kind: "downlink" },
		{ stateRoot: ROOT },
	);
	recordDeliveryTransition(
		{ deliveryId: id, from: "WRITTEN", to: "ACCEPTED", by: "worker:input-hook", direction: "down", kind: "downlink" },
		{ stateRoot: ROOT },
	);
	const rec = deriveDeliverySnapshot({ stateRoot: ROOT }).get(id);
	assert.equal(rec?.state, "ACCEPTED", "duplicate claim faces keep the chain live at ACCEPTED");
});
