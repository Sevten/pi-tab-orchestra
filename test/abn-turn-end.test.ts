/**
 * watchdog-abn-turn-end locks (2026-12-08): detector criteria + watchdog
 * emission/dedup + business-side negative locks.
 *
 * Fact base: T8010 (2026-12-02) - final assistant message stopReason=length
 * (output token cap truncation), then 4.5h idle with zero alerts (turn-hung
 * idle gate + retired silent-idle + 24h idle self-exit). Criteria closed-set
 * holds only the truncation-family stop reason; (a) ctx threshold and (b)
 * empty finish were dropped for lack of incident evidence.
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadReading } from "../domain/session-reader.ts";
import {
	detectAbnormalTurnEnd,
	lastCompletedAssistantFrame,
	ABN_TURN_CRITERIA,
	TRUNCATION_STOP_REASONS,
	type AbnTurnCriterion,
} from "../domain/abn-turn-end.ts";
import { evaluateSignals, resolveThresholds, type SnapshotView } from "../domain/watchdog-core.ts";
import { WATCHDOG_SIGNAL_KINDS } from "../core/version.ts";
import { runWatchdogTick, E2_KINDS } from "../watchdog/watchdog.ts";
import { listMailFor } from "../delivery/mailbox.ts";

const NOW = Date.parse("2026-12-08T02:00:00Z");
const min = (n: number) => new Date(NOW - n * 60000).toISOString();

/** Build a session file body from compact message specs. */
function sessionBody(msgs: Array<{ id: string; p: string | null; role: string; text?: string; stop?: string; call?: boolean }>): string {
	return msgs
		.map((m) =>
			JSON.stringify({
				type: "message",
				id: m.id,
				parentId: m.p,
				timestamp: "t",
				message: {
					role: m.role,
					stopReason: m.stop,
					content: m.call
						? [{ type: "toolCall", name: "bash", arguments: {} }]
						: m.text !== undefined
							? [{ type: "text", text: m.text }]
							: [],
				},
			}),
		)
		.join("\n");
}

function reading(body: string) {
	return loadReading(body);
}

/* ---------------- detector: criteria closed-set ---------------- */

test("detector: criteria closed-set holds only the evidence-backed truncation criterion", () => {
	assert.equal(ABN_TURN_CRITERIA.length, 1);
	const c = ABN_TURN_CRITERIA[0]!;
	assert.equal(c.name, "truncation-stop");
	assert.ok(c.evidence.includes("T8010"), "criterion must cite its incident evidence");
	assert.ok(TRUNCATION_STOP_REASONS.has("length"));
});

test("detector: T8010 shape fires (toolCall turn ends with stopReason=length text)", () => {
	const r = reading(
		sessionBody([
			{ id: "u1", p: null, role: "user", text: "task" },
			{ id: "a1", p: "u1", role: "assistant", call: true },
			{ id: "t1", p: "a1", role: "toolResult", text: "ok" },
			{ id: "a2", p: "t1", role: "assistant", stop: "length", text: "plan narration" },
		]),
	);
	const hit = detectAbnormalTurnEnd(r);
	assert.ok(hit, "T8010 shape must fire");
	assert.equal(hit!.reason, "truncation-stop");
	assert.ok(hit!.evidence.includes("T8010"));
	const frame = lastCompletedAssistantFrame(r)!;
	assert.equal(frame.stopReason, "length");
	assert.equal(frame.hasText, true);
});

test("detector: normal completion returns null (stop reason absent)", () => {
	const r = reading(
		sessionBody([
			{ id: "u1", p: null, role: "user", text: "task" },
			{ id: "a1", p: "u1", role: "assistant", text: "plain final reply" },
		]),
	);
	assert.equal(detectAbnormalTurnEnd(r), null);
});

test("detector: explicit stop reason 'stop' returns null", () => {
	const r = reading(
		sessionBody([
			{ id: "u1", p: null, role: "user", text: "task" },
			{ id: "a1", p: "u1", role: "assistant", stop: "stop", text: "done" },
		]),
	);
	assert.equal(detectAbnormalTurnEnd(r), null);
});

