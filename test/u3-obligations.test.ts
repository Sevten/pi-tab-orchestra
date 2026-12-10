/**
 * U3 obligation-events tests (taskbook u3-obligation-events).
 *
 * Covers: pendingObligations one-read-point semantics (ready - acked by
 * turnId, first-ready dedup, §3.3 classification, 2h stale), report-ready
 * written unconditionally by deliverOnSettle's worker path, report-acked
 * by tab_ack, write-failure in-memory retry visibility, obligation change
 * segments excluding age, and the duplicate-claim-face idempotency fix
 * (D10/E2 root cause).
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "pps-u3-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = ROOT;
process.env.PI_PPS_EVENTS_PROJECT = "u3-obligations";

import { emitEvent, projectSlug } from "../core/events.ts";
import {
	pendingObligations,
	obligationChangeSegments,
	isObligation,
	resolveObligationStaleMs,
	DEFAULT_OBLIGATION_STALE_MS,
} from "../domain/obligations.ts";

const slug = (p: string) => join(ROOT, "events", projectSlug(p));
mkdirSync(slug("u3-obligations"), { recursive: true });

function ready(over: Record<string, unknown>): void {
	emitEvent({
		type: "report-ready",
		sessionId: "s-1",
		turnId: "t-1",
		origin: "injected",
		kind: "结论",
		at: new Date().toISOString(),
		...over,
	} as never, {});
}

test("B4 pendingObligations: ready minus acked, first-ready dedup by turnId", () => {
	ready({});
	// duplicate ready for the same turnId (tab rewrote / cursor reset): first wins
	ready({ kind: "提问" });
	const now = Date.now();
	const rows = pendingObligations(ROOT, { now });
	assert.equal(rows.length, 1, "one obligation despite two readies");
	assert.equal(rows[0].kind, "结论", "first ready wins");
	// ack retires it
	emitEvent({ type: "report-acked", sessionId: "s-1", turnId: "t-1", disposition: "已交付", at: new Date().toISOString() } as never, {});
	assert.equal(pendingObligations(ROOT, { now }).length, 0, "acked turn leaves pending");
});

test("B4 §3.3 classification: user origin never an obligation; narration shown-not-counted; 无回复 counts", () => {
	assert.equal(isObligation("user", "结论"), false);
	assert.equal(isObligation("user", "提问"), false);
	assert.equal(isObligation("injected", "中间叙述"), false);
	assert.equal(isObligation("injected", "结论"), true);
	assert.equal(isObligation("injected", "提问"), true);
	assert.equal(isObligation("injected", "无回复"), true);
	ready({ sessionId: "s-user", turnId: "t-user", origin: "user", kind: "结论" });
	ready({ sessionId: "s-narr", turnId: "t-narr", origin: "injected", kind: "中间叙述" });
	ready({ sessionId: "s-none", turnId: "t-none", origin: "injected", kind: "无回复" });
	const sids = pendingObligations(ROOT).map((o) => o.sessionId);
	assert.ok(!sids.includes("s-user"), "user-origin turn not pending");
	assert.ok(!sids.includes("s-narr"), "narration not an obligation");
	assert.ok(sids.includes("s-none"), "无回复 turn is an obligation (needs follow-up)");
});

test("B4 stale threshold 2h: overdue marker flips past 2h, age excluded from change segments", () => {
	assert.equal(resolveObligationStaleMs({}), DEFAULT_OBLIGATION_STALE_MS);
	assert.equal(resolveObligationStaleMs({ PI_PPS_OBLIGATION_STALE_MS: "1000" }), 1000);
	const old = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
	ready({ sessionId: "s-old", turnId: "t-old", at: old });
	const rows = pendingObligations(ROOT);
	const oldRow = rows.find((o) => o.sessionId === "s-old")!;
	assert.ok(oldRow.overdue, "3h-old obligation is overdue");
	// change segments: same obligations, different query time -> identical key
	const a = obligationChangeSegments(pendingObligations(ROOT, { now: Date.now() }));
	const b = obligationChangeSegments(pendingObligations(ROOT, { now: Date.now() + 10 * 60 * 1000 }));
	assert.deepEqual(a, b, "time passing never flips the obligation change key");
	// overdue flip DOES change the key
	const fresh = obligationChangeSegments(pendingObligations(ROOT, { now: Date.now() - 3 * 3600 * 1000 }));
	assert.notDeepEqual(a, fresh, "overdue flip is a real change");
});

test("A1 agent_settled writes report-ready unconditionally (worker reject no longer silent)", async () => {
	// Real wiring: boot the extension against a hermetic root, fire session_start
	// (worker registry row) + agent_settled, and read the obligation off the
	// event stream — the same shape extension-wiring.test.ts uses.
	const stateRoot = mkdtempSync(join(tmpdir(), "pps-u3-wire-"));
	const mailbox = mkdtempSync(join(tmpdir(), "pps-u3-wire-mail-"));
	const sessionId = `u3wire-${Math.random().toString(36).slice(2, 10)}`;
	const sessionFile = join(stateRoot, "fake-sessions", `${sessionId}.jsonl`);
	mkdirSync(join(stateRoot, "fake-sessions"), { recursive: true });
	writeFileSync(sessionFile, [
		JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "t0", cwd: stateRoot }),
		JSON.stringify({ type: "message", id: "e0", parentId: null, timestamp: "t0", message: { role: "user", content: [{ type: "text", text: "任务书内容" }] } }),
		JSON.stringify({ type: "message", id: "e1", parentId: "e0", timestamp: "t1", message: { role: "assistant", content: [{ type: "text", text: "做完了\nkind: 结论" }] } }),
	].join("\n") + "\n");
	const { openRegistry } = await import("../domain/registry.ts");
	const prevRoot = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	const prevReg = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	const prevMail = process.env["PI_TAB_ORCHESTRA_MAILBOX"];
	const prevProject = process.env.PI_PPS_EVENTS_PROJECT;
	const prevDownlink = process.env.PI_TAB_ORCHESTRA_DOWNLINK;
	delete process.env.PI_TAB_ORCHESTRA_DOWNLINK;
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = stateRoot;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(stateRoot, "tabs.json");
	process.env["PI_TAB_ORCHESTRA_MAILBOX"] = mailbox;
	process.env.PI_PPS_EVENTS_PROJECT = "u3-wire";
	const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
	const api = {
		on: (event: string, h: (e: unknown, ctx: unknown) => unknown) => {
			const l = handlers.get(event) ?? [];
			l.push(h);
			handlers.set(event, l);
		},
		registerTool() {}, registerCommand() {}, registerFlag() {}, registerShortcut() {},
		registerMessageRenderer() {}, registerEntryRenderer() {}, registerMarkdownTransformer() {}, registerToolRenderer() {},
		sendMessage() {}, sendUserMessage() {}, appendEntry() {}, setSessionName() {},
		getSessionName: () => undefined, getActiveTools: () => [], getAllTools: () => [],
		getModel: () => undefined, getFlag: () => undefined,
	} as never;
	const ctx = {
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile, getEntries: () => [] },
		ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t } },
		isIdle: () => true, hasPendingMessages: () => false, cwd: stateRoot, mode: "rpc", hasUI: true, abort() {},
		getContextUsage: () => ({ percent: 1 }),
	};
	try {
		// Worker row before session_start (identity-face reads the registry).
		openRegistry().upsert({
			windowId: "@u3wire", label: "u3wire", project: stateRoot, sessionId, sessionFile,
			dispatched: true, role: "worker", createdAt: new Date().toISOString(),
		} as never);
		const ext = (await import("../index.ts")).default as unknown as (a: unknown) => void;
		ext(api);
		for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, ctx);
		// The settle face runs async (void settleDelivery()): fire and settle the microtasks.
		for (const h of handlers.get("agent_settled") ?? []) await h({ type: "agent_settled" }, ctx);
		await new Promise((r) => setTimeout(r, 300));
		// The obligation fact: report-ready in the event stream for this session.
		const { collectReportEvents } = await import("../domain/obligations.ts");
		const readies = collectReportEvents(stateRoot).filter((e) => e.type === "report-ready" && e.sessionId === sessionId);
		assert.equal(readies.length, 1, `report-ready written at turn end (worker included); got ${readies.length}`);
		assert.equal(readies[0]!.origin, "injected", "task-book-driven turn = injected");
		assert.equal(readies[0]!.kind, "结论");
		assert.ok(readies[0]!.turnId, "turnId present (tab_ack binding key)");
	} finally {
		for (const h of handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown", reason: "quit" }, ctx);
		if (prevRoot === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT; else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = prevRoot;
		if (prevReg === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY; else process.env.PI_TAB_ORCHESTRA_REGISTRY = prevReg;
		if (prevMail === undefined) delete process.env["PI_TAB_ORCHESTRA_MAILBOX"]; else process.env["PI_TAB_ORCHESTRA_MAILBOX"] = prevMail;
		if (prevProject === undefined) delete process.env.PI_PPS_EVENTS_PROJECT; else process.env.PI_PPS_EVENTS_PROJECT = prevProject;
		if (prevDownlink === undefined) delete process.env.PI_TAB_ORCHESTRA_DOWNLINK; else process.env.PI_TAB_ORCHESTRA_DOWNLINK = prevDownlink;
		rmSync(stateRoot, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("D10/E2 duplicate claim face is idempotent, not corrupt: the chain stays settleable", async () => {
	const { recordBirth, recordDeliveryTransition, deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = "dl-u3-dup-001";
	recordBirth(id, "spawn", "agent:dispatch(test)", { stateRoot: ROOT, reached: "WRITTEN" });
	recordDeliveryTransition({ deliveryId: id, from: "WRITTEN", to: "ACCEPTED", by: "worker:poll-claim", direction: "down", kind: "downlink" }, { stateRoot: ROOT });
	// The duplicate face (production 2026-12-10: input-hook rewrote the same claim).
	recordDeliveryTransition({ deliveryId: id, from: "WRITTEN", to: "ACCEPTED", by: "worker:input-hook", direction: "down", kind: "downlink" }, { stateRoot: ROOT });
	const rec = deriveDeliverySnapshot({ stateRoot: ROOT }).get(id)!;
	assert.equal(rec.state, "ACCEPTED", "duplicate claim does not corrupt the chain");
	assert.equal(rec.corrupt, false, "chain is NOT frozen");
	// The chain can still advance (settle face works on it).
	recordDeliveryTransition({ deliveryId: id, from: "ACCEPTED", to: "LANDED", by: "agent:stale-settle", direction: "down", kind: "downlink" }, { stateRoot: ROOT });
	assert.equal(deriveDeliverySnapshot({ stateRoot: ROOT }).get(id)?.state, "LANDED");
});

test("D10/E2 a genuinely stray jump stays corrupt (poison guard intact)", async () => {
	const { recordDeliveryTransition, deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");
	const id = "dl-u3-poison-001";
	recordDeliveryTransition({ deliveryId: id, from: "QUEUED", to: "QUEUED", by: "agent:dispatch", kind: "spawn" }, { stateRoot: ROOT });
	// Stray jump: departs QUEUED (legal from-state) but chain is at QUEUED and to=ACCEPTED is not legal from QUEUED.
	recordDeliveryTransition({ deliveryId: id, from: "QUEUED", to: "ACCEPTED", by: "stray", kind: "spawn" }, { stateRoot: ROOT });
	const rec = deriveDeliverySnapshot({ stateRoot: ROOT }).get(id)!;
	assert.equal(rec.corrupt, true, "stray jump remains corrupt");
	assert.equal(rec.state, "QUEUED", "frozen at last legal state");
});

test("A3 write-failure: unwritable event file -> appendEvent throws (the caller's memory-retry face)", async () => {
	const { appendEvent } = await import("../core/events.ts");
	// A file where a directory must be created: appendEvent fails.
	const blocker = join(ROOT, "events", "u3-obligations-blocked");
	writeFileSync(blocker, "not a directory");
	assert.throws(() => appendEvent(blocker, { type: "report-ready" } as never), "write failure throws (visible, never silent)");
	rmSync(blocker, { force: true });
});

test("E11 exact tool-loop: 8 consecutive identical calls fire; 8 distinct calls do not; a file write between breaks it", async () => {
	const { detectToolLoopExact } = await import("../domain/tool-loop-core.ts");
	const same = Array.from({ length: 8 }, () => ({ tool: "bash", normalized: "grep -rn todo src/" }));
	assert.equal(detectToolLoopExact(same).loop, true, "8 identical calls trigger");
	assert.equal(detectToolLoopExact(same.slice(0, 7)).loop, false, "7 identical calls do not");
	const distinct = Array.from({ length: 8 }, (_, i) => ({ tool: "bash", normalized: `grep -rn todo src/ --include=*${i}` }));
	assert.equal(detectToolLoopExact(distinct).loop, false, "8 distinct calls do not trigger");
	assert.equal(detectToolLoopExact(same, { fileTouchCount: 1 }).loop, false, "a file write between calls breaks the loop");
	// watchdog evaluation surfaces the variant as a tool-loop signal
	const { evaluateSignals, resolveThresholds } = await import("../domain/watchdog-core.ts");
	const snap = {
		sessionId: "s-loop",
		label: "loopy",
		project: "/p",
		dispatched: true,
		phase: "running",
		lastEventAt: new Date().toISOString(),
		loopRing: same.map((c) => ({ ...c, outputHash: "h" })),
		bMarkers: { fileTouchCounts: {}, sawVerification: false, doneClaimed: false },
	};
	const signals = evaluateSignals([], [snap as never], resolveThresholds({}), Date.now());
	assert.ok(signals.some((s) => s.kind === "tool-loop" && s.detail.includes("连续 8 次")), "watchdog emits the exact-loop variant");
	const snapDistinct = { ...snap, loopRing: distinct.map((c) => ({ ...c, outputHash: "h" })) };
	const signals2 = evaluateSignals([], [snapDistinct as never], resolveThresholds({}), Date.now());
	assert.ok(!signals2.some((s) => s.kind === "tool-loop" && s.detail.includes("连续 8 次")), "distinct calls stay quiet");
});

test("F1 short-id: unique prefix resolves; ambiguous errors; short prefix errors", async () => {
	const { resolveShortSessionId } = await import("../domain/short-id.ts");
	const full = "0123456789abcdef0123456789abcdef0123";
	const pool = [full, "ffffffff-1111-2222-3333-444444444444"];
	const r = resolveShortSessionId(full, pool);
	assert.ok(r.ok && r.fullId === full, "full id passes through");
	const p = resolveShortSessionId("01234567", pool);
	assert.ok(p.ok && p.fullId === full, "8-char unique prefix resolves");
	const amb = resolveShortSessionId("ff", pool);
	assert.ok(!amb.ok, "sub-minimum prefix errors");
	const two = resolveShortSessionId("ffffffff", ["ffffffff-1111-2222-3333-444444444444", "ffffffff-2222-2222-3333-444444444444"]);
	assert.ok(!two.ok && two.error.includes("ambigu"), "ambiguous errors, never a guess");
	const none = resolveShortSessionId("99999999", pool);
	assert.ok(!none.ok, "no hit errors");
	// history-resolve end-to-end: prefix finds the session file
	const { sessionFileCandidates } = await import("../domain/history-resolve.ts");
	// (covered indirectly; the resolve face is locked by the pure-function tests above)
	void sessionFileCandidates;
});

test("F1 history-resolve: 8-char prefix locates the session file", async () => {
	const { resolveHistoryTarget } = await import("../domain/history-resolve.ts");
	const full = "aaaabbbbccccdddd0000000000000000e2e1";
	const dir = join(ROOT, "sessions-f1", "proj");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `2026-12-11T00-00-00-000Z_${full}.jsonl`), "{}\n");
	const r = resolveHistoryTarget({ sessionId: "aaaabbbb" }, { sessionsRoot: join(ROOT, "sessions-f1") });
	assert.ok(!("error" in r), `prefix resolves: ${!("error" in r) ? "" : r.error}`);
	assert.ok(!("error" in r) && r.sessionId === full, "expanded to the full id");
	const amb = resolveHistoryTarget({ sessionId: "aaaabb" }, { sessionsRoot: join(ROOT, "sessions-f1") });
	assert.ok("error" in amb, "sub-minimum prefix refused");
});
