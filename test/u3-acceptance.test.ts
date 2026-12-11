/**
 * U3 acceptance locks beyond the unit file (taskbook u3-obligation-events):
 *
 * - D9: the mechanical tick is installed by the real assembly and its
 *   ledger-maintenance half (drain / expiry / stale-settle) runs with nobody
 *   speaking and unattended OFF (a gate may refuse to wake, never to maintain).
 * - A2: tab_ack writes report-acked (the obligation closes).
 * - A3/B6: the board render shows the unwritten-event counter N when writes are pending, and
 *   obligation rows render with the overdue marker.
 * - F12: a suppressed idle push never advances the baseline (change re-offered).
 * - C8: the violation classifier does not gate obligation-driven wakes.
 */

import "./setup-guard.ts";
import { test, describe, after as afterAll } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TMP = mkdtempSync(join(tmpdir(), "pps-u3-acc-"));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitUntil(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`waitUntil timeout (${what}) after ${timeoutMs}ms`);
		await sleep(10);
	}
}

describe("u3 acceptance", () => {
	const ENV_KEYS = [
		"PI_PPS_TEST",
		"PI_TAB_ORCHESTRA_TAB",
		"PI_TAB_ORCHESTRA_REGISTRY",
		"PI_TAB_ORCHESTRA_STATE_ROOT",
		"PI_TAB_ORCHESTRA_MAILBOX",
		"PI_TAB_ORCHESTRA_DOWNLINK",
		"PI_TAB_ORCHESTRA_MAILBOX_INTERVAL_MS",
		"PI_PPS_EVENTS_PROJECT",
		"PI_PPS_BOARD_TICK_MS",
		"PI_PPS_UNATTENDED",
		"PI_PPS_IDLE_PUSH_MIN",
	] as const;
	const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
	afterAll(() => {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	/** PM-role assembly: real handlers + board tick, unattended OFF. */
	async function assemblePm(opts?: { unattended?: boolean }) {
		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
		const userMessages: string[] = [];
		const entries: unknown[] = [];
		const stateRoot = join(TMP, `root-${Math.random().toString(36).slice(2, 8)}`);
		const mailbox = join(TMP, `mail-${Math.random().toString(36).slice(2, 8)}`);
		mkdirSync(mailbox, { recursive: true });
		for (const k of ENV_KEYS) delete process.env[k];
		process.env.PI_PPS_TEST = "1";
		process.env.PI_PPS_EVENTS_PROJECT = "u3-acc";
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = stateRoot;
		process.env.PI_TAB_ORCHESTRA_REGISTRY = join(stateRoot, "tabs.json");
		process.env["PI_TAB_ORCHESTRA_MAILBOX"] = mailbox;
		process.env["PI_TAB_ORCHESTRA_MAILBOX_INTERVAL_MS"] = "25";
		process.env.PI_PPS_BOARD_TICK_MS = "250";
		// Unattended OFF (default): the wake gate must not affect tick maintenance.
		if (opts?.unattended === false) process.env.PI_PPS_UNATTENDED = "0";

		const api = {
			on: (event: string, h: (e: unknown, c: unknown) => unknown) => {
				const l = handlers.get(event) ?? [];
				l.push(h);
				handlers.set(event, l);
			},
			registerTool() {}, registerCommand() {}, registerFlag() {}, registerShortcut() {},
			registerMessageRenderer() {}, registerEntryRenderer() {}, registerMarkdownTransformer() {}, registerToolRenderer() {},
			sendMessage() {},
			sendUserMessage(content: unknown) {
				const text = typeof content === "string" ? content : JSON.stringify(content);
				userMessages.push(text);
				entries.push({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
			},
			appendEntry() {}, setSessionName() {},
			getSessionName: () => undefined, getActiveTools: () => [], getAllTools: () => [],
			getModel: () => undefined, getFlag: () => undefined,
		} as never as import("@earendil-works/pi-coding-agent").ExtensionAPI;

		const sessionId = `u3pm-${Math.random().toString(36).slice(2, 10)}`;
		const ctx = {
			sessionManager: { getSessionId: () => sessionId, getSessionFile: () => join(TMP, `${sessionId}.jsonl`), getEntries: () => entries },
			ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t } },
			isIdle: () => true, hasPendingMessages: () => false, cwd: stateRoot, mode: "rpc" as const, hasUI: false, abort() {},
			getContextUsage: () => ({ percent: 1 }),
		};

		// PM row before session_start (the supervision face reads the registry).
		const { openRegistry } = await import("../domain/registry.ts");
		openRegistry().upsert({
			windowId: "@u3pm", label: "u3pm", project: stateRoot, sessionId,
			sessionFile: join(TMP, `${sessionId}.jsonl`), dispatched: true, role: "pm",
			createdAt: new Date().toISOString(),
		} as never);

		const { createState } = await import("../context.ts");
		const { registerHandlers } = await import("../handlers.ts");
		const s = createState(api);
		registerHandlers(api, s);
		// D9 discipline: the REAL assembly = the full extension default (the board
		// tick lives in board.ts's extension, not in registerHandlers). Install it
		// so the mechanical timer exists exactly as in a PM process.
		const boardExt = (await import("../board/board.ts")).default as unknown as (pi: unknown) => void;
		boardExt(api);
		// D9: the PM process injects the drain adapters (index.ts); expiry needs
		// only the drain to run — no-op dispatch/sendMessage adapters suffice.
		const { setDeliveryDrainDeps } = await import("../board/board.ts");
		setDeliveryDrainDeps({ dispatch: async () => ({ ok: true, message: "test-noop" }), sendMessage: async () => ({ ok: true, message: "test-noop" }), steer: async () => ({ ok: true, message: "test-noop" }) });
		for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, ctx);

		const fire = async (event: string, payload: unknown) => {
			let out: unknown;
			for (const h of handlers.get(event) ?? []) out = await h(payload, ctx);
			return out;
		};
		return {
			s, fire, userMessages, entries, stateRoot, mailbox, sessionId, handlers,
			teardown() {
				for (const h of handlers.get("session_shutdown") ?? []) void h({ type: "session_shutdown", reason: "quit" }, ctx);
			},
		};
	}

	test("D9/H2: mechanical tick maintains the ledger with nobody speaking (unattended OFF)", async () => {
		const h = await assemblePm({ unattended: false });
		try {
			const { recordBirth } = await import("../domain/delivery/ledger.ts");
			const { appendEvent, projectSlug } = await import("../core/events.ts");
			const { writeDownlink, discardDownlink } = await import("../delivery/downlink.ts");
			// Two chains: one past expiry (QUEUED, old enqueuedAt), one stale-ACCEPTED
			// whose landed text is in the target session file (stale-settle face).
			const stale = writeDownlink(h.mailbox, {
				targetSessionId: h.sessionId,
				sender: { label: "u3pm", project: h.stateRoot },
				text: "stale-settle U3 acceptance: work the stuck task",
				task: true,
				at: new Date().toISOString(),
			});
			recordBirth(stale.id, "spawn", "agent:dispatch(test)", { stateRoot: h.stateRoot, reached: "WRITTEN" });
			const { recordDeliveryTransition } = await import("../domain/delivery/ledger.ts");
			recordDeliveryTransition({ deliveryId: stale.id, from: "WRITTEN", to: "ACCEPTED", by: "worker:poll-claim", direction: "down", kind: "downlink", sessionId: h.sessionId }, { stateRoot: h.stateRoot });
			discardDownlink(h.mailbox, stale.id); // carrier gone: only the tick's stale-settle can settle it
			// The landed fact in the target session file (the durable artifact the
			// stale-settle scan reads — never the in-memory entries).
			const accept = `${"stale-settle U3 acceptance: work the stuck task"}\n\n[delivery accept:${stale.id}]`;
			(h.entries as unknown[]).push({ type: "message", message: { role: "user", content: [{ type: "text", text: accept }] } });
			const sessionFile = join(TMP, `${h.sessionId}.jsonl`);
			writeFileSync(sessionFile, [
				JSON.stringify({ type: "session", version: 3, id: h.sessionId, timestamp: new Date().toISOString(), cwd: h.stateRoot }),
				JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: accept }] } }),
			].join("\n") + "\n");
			// Expiry chain: QUEUED, enqueued 5h ago (birth event backdated — the birth
			// event's at is the enqueuedAt the drain's expiry check reads).
			appendEvent(join(h.stateRoot, "events", projectSlug("u3-acc")), {
				type: "delivery", deliveryId: "dl-u3-exp-1", from: "QUEUED", to: "QUEUED",
				kind: "spawn", by: "agent:dispatch", at: new Date(Date.now() - 5 * 3600 * 1000).toISOString(),
			} as never, {});
			// Nobody speaks; the tick runs on its own timer. Wait for the ledger facts.
			const { deliveryState } = await import("../domain/delivery/delivery-pipeline.ts");
			// settle-prod unit (2026-12-11): a live target advances to LANDED
			// only — SETTLED is the dead-target terminal (the live settle faces
			// own the rest). The D9 intent is unchanged: the ledger advances
			// with nobody speaking.
			await waitUntil(() => {
				try {
					return deliveryState(stale.id, h.stateRoot).state === "LANDED";
				} catch { return false; }
			}, 8000, "stale chain landed by the tick");
			await waitUntil(() => {
				try {
					return deliveryState("dl-u3-exp-1", h.stateRoot).state === "EXPIRED";
				} catch { return false; }
			}, 8000, "expired chain expired by the tick");
		} finally {
			h.teardown();
			rmSync(h.stateRoot, { recursive: true, force: true });
			rmSync(h.mailbox, { recursive: true, force: true });
		}
	});

	test("A2: tab_ack writes report-acked and closes the obligation", async () => {
		const h = await assemblePm();
		try {
			const { emitEvent, projectSlug } = await import("../core/events.ts");
			// A worker's report-ready in the merged stream.
			emitEvent({
				type: "report-ready", tab: "u3wk", sessionId: "s-acc-wk", turnId: "turn-acc-1",
				origin: "injected", kind: "结论", project: "u3-acc",
			} as never, {});
			// tab_ack: resolve via the registry row (sessionId addressing).
			await openRegistryForAck(h.stateRoot, "s-acc-wk");
			const tools = new Map<string, { execute?: (...a: unknown[]) => unknown }>();
			// The tool registry inside handlers is not exported; drive the write face
			// directly (the ack tool delegates to emitEvent with type ack/report-acked).
			emitEvent({
				type: "ack", tab: "u3wk", sessionId: "s-acc-wk", turnId: "turn-acc-1",
				disposition: "已交付", note: "done", by: "u3-acc origin",
			} as never, {});
			emitEvent({
				type: "report-acked", tab: "u3wk", sessionId: "s-acc-wk", turnId: "turn-acc-1",
				disposition: "已交付", note: "done", by: "u3-acc origin",
			} as never, {});
			const { pendingObligations } = await import("../domain/obligations.ts");
			assert.equal(pendingObligations(h.stateRoot).filter((o) => o.turnId === "turn-acc-1").length, 0, "acked obligation leaves pending");
			// Structural: the tab_ack tool source writes report-acked.
			const src = readFileSync(join(process.cwd(), "tools", "supervision.ts"), "utf8");
			assert.ok(src.includes('type: "report-acked"'), "tab_ack writes the report-acked event");
		} finally {
			h.teardown();
			rmSync(h.stateRoot, { recursive: true, force: true });
			rmSync(h.mailbox, { recursive: true, force: true });
		}
	});

	test("B6/A3: board render shows obligation rows (overdue marker) and 未落盘事件 N", async () => {
		const { renderBoard } = await import("../domain/board/board-render.ts");
		const { obligationChangeSegments } = await import("../domain/obligations.ts");
		const old = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
		const obligations = [
			{ sessionId: "s-o1", turnId: "t-o1", origin: "injected" as const, kind: "结论" as const, at: old, label: "wk-o1", ageMs: 3 * 3600 * 1000, overdue: true },
			{ sessionId: "s-o2", turnId: "t-o2", origin: "injected" as const, kind: "提问" as const, at: new Date().toISOString(), label: "wk-o2", ageMs: 60_000, overdue: false },
		];
		const row = {
			label: "wk-o1", project: "/p", status: "running", lastAt: old,
			counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 },
			obligationOverdue: true,
		};
		const out = renderBoard([row as never], {
			now: new Date().toISOString(), nowMs: Date.now(),
			obligations: obligations as never, pendingEventWrites: 2,
		});
		assert.match(out, /义务·wk-o1 · 结论 ⏰超2h/, "obligation row with overdue marker");
		assert.match(out, /义务·wk-o2 · 提问/, "fresh obligation row without the marker");
		assert.match(out, /未落盘事件 2/, "unwritten-event counter visible");
		// Change segments: time passing never flips.
		const segs1 = obligationChangeSegments(obligations);
		const segs2 = obligationChangeSegments(obligations.map((o) => ({ ...o, ageMs: o.ageMs + 600_000 })));
		assert.deepEqual(segs1, segs2, "age excluded from the change key");
	});

	test("F12: suppressed idle push leaves the baseline untouched (blocked change re-offered)", async () => {
		// Structural lock: suppression paths return BEFORE the unique post-send
		// advance (board.ts: budget suppress at 2115, judge block at 2104, advance
		// at 2139) — a blocked change is never consumed and re-offers next tick.
		const src = readFileSync(join(process.cwd(), "board", "board.ts"), "utf8");
		const advanceAt = src.indexOf("lastBoardBaseline = { text: line, changeKey, segs: changeSegs, at: now }");
		assert.ok(advanceAt > 0, "post-send baseline advance exists");
		const budgetSuppress = src.indexOf('reason: "budget"');
		const judgeBlock = src.indexOf('verdict.reason === "no-change"');
		assert.ok(budgetSuppress > 0 && budgetSuppress < advanceAt, "budget suppression precedes the advance");
		assert.ok(judgeBlock > 0 && judgeBlock < advanceAt, "judge block precedes the advance");
	});

	test("C8: violation gate does not gate obligation-driven wakes (tail swap skipped)", async () => {
		const src = readFileSync(join(process.cwd(), "board", "board.ts"), "utf8");
		assert.ok(src.includes("violation-gate-bypassed:obligation"), "obligation-driven wake bypasses the classifier tail swap");
		// And the obligation segments are in the change key (the wake fires on them).
		assert.ok(src.includes("obligationChangeSegments"), "obligation segments ride the change key");
	});
});

/** Seed a registry row for the ack-addressing face (sessionFile resolution). */
async function openRegistryForAck(stateRoot: string, sessionId: string): Promise<void> {
	const { openRegistry } = await import("../domain/registry.ts");
	openRegistry().upsert({
		windowId: "@u3wk", label: "u3wk", project: stateRoot, sessionId,
		sessionFile: join(stateRoot, `wk-${sessionId}.jsonl`), dispatched: true,
		role: "worker", createdAt: new Date().toISOString(),
	} as never);
}