test("detector: mid-turn shapes never fire (last = toolResult / tool-calling assistant)", () => {
	const midResult = reading(
		sessionBody([
			{ id: "u1", p: null, role: "user", text: "task" },
			{ id: "a1", p: "u1", role: "assistant", call: true },
			{ id: "t1", p: "a1", role: "toolResult", text: "ok" },
		]),
	);
	assert.equal(detectAbnormalTurnEnd(midResult), null);
	const midCall = reading(
		sessionBody([
			{ id: "u1", p: null, role: "user", text: "task" },
			{ id: "a1", p: "u1", role: "assistant", call: true },
			{ id: "t1", p: "a1", role: "toolResult", text: "ok" },
			{ id: "a2", p: "t1", role: "assistant", call: true },
		]),
	);
	assert.equal(detectAbnormalTurnEnd(midCall), null);
});

test("detector: aborted (normal abort family) does not fire", () => {
	const r = reading(
		sessionBody([
			{ id: "u1", p: null, role: "user", text: "task" },
			{ id: "a1", p: "u1", role: "assistant", stop: "aborted", text: "partial" },
		]),
	);
	assert.equal(detectAbnormalTurnEnd(r), null);
});

/* ---------------- watchdog signal ---------------- */

function snap(over: Partial<SnapshotView>): SnapshotView {
	return {
		sessionId: "tab-1",
		label: "wk-1",
		project: "demo",
		dispatched: true,
		phase: "idle",
		lastEventAt: min(1),
		...over,
	};
}

const TH = resolveThresholds({});

test("watchdog: abn-turn-end fires for idle session with truncation stop reason", () => {
	const sigs = evaluateSignals([], [snap({ lastStopReason: "length" })], TH, NOW);
	const hit = sigs.filter((s) => s.kind === "abn-turn-end");
	assert.equal(hit.length, 1);
	assert.ok(hit[0]!.detail.includes("length"));
	assert.ok(hit[0]!.abnTurnId, "turnId anchor present (dedupe key)");
});

test("watchdog: normal completion (no stop reason) never emits the signal", () => {
	assert.deepEqual(evaluateSignals([], [snap({})], TH, NOW).filter((s) => s.kind === "abn-turn-end"), []);
	assert.deepEqual(evaluateSignals([], [snap({ lastStopReason: "stop" })], TH, NOW).filter((s) => s.kind === "abn-turn-end"), []);
});

test("watchdog: dedupe - same abnormal turn is not re-emitted once alerted; a NEW abnormal turn alerts again", () => {
	const s = snap({ lastStopReason: "length", lastEventAt: min(1) });
	const first = evaluateSignals([], [s], TH, NOW).filter((x) => x.kind === "abn-turn-end");
	assert.equal(first.length, 1);
	const turnId = first[0]!.abnTurnId!;
	const alerted = new Set([`abn:tab-1:${turnId}`]);
	// same turn again -> suppressed
	assert.deepEqual(evaluateSignals([], [s], TH, NOW, { abnTurnAlerted: alerted }).filter((x) => x.kind === "abn-turn-end"), []);
	// new turn (different lastEventAt -> different turn anchor) -> fires again
	const newTurn = snap({ lastStopReason: "length", lastEventAt: min(30) });
	assert.equal(evaluateSignals([], [newTurn], TH, NOW, { abnTurnAlerted: alerted }).filter((x) => x.kind === "abn-turn-end").length, 1);
});

test("watchdog: negative business lock - idle session with open contract shape still never emits a NEW business signal", () => {
	// Business leakage guard: the signal face must contain ONLY agent-health
	// evidence (stop reason). A session with a stale ledger entry (unacked
	// delivery debt) and idle phase produces zero signals from the ledger side
	// (debt signals retired) and zero abn-turn-end without a truncation marker.
	const ledgers = [
		{
			originSessionId: "origin-1",
			updatedAt: min(1),
			tabs: { "wk-1": { label: "wk-1", project: "demo", status: "running", lastAt: min(300) } },
		},
	];
	assert.deepEqual(
		evaluateSignals(ledgers, [snap({ phase: "idle", lastEventAt: min(300) })], TH, NOW),
		[],
		"idle + open debt must stay silent (business side belongs to the board)",
	);
});

