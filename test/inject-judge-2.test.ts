/**
 * inject-judge leg 2 locks — S2 (idle) unified onto judgeBoardInject.
 *
 * 1. Parity lock (design §4 gate 2): S1 (input) and S2 (idle) judge the SAME frame
 *    against the SAME baseline through the SAME single call site, so whichever line
 *    delivers first advances the baseline and the other line then sees no-change.
 *    Locked behaviorally in both orders, plus a structural scan of pushBoard.
 * 2. Deletion lock (design §5): the legacy S2 path is physically gone — the legacy
 *    three-form function, the fingerprint baseline and the reanchor flag have zero
 *    occurrences in the source tree (symbol names assembled at runtime so this file
 *    does not itself contain them).
 */
import "./setup-guard.ts";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeLiveHarness, liveCtx, sleepMs, cleanupLive, waitUntil, waitAnchored, withTmuxUnavailable } from "./helpers/live-harness.ts";

process.env.PI_PPS_UNATTENDED = "1";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const seed = (h: ReturnType<typeof makeLiveHarness>, slug: string, tab: string, sid: string): ((e: Record<string, unknown>) => string) => {
	const evDir = join(h.dir, "events", slug);
	mkdirSync(evDir, { recursive: true });
	const ev = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: slug, ...e });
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

const cards = (h: ReturnType<typeof makeLiveHarness>): number => h.sent.filter((s) => s.customType === "tab-counts").length;
const turns = (h: ReturnType<typeof makeLiveHarness>): number => h.sent.filter((s) => s.customType === "user-message").length;

describe("inject-judge leg 2: S1/S2 parity lock", () => {
	test("same frame + same baseline → same verdict on both lines, in both orders", async () => {
		const { resetWakeBudget } = await import("../domain/board/board-render.ts");
		const { resetWakeGate } = await import("../board/board.ts");
		const h = makeLiveHarness();
		process.env.PI_PPS_IDLE_PUSH_MIN = "1"; // idle line stays ineligible until switched on below
		const ev = seed(h, "test-parity", "web-par", "s-par");
		const restorePath = await withTmuxUnavailable();
		try {
			const mod = await import("../board/board.ts");
			(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
			const ctx = liveCtx(h, []);
			await h.handlers.get("session_start")!({}, ctx);
			resetWakeBudget();
			resetWakeGate();
			// S1 first sight: baseline established by the input line.
			await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
			assert.equal(cards(h), 1, "S1 first sight injects");
			assert.equal(turns(h), 0, "idle line ineligible (silence threshold not met)");

			// Order A: a change is delivered by S1 (hitchhike) → S2 must see no-change afterwards.
			appendFileSync(join(h.dir, "events", "test-parity", "events.jsonl"), ev({ id: "e3", type: "deliver", tab: "web-par", sessionId: "s-par", deliveryId: "d2", kind: "结论", summary: "second delivery" }) + "\n");
			await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
			assert.equal(cards(h), 2, "S1 change → inject (verdict changed)");
			process.env.PI_PPS_IDLE_PUSH_MIN = "0.0001";
			await sleepMs(1500); // several idle ticks on the unchanged frame
			assert.equal(turns(h), 0, "order A: S2 on the same frame/baseline → no turn (same verdict: no-change)");
			assert.equal(cards(h), 2, "order A: no extra card");

			// Order B: a change is delivered by S2 (wake turn) → S1 must see no-change afterwards.
			appendFileSync(join(h.dir, "events", "test-parity", "events.jsonl"), ev({ id: "e4", type: "deliver", tab: "web-par", sessionId: "s-par", deliveryId: "d3", kind: "结论", summary: "third delivery" }) + "\n");
			await waitUntil(() => turns(h) >= 1);
			await sleepMs(600);
			assert.equal(turns(h), 1, "order B: S2 change → exactly one wake turn (verdict changed)");
			const before = h.sent.length;
			await h.handlers.get("input")!({ type: "input", text: "hi3", source: "interactive" }, ctx);
			assert.equal(h.sent.length, before, "order B: S1 on the same frame/baseline → no card (same verdict: no-change)");
		} finally {
			restorePath();
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			cleanupLive(h);
		}
	});

	test("structural: pushBoard has exactly one judge call site shared by both lines; no caller-side override after the verdict", () => {
		const src = readFileSync(join(REPO_ROOT, "board", "board.ts"), "utf8");
		assert.equal(src.split("judgeBoardInject(").length - 1, 1, "exactly one judgeBoardInject( call site in board.ts");
		const start = src.indexOf("const pushBoard = async");
		const body = src.slice(start, src.indexOf("\n\t};\n", start));
		const judgeAt = body.indexOf("const verdict = judgeBoardInject(");
		assert.ok(judgeAt > 0, "pushBoard calls the judge");
		assert.equal(body.split("judgeBoardInject(").length - 1, 1, "one call site for S1 and S2 (no per-source judge)");
		const after = body.slice(judgeAt);
		assert.equal(after.split("verdict.inject").length - 1, 1, "the verdict is consulted exactly once");
		assert.ok(!/if \((?:source|flags?)\s*===?\s*["']?(?:idle|input)/.test(after.slice(0, after.indexOf("verdict.inject"))), "no source-specific branch before the verdict");
		// Delivery calls exist only AFTER the verdict check (never before it).
		const verdictAt = after.indexOf("verdict.inject");
		assert.ok(after.indexOf("sendUserMessage") > verdictAt, "idle turn send is after the verdict");
		assert.ok(after.indexOf("sendMessage(") > verdictAt, "S1 tail send is after the verdict");
	});
});

describe("inject-judge leg 2: legacy S2 path physically deleted", () => {
	const legacy = [["wakeDelivery", "Form"].join(""), ["lastWake", "Fp"].join(""), ["needs", "Reanchor"].join("")];

	/** All .ts files under dir (node_modules excluded). */
	const sources = (dir: string): string[] => {
		const out: string[] = [];
		const walk = (d: string): void => {
			for (const name of readdirSync(d)) {
				if (name === "node_modules") continue;
				const p = join(d, name);
				if (statSync(p).isDirectory()) walk(p);
				else if (name.endsWith(".ts")) out.push(p);
			}
		};
		try {
			walk(dir);
		} catch {
			/* missing directory: nothing to scan */
		}
		return out;
	};

	test("grep lock: zero occurrences of the deleted symbols across the source tree", () => {
		const files = ["board", "domain", "tools", "test", "core", "dispatch", "delivery", "infra", "questions", "watchdog"].flatMap((f) => sources(join(REPO_ROOT, f)));
		assert.ok(files.length > 50, `scan covered the tree (${files.length} files)`);
		const hits: string[] = [];
		for (const f of files) {
			const text = readFileSync(f, "utf8");
			for (const sym of legacy) if (text.includes(sym)) hits.push(`${sym} @ ${f.slice(REPO_ROOT.length)}`);
		}
		assert.deepEqual(hits, [], "legacy S2 judgment symbols are gone");
		// Negative self-check: the scanner really does find a symbol that is present.
		assert.ok(files.some((f) => readFileSync(f, "utf8").includes(["judgeBoard", "Inject"].join(""))), "scanner detects a present symbol");
	});
});
