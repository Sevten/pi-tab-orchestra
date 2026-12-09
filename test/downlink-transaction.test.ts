/**
 * downlink landing transaction unit tests (DSM M3, 2026-12-08; successor of
 * the 2026-11-20 transactional-injection unit).
 *
 * Acceptance mapping:
 *   ① confirm-before-delete (failed confirm keeps the file) -> tx-consume-retained / tx-confirm-deletes
 *   ② compaction simulation (no landing, idle gate) -> reinjection idempotent -> tx-compaction-reinject
 *   ③ consume/retry event assertions -> tx-events
 *   ④ exactly-once landing (poll layer) -> tx-exactly-once-landed
 *   ⑤ dl-pending RETIRED: no pending marker is ever written; injection
 *     traces are landed-text / confirm / revoke only (deletion-list lock)
 *   ⑥ fromIndex scan: landed detection slices from the accept-time index
 *   ⑦ revoke fourth state: dl-revoke closes injected-but-not-landed
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, tmpdir as stateTmpdir } from "node:os";
import { mkdtempSync as mkStateTmp, rmSync as rmState } from "node:fs";
import { join } from "node:path";
import { test, after as afterAll } from "node:test";
import { writeDownlink, listDownlinksFor } from "../delivery/downlink.ts";
import { startPolling } from "../delivery/mailbox.ts";
import {
	processDownlinkTx,
	downlinkAlreadyInjected,
	messageTextInEntries,
	landedIndex,
	collectConfirmedIds,
	collectRevokedIds,
	DL_CONFIRM_ENTRY,
	DL_REVOKE_ENTRY,
	downlinkInjectionState,
	type EntryLike,
} from "../delivery/downlink-transaction.ts";

// Event write path needs an explicit state root (never the production root).
const TEST_STATE_ROOT = mkStateTmp(join(stateTmpdir(), "pps-dl-tx-state-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = TEST_STATE_ROOT;
process.env.PI_PPS_EVENTS_PROJECT = process.env.PI_PPS_EVENTS_PROJECT ?? "test-junk";
afterAll(() => rmState(TEST_STATE_ROOT, { recursive: true, force: true }));

const FROM = { label: "origin", project: "/p", sessionId: "origin-session" };

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-dl-tx-"));
}

/** Minimal tx environment: injectable injector, controllable entries. */
function makeEnv(entries: EntryLike[], injectError?: Error) {
	const events: Record<string, unknown>[] = [];
	// Markers are appended into the same entries array (simulates pi.appendEntry).
	const entriesMut = [...entries];
	let injectCount = 0;
	return {
		entries: entriesMut,
		events,
		injectCount: () => injectCount,
		opts: {
			getEntries: () => entriesMut,
			inject: (dl: { text: string }) => {
				if (injectError) throw injectError;
				injectCount++;
				entriesMut.push({ type: "message", message: { role: "user", content: `[downlink from dispatcher /p] ${dl.text}` } });
			},
			appendConfirm: (id: string) => entriesMut.push({ type: "custom", customType: DL_CONFIRM_ENTRY, data: { downlinkId: id, at: new Date().toISOString() } }),
			discard: () => {}, // deletion is the poll layer's (as in production)
			pending: () => true,
			emit: (ev: Record<string, unknown>) => events.push(ev),
		},
	};
}

const DL = { kind: "downlink", targetSessionId: "tab-s", sender: FROM, text: "事务化任务书正文", at: "t" } as const;

test("tx-confirm-deletes: landed (text in entries) -> consumed + confirm + consume event", () => {
	const entries: EntryLike[] = [
		{ type: "message", message: { role: "user", content: "[downlink from dispatcher /p] 事务化任务书正文" } },
	];
	const { opts, events, entries: merged } = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-confirm" }, opts);
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "landed");
	assert.ok(collectConfirmedIds(merged).has("dl-confirm"));
	assert.equal(events.filter((e) => e["type"] === "consume").length, 1);
	assert.equal(events[0]!["by"], "origin-poll");
});

test("tx-confirm-deletes b: already-confirmed + leftover file -> compensating delete (consumed)", () => {
	const entries: EntryLike[] = [
		{ type: "custom", customType: DL_CONFIRM_ENTRY, data: { downlinkId: "dl-res", at: "t" } },
	];
	let discarded = 0;
	const { opts, events } = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-res" }, { ...opts, discard: () => discarded++ });
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "already-confirmed");
	assert.equal(discarded, 1);
	assert.equal(events.length, 0, "no duplicate consume event (idempotent close)");
});

