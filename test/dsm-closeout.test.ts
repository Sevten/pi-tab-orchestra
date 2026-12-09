/**
 * DSM closeout structural locks (2026-12-09):
 *   1. the legacy B-unit queue row renderer is physically deleted
 *      (renderQueueLines / queueLineOf / renderQueueSuffix / waitedMinFmt);
 *   2. birth-event discipline: every production `writeDownlink(` call site is
 *      followed (or wrapped) by exactly one recordBirth call - "two delivery
 *      paths with two event disciplines" cannot recur.
 */

import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { readFileSync, readdirSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recordBirth, readDeliveryEvents } from "../domain/delivery/ledger.ts";
import { replayDelivery } from "../domain/delivery/state-machine.ts";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pps-closeout-"));
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = tmp;
	process.env["PI_PPS_EVENTS_PROJECT"] = "closeout-test";
	process.env["PI_PPS_EVENTS_FSYNC_MS"] = "0";
});
afterEach(() => {
	delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	delete process.env["PI_PPS_EVENTS_PROJECT"];
	rmSync(tmp, { recursive: true, force: true });
});

const ROOT = process.cwd();

function walkTs(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) {
			if (name === "node_modules" || name === ".git" || name === "docs" || name.startsWith("test")) continue;
			out.push(...walkTs(p));
		} else if (name.endsWith(".ts")) {
			out.push(p);
		}
	}
	return out;
}

test("dsm closeout: legacy queue row renderer deleted (grep = 0)", () => {
	const retiredSymbols = ["renderQueueLines", "queueLineOf", "renderQueueSuffix", "waitedMinFmt"];
	const hits: string[] = [];
	for (const f of walkTs(ROOT)) {
		const src = readFileSync(f, "utf8");
		for (const sym of retiredSymbols) if (src.includes(sym)) hits.push(`${f}: ${sym}`);
	}
	assert.deepEqual(hits, [], `retired queue renderer symbols must be gone: ${hits.join(", ")}`);
});

test("dsm closeout: every production writeDownlink call site has exactly one birth write", () => {
	// Production files that call writeDownlink. Each occurrence of
	// `writeDownlink(` in these files must be paired with exactly one
	// recordBirth call in the same file (per-call-site, not per-file: the
	// pairing is line-proximity based - recordBirth within 40 lines after the
	// call, covering wrapped and immediate shapes).
	const productionFiles = [
		"index.ts",
		"dispatch/dispatch.ts",
		"tools/communication.ts",
		"tools/route.ts",
		"delivery/revoke.ts",
	];
	const failures: string[] = [];
	for (const rel of productionFiles) {
		const src = readFileSync(join(ROOT, rel), "utf8");
		const lines = src.split("\n");
		let callIdx = -1;
		for (let i = 0; i < lines.length; i++) {
			if (lines[i].includes("writeDownlink(")) {
				if (callIdx >= 0) failures.push(`${rel}:${i + 1}: multiple writeDownlink call sites in one file need per-site accounting`);
				callIdx = i;
			}
		}
		if (callIdx < 0) {
			failures.push(`${rel}: no writeDownlink call site (file list stale, update the lock)`);
			continue;
		}
		// exactly one recordBirth call within the pairing window after the call
		let births = 0;
		for (let i = callIdx; i < Math.min(lines.length, callIdx + 40); i++) {
			if (lines[i].includes("recordBirth(")) births++;
		}
		if (births !== 1) failures.push(`${rel}: writeDownlink at line ${callIdx + 1} paired with ${births} recordBirth calls (want exactly 1)`);
	}
	assert.deepEqual(failures, [], failures.join("; "));
});

test("dsm closeout: recordBirth writes the QUEUED birth event (unit)", () => {
	recordBirth("dl-birth-unit-1", "spawn", "agent:dispatch(sid-x)");
	const evs = readDeliveryEvents("dl-birth-unit-1");
	assert.equal(evs.length, 1);
	const ev = evs[0] as Record<string, unknown>;
	assert.equal(ev["from"], "QUEUED");
	assert.equal(ev["to"], "QUEUED");
	assert.equal(ev["by"], "agent:dispatch(sid-x)");
	assert.equal(ev["kind"], "spawn");
	assert.equal(ev["direction"], "down");
});

test("dsm closeout: birth-first chain replays non-corrupt (runDispatch face)", async () => {
	// The production bug (dl-mxfjz5if-00de40): a spawn downlink without a birth
	// event made WRITTEN the first event -> corrupt replay. With recordBirth
	// first, the same chain replays clean.
	recordBirth("dl-birth-unit-2", "spawn", "agent:dispatch(sid-y)");
	const { recordDeliveryTransition } = await import("../domain/delivery/ledger.ts");
	// worker-side consumption faces on the bus id (legal chain from QUEUED)
	recordDeliveryTransition({ deliveryId: "dl-birth-unit-2", from: "QUEUED", to: "ADMITTED", by: "agent:gate" });
	recordDeliveryTransition({ deliveryId: "dl-birth-unit-2", from: "ADMITTED", to: "WRITTEN", by: "agent:tab" });
	recordDeliveryTransition({ deliveryId: "dl-birth-unit-2", from: "WRITTEN", to: "CLAIMED", by: "agent:tab" });
	const evs = readDeliveryEvents("dl-birth-unit-2");
	const rec = replayDelivery(
		"dl-birth-unit-2",
		evs.map((e) => e as Parameters<typeof replayDelivery>[1][number]),
	);
	assert.ok(rec, "replay must produce a record");
	assert.equal(rec!.corrupt, false, `chain must not be corrupt (state ${rec!.state})`);
	assert.equal(rec!.state, "CLAIMED");
});
