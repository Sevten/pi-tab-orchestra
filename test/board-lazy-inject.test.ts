/**
 * Lazy injection wiring (taskbook loop-followup item 4): with unattended OFF,
 * a pending board change is carried to the NEXT user input as an S1 hitchhike
 * card (triggerTurn:false). The idle line is gated on isUnattended() (board.ts
 * pushBoard); the INPUT line must NOT be — the user is present and the card
 * rides the turn they just started. Production observation 2026-12-11 09:1x:
 * a pending change was not injected with the user's message — this lock proves
 * the lazy path itself is intact (the observed miss was unattended ON at the
 * time, which suppresses only the idle wake, not the input hitchhike... and
 * the input line had no change to carry).
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";

const TMP = mkdtempSync(join(tmpdir(), "pps-board-lazy-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

// Reuse the live harness shape from board.test.ts (kept self-contained here:
// a real board.ts assembly driven through fake pi).
const DIR = join(TMP, "root");
const sent: { customType: string; content: string }[] = [];
const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
const entries: unknown[] = [];

test("lazy injection: unattended OFF + board change pending -> next input carries the card", async () => {
	// Isolation first (imports inside the test read env at module load).
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = DIR;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(DIR, "tabs.json");
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = DIR;
	process.env.PI_PPS_BOARD_TICK_MS = "250";
	// Explicit OFF (file absent + env unset = off fail-safe; the lazy path's premise).
	delete process.env.PI_PPS_UNATTENDED;
	const { openRegistry } = await import("../domain/registry.ts");
	const { seedLiveSessionFull } = await import("./u1-fixture.ts");
	mkdirSync(DIR, { recursive: true });
	mkdirSync(join(DIR, "ctl"), { recursive: true });
	// The delivered worker needs a dispatched snapshot (row source) with a live pid.
	seedLiveSessionFull(DIR, "s-lazy-wk", {
		label: "lazy-wk", project: process.cwd(), dispatched: true, phase: "idle",
		failStreak: 0, lastEventAt: new Date().toISOString(), usage: { contextLevel: 0.1 }, lastTools: [],
	});
	openRegistry(join(DIR, "tabs.json")).upsert({
		windowId: "@931", label: "lazy-pm", project: process.cwd(), createdAt: "t",
		sessionId: "sess-lazy", role: "pm",
	});
	// U4: snapshots are read per registry row - the seeded worker snapshot needs its row.
	openRegistry(join(DIR, "tabs.json")).upsert({
		windowId: "@932", label: "lazy-wk", project: process.cwd(), createdAt: "t", sessionId: "s-lazy-wk",
	});
	// Board change source: one deliver event (pending work on a dispatched row).
	const evDir = join(DIR, "events", "lazy-ev");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "lazy-ev", ...e });
	writeFileSync(join(evDir, "events.jsonl"), [
		evLine({ id: "e1", type: "spawn", tab: "lazy-wk", sessionId: "s-lazy-wk", project: process.cwd() }),
		evLine({ id: "e2", type: "deliver", tab: "lazy-wk", sessionId: "s-lazy-wk", deliveryId: "d1", kind: "结论", summary: "懒注入待验证" }),
	].join("\n") + "\n");

	const fakePi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
			handlers.set(event, handler);
		},
		sendMessage: (msg: { customType: string; content: string }) => {
			sent.push({ customType: msg.customType, content: msg.content });
			entries.push({ id: `card-${sent.length}`, type: "custom_message", customType: msg.customType, content: msg.content });
		},
		sendUserMessage: () => {},
		registerMessageRenderer: () => {}, registerCommand: () => {},
	};
	const ctx = {
		sessionManager: { getSessionId: () => "sess-lazy", getEntries: () => entries },
		ui: { notify: () => {} },
	};
	// Legacy board ledger file (the row source the S1 harness also seeds).
	writeFileSync(join(DIR, "sess-lazy.json"), JSON.stringify({
		v: 1, updatedAt: new Date().toISOString(),
		tabs: { "lazy-wk": { label: "lazy-wk", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
	}));
	const { default: boardExt } = await import("../board/board.ts");
	boardExt(fakePi as never);
	await handlers.get("session_start")!({}, ctx);
	// First input after the change became pending: the card must ride it.
	await handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
	const card = sent.find((s) => s.customType === "tab-counts");
	assert.ok(card, "S1 hitchhike card injected on the next user input (unattended OFF)");
	assert.match(card.content, /待处置 1/, "the pending change is ON the card");
	// No change since: the next input re-judges and does not re-inject.
	await handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
	assert.equal(sent.filter((s) => s.customType === "tab-counts").length, 1, "no change -> no re-injection (inject-judge leg 1)");
});
