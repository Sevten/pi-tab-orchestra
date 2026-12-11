/**
 * Hitchhike (S1 input) semantic lock — inject-judge leg 1 rewrite.
 *
 * Old semantics (72eab76, deleted): every real user message re-delivered the
 * board regardless of change — that was the disease, the assertion is gone.
 *
 * New semantics (docs/DESIGN-BOARD-INJECT-JUDGE.md §3.3): the input branch calls
 * judgeBoardInject and only injects when it says inject — as a non-turn tail
 * (triggerTurn:false). Six locks:
 * ① no-change → no injection;
 * ② change → tail injected;
 * ③ first-sight (no baseline) → inject;
 * ④ post-compact first message → inject;
 * ⑤ same-turn (already injected this turn) → no injection;
 * ⑥ evidence direct-push → inject even without change.
 */
import "./setup-guard.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, appendFileSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { makeLiveHarness, liveCtx, cleanupLive } from "./helpers/live-harness.ts";

const seedEvents = (h: ReturnType<typeof makeLiveHarness>): ((e: Record<string, unknown>) => string) => {
	const evDir = join(h.dir, "events", "test-ev");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string =>
		JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-ev", ...e });
	writeFileSync(
		join(evDir, "events.jsonl"),
		[evLine({ id: "e1", type: "spawn", tab: "web-2", sessionId: "s-web2", project: process.cwd() })].join("\n") + "\n",
	);
	return evLine;
};

const startSession = async (h: ReturnType<typeof makeLiveHarness>) => {
	const mod = await import("../board/board.ts");
	(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
	const ctx = liveCtx(h, []);
	writeFileSync(
		join(h.dir, "sess-live-1.json"),
		JSON.stringify({
			v: 1,
			updatedAt: new Date().toISOString(),
			tabs: { "web-2": { label: "web-2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}),
	);
	// origin-retire: contract-on-body = snapshot dispatched self-report.
	mkdirSync(join(h.dir, "ctl"), { recursive: true });
	writeFileSync(join(h.dir, "ctl", "s-web2.status.json"), JSON.stringify({
		v: 1, sessionId: "s-web2", label: "web-2", project: process.cwd(), dispatched: true,
		phase: "idle", failStreak: 0, lastEventAt: new Date().toISOString(), usage: { contextLevel: 0.1 }, lastTools: [],
	}));
	// U4: snapshots are read per registry row - the seeded snapshot needs its row.
	h.seedRowFor("s-web2", "web-2");
	await h.handlers.get("session_start")!({}, ctx);
	return ctx;
};

const wakeGateLines = (h: ReturnType<typeof makeLiveHarness>): Record<string, string>[] => {
	const lines: Record<string, string>[] = [];
	const eventsRoot = join(h.dir, "events");
	for (const d of readdirSync(eventsRoot)) {
		const f = join(eventsRoot, d, "events.jsonl");
		if (!existsSync(f)) continue;
		for (const l of readFileSync(f, "utf8").split("\n")) {
			if (l.includes('"wake-gate"')) lines.push(JSON.parse(l) as Record<string, string>);
		}
	}
	return lines;
};

test("hitchhike ①: no change → second input injects nothing (no-change gate, 72eab76 re-push deleted)", async () => {
	const h = makeLiveHarness();
	seedEvents(h);
	try {
		const ctx = await startSession(h);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "first sight injects");
		// second input, board unchanged → judge says no-change → zero injection
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "no-change → no injection (new semantic)");
	} finally {
		cleanupLive(h);
	}
});

test("hitchhike ②: change → tail injected with triggerTurn:false (card, not a turn)", async () => {
	const h = makeLiveHarness();
	const evLine = seedEvents(h);
	try {
		const ctx = await startSession(h);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "first sight injects");
		appendFileSync(
			join(h.dir, "events", "test-ev", "events.jsonl"),
			evLine({ id: "e2", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d1", kind: "结论", summary: "second thing done" }) + "\n",
		);
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 2, "change → inject");
		assert.equal((h.sent[1] as { customType?: string }).customType, "tab-counts", "delivery form = card tail (no turn)");
		assert.equal((h.sent[1] as { details?: { source?: string; tail?: boolean } }).details?.tail, undefined, "input tail is not an idle-exempt tail");
		assert.match((h.sent[1] as { content: string }).content, /待处置 1/, "board field follows the delivery");
	} finally {
		cleanupLive(h);
	}
});

test("hitchhike ③: first sight (no baseline) → inject", async () => {
	const h = makeLiveHarness();
	seedEvents(h);
	try {
		const ctx = await startSession(h);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "first input with no baseline → first-sight inject");
		assert.equal((h.sent[0] as { details?: { source?: string } }).details?.source, "input");
	} finally {
		cleanupLive(h);
	}
});

test("hitchhike ④: post-compact first message → inject even though baseline matches", async () => {
	const h = makeLiveHarness();
	seedEvents(h);
	try {
		const ctx = await startSession(h);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1);
		// simulate compaction: postCompact flag set via session_compact event wiring
		// (leg-1 wiring sets the flag; board text unchanged, baseline matches)
		await h.handlers.get("session_compact")!({}, ctx);
		await h.handlers.get("input")!({ type: "input", text: "after compact", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 2, "post-compact → inject despite no-change text");
	} finally {
		cleanupLive(h);
	}
});

test("hitchhike ⑤: same-turn window — two inputs in one turn, second silent (same-turn flag)", async () => {
	const h = makeLiveHarness();
	seedEvents(h);
	try {
		const ctx = await startSession(h);
		// first input: inject (first-sight). Its tail sets sameTurnPushed.
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1);
		// a second input event within the same turn (no new turn boundary reset —
		// steer/duplicate event shape): same-turn flag still set → no injection.
		await h.handlers.get("input")!({ type: "input", text: "hi-again", source: "steer" }, ctx);
		assert.equal(h.sent.length, 1, "same-turn → no duplicate card");
	} finally {
		cleanupLive(h);
	}
});

test("hitchhike ⑥: evidence direct-push injects even without change", async () => {
	const h = makeLiveHarness();
	seedEvents(h);
	try {
		const ctx = await startSession(h);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1);
		// evidence line: second input with watchdog evidence — exempt channel.
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive", evidence: ["watchdog: err-burst on T2"] }, ctx);
		assert.equal(h.sent.length, 2, "evidence → inject (exempt)");
		assert.match((h.sent[1] as { content: string }).content, /err-burst/, "evidence text rides along");
	} finally {
		cleanupLive(h);
	}
});

test("hitchhike trace: inject decisions leave verdict:<reason> in wake-gate log", async () => {
	const h = makeLiveHarness();
	const evLine = seedEvents(h);
	try {
		const ctx = await startSession(h);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		appendFileSync(
			join(h.dir, "events", "test-ev", "events.jsonl"),
			evLine({ id: "e2", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d1", kind: "结论", summary: "second thing done" }) + "\n",
		);
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
		const lines = wakeGateLines(h).filter((l) => l.source === "input");
		assert.ok(lines.some((l) => (l.reason ?? "").startsWith("pushed") || (l.reason ?? "").includes("verdict")), "inject leaves trace");
	} finally {
		cleanupLive(h);
	}
});