test("tx-consume-retained: inject throws -> retry, file kept (poll layer does not discard)", async () => {
	const dir = tempDir();
	try {
		const dl = writeDownlink(dir, { targetSessionId: "tab-s", sender: FROM, text: "会失败的任务", at: "t" });
		const seen: string[] = [];
		const h = startPolling({
			dir,
			intervalMs: 5,
			getSessionId: () => "tab-s",
			onMail: () => {},
			onDownlink: () => {
				seen.push("attempt");
				throw new Error("inject failed");
			},
			setTimer: (fn, ms) => setInterval(fn, ms),
		});
		await new Promise((r) => setTimeout(r, 30));
		h.stop();
		assert.ok(seen.length >= 1, "at least one injection attempt");
		assert.equal(listDownlinksFor(dir, "tab-s").length, 1, "file kept on failed confirm (reinject face)");
		void dl;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tx-compaction-reinject: no landing + idle gate -> reinject once; closed gate never duplicates", () => {
	// Compaction-swallowed shape: file present, text never landed, no confirm.
	// The injector here does NOT append the text (compaction swallowed it).
	const events: Record<string, unknown>[] = [];
	const entriesMut: EntryLike[] = [{ type: "message", message: { role: "user", content: "别的输入" } }];
	let injectCount = 0;
	let gateOpen = true;
	const bump = (): number => ++injectCount;
	const opts = {
		getEntries: () => entriesMut,
		inject: () => {
			bump(); // text swallowed: entries unchanged
		},
		appendConfirm: (id: string) => entriesMut.push({ type: "custom", customType: DL_CONFIRM_ENTRY, data: { downlinkId: id, at: new Date().toISOString() } }),
		discard: () => {},
		pending: () => true,
		emit: (ev: Record<string, unknown>) => events.push(ev),
		mayReinject: () => gateOpen,
	};
	const r1 = processDownlinkTx({ ...DL, id: "dl-swallow", text: "被吞的任务书" }, opts);
	assert.equal(r1.state, "retry");
	assert.equal(r1.reason, "injected-await-landing");
	assert.equal(injectCount, 1, "injected once");
	// Gate closed (turn running) -> never pour duplicates into the queue.
	gateOpen = false;
	const r2 = processDownlinkTx({ ...DL, id: "dl-swallow", text: "被吞的任务书" }, opts);
	assert.equal(r2.state, "retry");
	assert.equal(r2.reason, "awaiting-landing");
	assert.equal(injectCount, 1, "no duplicate injection while the gate is closed");
});

test("tx-events: consume/retry event assertions across tx paths", () => {
	// landed -> consume(by origin-poll)
	const a = makeEnv([{ type: "message", message: { role: "user", content: "hello tx" } }]);
	processDownlinkTx({ ...DL, id: "dl-e1", text: "hello tx" }, a.opts);
	assert.deepEqual(
		a.events.map((e) => [e["type"], e["by"], e["messageId"]]),
		[["consume", "origin-poll", "dl-e1"]],
	);
	// inject throws -> downlink/retry with error
	const b = makeEnv([], new Error("boom"));
	processDownlinkTx({ ...DL, id: "dl-e2" }, b.opts);
	assert.deepEqual(
		b.events.map((e) => [e["type"], e["subtype"], e["error"]]),
		[["downlink", "retry", "boom"]],
	);
	// injected-await-landing -> downlink/retry (ACCEPTED face is the ledger's)
	const c = makeEnv([]);
	processDownlinkTx({ ...DL, id: "dl-e3" }, c.opts);
	assert.deepEqual(
		c.events.map((e) => [e["type"], e["subtype"], e["note"]]),
		[["downlink", "retry", "injected-await-landing"]],
	);
});

test("tx-exactly-once-landed: file kept until confirmed, deleted once after", async () => {
	const dir = tempDir();
	try {
		writeDownlink(dir, { targetSessionId: "tab-s", sender: FROM, text: "恰好一次落地的任务", at: "t" });
		const seen: string[] = [];
		let landed = false;
		const h = startPolling({
			dir,
			intervalMs: 5,
			getSessionId: () => "tab-s",
			onMail: () => {},
			onDownlink: () => {
				seen.push("attempt");
				return landed ? "consumed" : "retry";
			},
			setTimer: (fn, ms) => setInterval(fn, ms),
		});
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(seen.length >= 1);
		assert.equal(listDownlinksFor(dir, "tab-s").length, 1, "kept before confirm");
		const before = seen.length;
		landed = true;
		await new Promise((r) => setTimeout(r, 20));
		h.stop();
		assert.equal(listDownlinksFor(dir, "tab-s").length, 0, "deleted only after confirm");
		assert.equal(seen.length, before + 1, "closed exactly once");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tx-exactly-once-landed b: file gone after consume, no re-injection", async () => {
	const dir = tempDir();
	try {
		const dl = writeDownlink(dir, { targetSessionId: "tab-s", sender: FROM, text: "once", at: "t" });
		const seen: string[] = [];
		const h = startPolling({
			dir,
			intervalMs: 5,
			getSessionId: () => "tab-s",
			onMail: () => {},
			onDownlink: () => {
				seen.push("attempt");
				return "consumed";
			},
			setTimer: (fn, ms) => setInterval(fn, ms),
		});
		await new Promise((r) => setTimeout(r, 30));
		h.stop();
		assert.equal(seen.length, 1);
		assert.equal(listDownlinksFor(dir, "tab-s").length, 0);
		void dl;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tx-helpers: messageTextInEntries covers string and content-array shapes", () => {
	const entries: EntryLike[] = [
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "前缀：the-target-text" }] } },
	];
	assert.equal(messageTextInEntries(entries, "the-target-text"), true);
	assert.equal(messageTextInEntries(entries, "不存在的正文"), false);
});

