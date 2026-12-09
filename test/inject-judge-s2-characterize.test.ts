/**
 * Characterization lock for the S2 (idle) line — inject-judge leg 1.
 *
 * Purpose: freeze the CURRENT S2 behavior (turn / tail / silent delivery forms,
 * reanchor, first-tick anchoring) BEFORE any judgment refactor. Leg 2 reroutes
 * the idle line through judgeBoardInject; these tests must pass unchanged,
 * proving the refactor introduced zero behavior drift on S2.
 *
 * Complements (does not duplicate) test/wake-delivery-form.test.ts, which locks
 * the same wiring plus the pure-function tail cases.
 */
import "./setup-guard.ts";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

import { makeLiveHarness, liveCtx, sleepMs, cleanupLive, waitUntil, waitAnchored, withTmuxUnavailable } from "./helpers/live-harness.ts";

process.env.PI_PPS_UNATTENDED = "1";

const seed = (h: ReturnType<typeof makeLiveHarness>, dir: string, tab = "web-s2c", sid = "s-s2c"): ((e: Record<string, unknown>) => string) => {
	const evDir = join(h.dir, "events", dir);
	mkdirSync(evDir, { recursive: true });
	const ev = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: dir, ...e });
	writeFileSync(
		join(evDir, "events.jsonl"),
		[
			ev({ id: "e1", type: "spawn", tab, sessionId: sid, project: process.cwd() }),
			ev({ id: "e2", type: "deliver", tab, sessionId: sid, deliveryId: "d1", kind: "结论", summary: "first delivery" }),
		].join("\n") + "\n",
	);
	writeFileSync(
		join(h.dir, "sess-live-1.json"),
		JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), tabs: { [tab]: { label: tab, project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } } }),
	);
	return ev;
};

describe("S2 characterization (leg-2 zero-drift lock)", () => {
	test("turn form: real change after anchoring → idle wake starts a turn", async () => {
		const { resetWakeBudget } = await import("../domain/board/board-render.ts");
		const { resetWakeGate } = await import("../board/board.ts");
		const h = makeLiveHarness();
		process.env.PI_PPS_IDLE_PUSH_MIN = "0.0001";
		const ev = seed(h, "test-s2c");
		const tab = "web-s2c";
		const sid = "s-s2c";
		const restorePath = await withTmuxUnavailable();
		try {
			const mod = await import("../board/board.ts");
			(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
			const ctx = liveCtx(h, []);
			await h.handlers.get("session_start")!({}, ctx);
			resetWakeBudget();
			resetWakeGate();
			await waitAnchored(h);
			assert.equal(h.sent.length, 0, "first-tick anchoring delivers nothing");
			appendFileSync(join(h.dir, "events", "test-s2c", "events.jsonl"), ev({ id: "e3", type: "deliver", tab, sessionId: sid, deliveryId: "d2", kind: "结论", summary: "second delivery" }) + "\n");
			await waitUntil(() => h.sent.length >= 1);
			assert.equal(h.sent[0]!.customType, "user-message", "turn form: sendUserMessage starts a turn");
			assert.match(h.sent[0]!.content, /看板唤醒/);
		} finally {
			restorePath();
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			cleanupLive(h);
		}
	});

	test("silent form: no further change → no repeat turns and no tail within the turn window", async () => {
		const { resetWakeBudget } = await import("../domain/board/board-render.ts");
		const { resetWakeGate } = await import("../board/board.ts");
		const h = makeLiveHarness();
		process.env.PI_PPS_IDLE_PUSH_MIN = "0.0001";
		const ev = seed(h, "test-s2c2", "web-s2c2", "s-s2c2");
		const tab = "web-s2c2";
		const sid = "s-s2c2";
		const restorePath = await withTmuxUnavailable();
		try {
			const mod = await import("../board/board.ts");
			(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
			const ctx = liveCtx(h, []);
			await h.handlers.get("session_start")!({}, ctx);
			resetWakeBudget();
			resetWakeGate();
			await waitAnchored(h);
			appendFileSync(join(h.dir, "events", "test-s2c2", "events.jsonl"), ev({ id: "e3", type: "deliver", tab, sessionId: sid, deliveryId: "d2", kind: "结论", summary: "second delivery" }) + "\n");
			await waitUntil(() => h.sent.length >= 1);
			const turnsAfter = h.sent.filter((s) => s.customType === "user-message").length;
			await sleepMs(1200);
			assert.equal(h.sent.filter((s) => s.customType === "user-message").length, turnsAfter, "silent: no repeat turns without real change");
			assert.ok(h.sent.filter((s) => s.customType === "tab-counts").length <= 1, "tail is bounded by the same-turn window");
		} finally {
			restorePath();
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			cleanupLive(h);
		}
	});

	test("tail form: same text, same turn window not yet used → at most one exempt tail (wiring bound; pure-function cases live in wake-delivery-form.test.ts)", async () => {
		const { resetWakeBudget } = await import("../domain/board/board-render.ts");
		const { resetWakeGate } = await import("../board/board.ts");
		const h = makeLiveHarness();
		process.env.PI_PPS_IDLE_PUSH_MIN = "0.0001";
		seed(h, "test-s2c3");
		const restorePath = await withTmuxUnavailable();
		try {
			const mod = await import("../board/board.ts");
			(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
			const ctx = liveCtx(h, []);
			await h.handlers.get("session_start")!({}, ctx);
			resetWakeBudget();
			resetWakeGate();
			await waitAnchored(h);
			await sleepMs(1500);
			// Blank board after anchoring: no sends at all in this window (blank is a
			// no-information exclusion; the tail branch itself is locked pure-side).
			assert.equal(h.sent.length, 0, "blank board: silent, no tail spam");
		} finally {
			restorePath();
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			cleanupLive(h);
		}
	});
});