test("watchdog: signal surface snapshot includes abn-turn-end; retired kinds stay out", () => {
	const kinds = new Set<string>(WATCHDOG_SIGNAL_KINDS);
	assert.ok(kinds.has("abn-turn-end"));
	for (const retired of ["silent-idle", "age-overlong", "turns-overmany", "ctx-near-compact", "long-command", "overdue"]) {
		assert.ok(!kinds.has(retired), `retired signal must not resurrect: ${retired}`);
	}
	assert.ok(E2_KINDS.has("abn-turn-end"), "abn-turn-end joins the board anomaly face");
});

/* ---------------- end-to-end tick: emission + persistence + dedupe ---------------- */

function seedStateRoot(root: string, sessionId: string): void {
	mkdirSync(join(root, "ctl"), { recursive: true });
	writeFileSync(
		join(root, "ctl", `${sessionId}.status.json`),
		JSON.stringify({
			sessionId,
			label: `tab-${sessionId}`,
			project: "/demo",
			dispatched: true,
			phase: "idle",
			lastEventAt: min(5),
			lastStopReason: "length",
			failStreak: 0,
		}),
	);
	writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs: [
		{ windowId: "@1", label: `tab-${sessionId}`, project: "/demo", sessionFile: `/s/2026-12-07T00-00-00Z_${sessionId}.jsonl`, dispatched: true },
		{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-12-07T00-00-00Z_origin-1.jsonl", role: "pm", dispatched: true },
	]}));
}

test("tick e2e: abn-turn-end mailed once to the owning PM, dedupe state persisted, second tick silent", () => {
	const root = mkdtempSync(join(tmpdir(), "pps-abn-"));
	const mailbox = mkdtempSync(join(tmpdir(), "pps-abn-mb-"));
	try {
		seedStateRoot(root, "abn-1");
		const deps = {
			stateRoot: root,
			mailboxDir: mailbox,
			sessionsRoot: join(root, "sessions"),
			now: () => NOW,
			version: "v-abn-1",
			versionNow: () => "v-abn-1",
		};
		runWatchdogTick(deps);
		const mails = listMailFor(mailbox, "origin-1");
		assert.equal(mails.length, 1, "first report reaches the owning PM");
		assert.ok(mails[0]!.delivery?.text?.includes("abn-turn-end"), mails[0]!.delivery?.text?.slice(0, 200));
		const state = JSON.parse(readFileSync(join(root, "watchdog", "state.json"), "utf8")) as { abnTurnAlerted?: Record<string, string> };
		assert.equal(Object.keys(state.abnTurnAlerted ?? {}).length, 1, "turn-bound dedupe persisted");
		// second tick: same turn -> no new mail, no new events
		runWatchdogTick(deps);
		assert.equal(listMailFor(mailbox, "origin-1").length, 1, "same abnormal turn never re-alerts");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("tick e2e: business-leakage negative lock at tick level - open debt + normal stop emits nothing", () => {
	const root = mkdtempSync(join(tmpdir(), "pps-abn2-"));
	const mailbox = mkdtempSync(join(tmpdir(), "pps-abn2-mb-"));
	try {
		mkdirSync(join(root, "ctl"), { recursive: true });
		writeFileSync(join(root, "ctl", "ok-1.status.json"), JSON.stringify({
			sessionId: "ok-1", label: "tab-ok-1", project: "/demo", dispatched: true,
			phase: "idle", lastEventAt: min(300), failStreak: 0, // no lastStopReason = normal stop
		}));
		writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs: [
			{ windowId: "@1", label: "tab-ok-1", project: "/demo", sessionFile: "/s/2026-12-07T00-00-00Z_ok-1.jsonl", dispatched: true },
			{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-12-07T00-00-00Z_origin-1.jsonl", role: "pm", dispatched: true },
		]}));
		runWatchdogTick({
			stateRoot: root, mailboxDir: mailbox, sessionsRoot: join(root, "sessions"),
			now: () => NOW, version: "v-abn-1", versionNow: () => "v-abn-1",
		});
		assert.equal(listMailFor(mailbox, "origin-1").length, 0, "idle + normal completion + open debt = zero signals");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});