test("tx-fromIndex: landed scan slices from the accept-time index (append-only invariant)", () => {
	const entries: EntryLike[] = [
		{ type: "message", message: { role: "user", content: "compaction summary mentions the-target-text falsely" } }, // pre-accept noise
		{ type: "custom", customType: DL_CONFIRM_ENTRY, data: { downlinkId: "other", at: "t" } },
		{ type: "message", message: { role: "user", content: "[downlink from dispatcher /p] the-target-text" } },
	];
	// whole-scan would hit the compaction summary; fromIndex=2 misses it
	assert.equal(messageTextInEntries(entries, "the-target-text", 0), true);
	assert.equal(messageTextInEntries(entries, "the-target-text", 2), true);
	assert.equal(messageTextInEntries(entries, "the-target-text", 3), false, "beyond the landed entry: miss");
	assert.equal(landedIndex(entries, "the-target-text", 1), 2);
	assert.equal(landedIndex(entries, "the-target-text", 3), -1);
});

test("tx-dl-pending-retired: no pending marker type exists and no write path writes it", async () => {
	// The module no longer exports DL_PENDING_ENTRY / writePendingMarker /
	// makeTestMarkerSink (deletion-list lock).
	const mod = await import("../delivery/downlink-transaction.ts");
	for (const gone of ["DL_PENDING_ENTRY", "writePendingMarker", "makeTestMarkerSink", "reconcilePendingMarkers"] as const) {
		assert.equal(gone in mod, false, `${gone} retired`);
	}
	// Injection traces: only landed / confirm / revoke can make a tx skip.
	const entries: EntryLike[] = [{ type: "message", message: { role: "user", content: "x" } }];
	const st = downlinkInjectionState(entries, "dl-x", "never-landed");
	assert.deepEqual(Object.keys(st).sort(), ["confirmed", "landed", "revoked"], "pending face gone from the injection state");
	// clean session: nothing injected
	assert.equal(downlinkAlreadyInjected([], "dl-y", "t"), false);
});

test("tx-no-double-delivery: landed text consumes even with the reinject gate open", () => {
	const entries: EntryLike[] = [
		{ type: "message", message: { role: "user", content: "[downlink from dispatcher /p] 已落地任务" } },
	];
	const { opts, injectCount } = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-dd", text: "已落地任务" }, { ...opts, mayReinject: () => true });
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "landed");
	assert.equal(injectCount(), 0, "no duplicate injection");
});

/* ---------- claim vs poll race dedup (2026-11-21 shape, DSM relock) ---------- */

test("tx-claim-race a: landed text -> downlinkAlreadyInjected true, claim skips", () => {
	const entries: EntryLike[] = [
		{ type: "message", message: { role: "user", content: "[downlink from dispatcher /p] 竞态任务书" } },
	];
	assert.equal(downlinkAlreadyInjected(entries, "dl-race", "竞态任务书"), true);
	const { opts, injectCount, events } = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-race", text: "竞态任务书" }, opts);
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "landed");
	assert.equal(injectCount(), 0);
	assert.equal(events.filter((e) => e["type"] === "consume").length, 1);
});

test("tx-claim-race b: clean session -> claim passes; injected-await-landing does NOT mark the session", () => {
	// With dl-pending retired, an injected-but-not-landed copy leaves NO
	// session trace - the ACCEPTED face is the event ledger. The claim dedup
	// face therefore relies on landed/confirm/revoke traces only; the poll
	// tick keeps the file until landing closes it (mayReinject gate guards
	// the duplicate-injection face).
	assert.equal(downlinkAlreadyInjected([], "dl-race2", "竞态2"), false);
});

/* ---------- revoke fourth state (2026-12-07 shape, DSM relock) ---------- */

test("revoke-fourth-state: dl-revoke marker closes the tx, poll discards with zero injection", () => {
	const entries: EntryLike[] = [
		{ type: "custom", customType: DL_REVOKE_ENTRY, data: { downlinkId: "dl-4s1", at: "t" } },
	];
	const env = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-4s1", text: "撤回的任务书" }, env.opts);
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "revoked");
	assert.equal(env.injectCount(), 0, "a revoked downlink is never re-injected (zero perception)");
	assert.ok(env.events.some((e) => e["type"] === "downlink" && e["subtype"] === "skip" && e["note"] === "revoked-skip"), "skip event recorded");
	const st = downlinkInjectionState(entries, "dl-4s1", "撤回的任务书");
	assert.equal(st.revoked, true);
	assert.equal(collectRevokedIds(entries).has("dl-4s1"), true);
	// claim path: revoked trace always skips
	assert.equal(downlinkAlreadyInjected(entries, "dl-4s1", "撤回的任务书"), true);
});

test("revoke-fourth-state b: revoked trace alone skips the claim (any text)", () => {
	const entries: EntryLike[] = [
		{ type: "custom", customType: DL_REVOKE_ENTRY, data: { downlinkId: "dl-4s3", at: "t" } },
	];
	assert.equal(downlinkAlreadyInjected(entries, "dl-4s3", "正文X"), true);
});
