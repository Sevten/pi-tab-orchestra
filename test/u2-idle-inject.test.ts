/**
 * U2 follow-up acceptance locks (taskbook u2-first-night, deliverable 1):
 *
 * A-fix structural locks - claim and injection are ONE act on ONE code path.
 *
 * The first-night defect: the idle poll-claim wrote WRITTEN->ACCEPTED via the
 * pi `input` observer (enqueue-time event) while the injection call itself
 * could silently fail - the ledger ran ahead of the fact (production chains
 * dl-001f56 / 00a1e7 / 00c8ff stuck in ACCEPTED for hours with no injection).
 *
 * Wiring-level tests here drive the REAL registerHandlers assembly and assert:
 *  - positive: a task book written into the idle instance's mailbox is
 *    injected (sendUserMessage observed) AND WRITTEN->ACCEPTED is written
 *    AND the queue file is removed - all by the same poll tick;
 *  - negative: when injection is refused (pi.sendUserMessage throws), no
 *    ACCEPTED is written and the file stays (ledger never ahead of fact);
 *  - landing: once the accepted text appears in the session entries, the
 *    next tick writes ACCEPTED->LANDED->SETTLED and removes the file
 *    (deliverable 2 - LANDED restored, tick-driven, reload-safe);
 *  - one-path lock (structural): the startup claim and the poll claim both
 *    route through claimDownlinkTx; the input observer no longer writes
 *    ACCEPTED at enqueue time.
 */

import "./setup-guard.ts";
import { test, describe, after as afterAll } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TMP = mkdtempSync(join(tmpdir(), "pps-u2-idle-"));
const SID = "u2idle-1111-2222-3333-444455556666";
const STALE_MSG = "This extension ctx is stale after session replacement or reload";
const INTERVAL_MS = 25;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitUntil(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`waitUntil timeout (${what}) after ${timeoutMs}ms`);
		await sleep(10);
	}
}

interface Harness {
	s: { mailboxPoll: { stop(): void } | null; mySessionId: string };
	fire(event: string, payload: unknown): Promise<unknown>;
	userMessages: string[];
	entries: unknown[];
	stateRoot: string;
	mailbox: string;
}

/** Real assembly (same shape as mailbox-poller-lifecycle.test.ts). */
async function assemble(opts?: { refuseInject?: boolean }) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const userMessages: string[] = [];
	const entries: unknown[] = [];
	const stateRoot = join(TMP, `root-${Math.random().toString(36).slice(2, 8)}`);
	const mailbox = join(TMP, `mail-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(mailbox, { recursive: true });

	const ENV_KEYS = [
		"PI_PPS_TEST",
		"PI_TAB_ORCHESTRA_TAB",
		"PI_TAB_ORCHESTRA_REGISTRY",
		"PI_TAB_ORCHESTRA_STATE_ROOT",
		"PI_TAB_ORCHESTRA_MAILBOX",
		"PI_TAB_ORCHESTRA_DOWNLINK",
		"PI_TAB_ORCHESTRA_MAILBOX_INTERVAL_MS",
		"PI_TAB_ORCHESTRA_BOARD_DIR",
		"PI_PPS_EVENTS_PROJECT",
	] as const;
	const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
	process.env.PI_PPS_TEST = "1";
	for (const k of ENV_KEYS) delete process.env[k];
	process.env.PI_PPS_EVENTS_PROJECT = "u2-idle-test";
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = stateRoot;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(stateRoot, "tabs.json");
	// Import-time env freeze: mailbox.ts freezes MAILBOX_DIR at module load and
	// context.ts reads the env vars at createState - use the canonical var names
	// (same keys the extension reads) set BEFORE createExtension runs.
	process.env["PI_TAB_ORCHESTRA_MAILBOX"] = mailbox;
	process.env["PI_TAB_ORCHESTRA_MAILBOX_INTERVAL_MS"] = String(INTERVAL_MS);
	void 0;

	const api = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool() {},
		registerCommand() {},
		registerFlag() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		registerMarkdownTransformer() {},
		registerToolRenderer() {},
		sendMessage() {},
		sendUserMessage(content: unknown, options?: unknown) {
			if (opts?.refuseInject) throw new Error("sendUserMessage refused (simulated failure)");
			const text = typeof content === "string" ? content : JSON.stringify(content);
			userMessages.push(text);
			// Simulate pi's persistence: the injected message lands in the session
			// entries as a user message (the LANDED fact face).
			entries.push({ type: "message", message: { role: "user", content: [ { type: "text", text } ] } });
		},
		appendEntry() {},
		setSessionName() {},
		getSessionName: () => undefined,
		getActiveTools: () => [],
		getAllTools: () => [],
		getModel: () => undefined,
		getFlag: () => undefined,
	} as never as import("@earendil-works/pi-coding-agent").ExtensionAPI;

	const ctx = {
		sessionManager: {
			getSessionId: () => SID,
			getSessionFile: () => join(TMP, `${SID}.jsonl`),
			getEntries: () => entries,
		},
		ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t } },
		isIdle: () => true,
		hasPendingMessages: () => false,
		cwd: process.cwd(),
		mode: "rpc" as const,
		hasUI: false,
		abort() {},
		getContextUsage: () => ({ percent: 1 }),
	};

	const { createState } = await import("../context.ts");
	const { registerHandlers } = await import("../handlers.ts");
	const s = createState(api);
	registerHandlers(api, s);

	const fire = async (event: string, payload: unknown) => {
		let out: unknown;
		for (const h of handlers.get(event) ?? []) out = await h(payload, ctx);
		return out;
	};
	// Mirror the poller's own state source: claimDownlinkTx reads entries and
	// liveness through s.lastCtx (set by the input handler). Without a prior
	// input event the face would see an empty ctx in tests.
	void fire;

	afterAll(() => {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	return {
		s, fire, userMessages, entries, stateRoot, mailbox,
		async teardown() {
			try { await fire("session_shutdown", { type: "session_shutdown", reason: "quit" }); } catch { /* best effort */ }
		},
	};
}

async function seedDownlink(mailbox: string, text: string, task = true) {
	const { writeDownlink } = await import("../core/tab-env.ts");
	const { recordBirth } = await import("../domain/delivery/ledger.ts");
	const dl = writeDownlink(mailbox, {
		targetSessionId: SID,
		sender: { label: "t-idle", project: "/p" },
		text,
		...(task ? { task: true } : {}),
		at: new Date().toISOString(),
	});
	// Birth discipline (generalized rule, design 5.3): a direct dispatch writes
	// the file and the birth in the same act - the chain reaches WRITTEN. The
	// wiring test must reproduce the production chain shape, otherwise the
	// accept guard (deliveryState) would see a birthless chain and the
	// transition dedupe would degrade.
	recordBirth(dl.id, task ? "task" : "message", "agent:dispatch(test)", { stateRoot: process.env.PI_TAB_ORCHESTRA_STATE_ROOT, reached: "WRITTEN" });
	return dl;
}

const downlinkFiles = (dir: string) =>
	existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith("dl-") && n.endsWith(".json")) : [];

function deliveryEvents(stateRoot: string, id: string): Array<{ from?: string; to?: string; by?: string }> {
	const out: Array<{ from?: string; to?: string; by?: string }> = [];
	const eventsDir = join(stateRoot, "events");
	if (!existsSync(eventsDir)) return out;
	for (const slug of readdirSync(eventsDir)) {
		const p = join(eventsDir, slug, "events.jsonl");
		if (!existsSync(p)) continue;
		for (const line of readFileSync(p, "utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				const e = JSON.parse(line) as { type?: string; deliveryId?: string; from?: string; to?: string; by?: string };
				if (e.type === "delivery" && e.deliveryId === id) out.push({ from: e.from, to: e.to, by: e.by });
			} catch { /* half line */ }
		}
	}
	return out;
}

const hasTransition = (evs: Array<{ from?: string; to?: string }>, from: string, to: string) =>
	evs.some((e) => e.from === from && e.to === to);

describe("u2 idle-inject wiring (deliverable 1)", () => {
	test("positive: idle instance consumes a queued task book - injected + ACCEPTED + file removed, one tick", async () => {
		const h = await assemble();
		try {
			await h.fire("session_start", { type: "session_start", reason: "startup" });
			assert.ok(h.s.mailboxPoll, "poller running");
			// The instance is idle; a task book arrives AFTER startup (the poll path).
			const dl = await seedDownlink(h.mailbox, "u2-idle-wiring: do the thing");
			console.log("SEEDED", dl.id, "files:", downlinkFiles(h.mailbox).length, "poll:", !!h.s.mailboxPoll, "sid:", h.s.mySessionId);
			await waitUntil(() => h.userMessages.some((m) => m.includes("u2-idle-wiring")), 5000, "injection observed");
			await waitUntil(() => downlinkFiles(h.mailbox).length === 0, 5000, "queue file removed");
			const evs = deliveryEvents(h.stateRoot, dl.id);
			assert.ok(hasTransition(evs, "WRITTEN", "ACCEPTED"), "WRITTEN->ACCEPTED written");
			assert.equal(evs.filter((e) => e.from === "WRITTEN" && e.to === "ACCEPTED").length, 1, "exactly one ACCEPTED transition");
			// The accept marker rode with the injection (provenance for the scan).
			assert.ok(h.userMessages.some((m) => m.includes(`[delivery accept:${dl.id}]`)), "accept marker in injected payload");
		} finally {
			await h.teardown();
		}
	});

	test("negative: injection refused -> NO ACCEPTED written, file stays (ledger never ahead of fact)", async () => {
		const h = await assemble({ refuseInject: true });
		try {
			await h.fire("session_start", { type: "session_start", reason: "startup" });
			const dl = await seedDownlink(h.mailbox, "u2-refused: must not be claimed");
			await sleep(300); // several poll ticks
			assert.equal(downlinkFiles(h.mailbox).length, 1, "queue file kept");
			const evs = deliveryEvents(h.stateRoot, dl.id);
			console.log("NEGATIVE evs:", JSON.stringify(evs));
			assert.ok(!hasTransition(evs, "WRITTEN", "ACCEPTED"), "no ACCEPTED written without injection");
			assert.equal(h.userMessages.length, 0, "nothing injected");
		} finally {
			await h.teardown();
		}
	});

	test("landing: accepted text in entries -> next tick writes LANDED + SETTLED and removes the file (deliverable 2)", async () => {
		const h = await assemble();
		try {
			await h.fire("session_start", { type: "session_start", reason: "startup" });
			const dl = await seedDownlink(h.mailbox, "u2-landing: work the task");
			await waitUntil(() => h.userMessages.some((m) => m.includes("u2-landing")), 5000, "injection observed");
			await waitUntil(
				() => hasTransition(deliveryEvents(h.stateRoot, dl.id), "LANDED", "SETTLED"),
				5000,
				"LANDED->SETTLED written by the tick",
			);
			const evs = deliveryEvents(h.stateRoot, dl.id);
			assert.ok(hasTransition(evs, "ACCEPTED", "LANDED"), "ACCEPTED->LANDED");
			assert.ok(hasTransition(evs, "LANDED", "SETTLED"), "LANDED->SETTLED");
			assert.equal(downlinkFiles(h.mailbox).length, 0, "carrier removed after settle");
		} finally {
			await h.teardown();
		}
	});

	test("one-path lock: startup claim routes through the same tx face as the poll claim; the input observer no longer writes ACCEPTED", () => {
		const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
		// The shared face exists and both claim sites call it.
		assert.ok(src.includes("const claimDownlinkTx"), "shared claim face exists");
		assert.ok(src.includes('claimDownlinkTx(dl, dlDir, { by: "session_start-claim" })'), "startup claim uses the shared face");
		assert.ok(src.includes('claimDownlinkTx(dl, s.mailboxDir, { by: "worker:poll-claim" })'), "poll claim uses the shared face");
		// The input observer must NOT write the ACCEPTED transition anymore.
		const acceptBlock = src.slice(src.indexOf('const acceptMatch'), src.indexOf("routeInteractiveInput(event.text, ctx)"));
		assert.ok(!acceptBlock.includes('to: "ACCEPTED"'), "input observer no longer writes ACCEPTED at enqueue time");
		// The ACCEPTED write lives inside the shared face, guarded by consumption.
		const face = src.slice(src.indexOf("const claimDownlinkTx"), src.indexOf("const settleLandedInTick"));
		assert.ok(face.includes('to: "ACCEPTED"'), "the shared face writes ACCEPTED");
		assert.ok(face.indexOf("processDownlinkTx(") < face.indexOf('to: "ACCEPTED"'), "tx before ledger (injection first)");
	});
});

describe("u2 drain tick wiring (deliverable 3)", () => {
	test("PM-process wiring: the board tick installs the drain (setDeliveryDrainDeps called by the extension entry)", () => {
		const entry = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8");
		assert.ok(entry.includes("setDeliveryDrainDeps"), "entry wires the drain adapters");
		const board = readFileSync(join(import.meta.dirname, "..", "board", "board.ts"), "utf8");
		assert.ok(board.includes("runQueuedDrain()"), "board tick runs the drain");
		assert.ok(board.includes("setInterval(tick"), "board tick is a real interval");
		// The drain is installed unconditionally at extension load (PM + workers);
		// expiry itself needs no registry rows - a poisoned corrupt chain is the
		// only skip, asserted in the pipeline test below.
	});

	test("poisoned-chain guard: a corrupt chain (stray WRITTEN->ACCEPTED on a QUEUED birth) is NOT auto-expired by the drain", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "pps-u2-drain-"));
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = tmp;
		process.env.PI_PPS_EVENTS_PROJECT = "u2-drain";
		try {
			const { recordDeliveryTransition } = await import("../domain/delivery/ledger.ts");
			const { drainDeliveries } = await import("../domain/delivery/delivery-pipeline.ts");
			const { replayDeliveries } = await import("../domain/delivery/state-machine.ts");
			const { readAllDeliveryEvents } = await import("../domain/delivery/ledger.ts");
			// A poisoned chain exactly like the first-night 00e30f: QUEUED birth,
			// then stray WRITTEN->ACCEPTED claim faces - corrupt in the state
			// machine's replay, and the naive derive would wrongly move it to
			// ACCEPTED (disqualifying expiry forever).
			recordDeliveryTransition({ deliveryId: "P-poison", from: "QUEUED", to: "QUEUED", by: "agent:dispatch", kind: "spawn" });
			recordDeliveryTransition({ deliveryId: "P-poison", from: "WRITTEN", to: "ACCEPTED", by: "worker:poll-claim" });
			const rec = replayDeliveries(readAllDeliveryEvents({ stateRoot: tmp })).records.get("P-poison");
			assert.ok(rec?.corrupt, "state-machine replay flags the chain corrupt");
			// The drain (expired window, injected clock long past) must leave it.
			const { resolveQueueExpireMs } = await import("../domain/delivery/delivery-pipeline.ts");
			assert.ok(resolveQueueExpireMs() > 0, "expire window resolves");
			const out = await drainDeliveries({
				dispatch: async () => ({ ok: true, message: "" }),
				sendMessage: async () => ({ ok: true, message: "" }),
				steer: async () => ({ ok: true, message: "" }),
				rows: [],
				stateRoot: tmp,
				now: () => Date.now() + 10 * 3600 * 1000, // far past the 4h window
			});
			assert.equal(out.dropped.includes("P-poison"), false, "corrupt chain not auto-expired (needs the sanctioned writer, not a drain side effect)");
			const rec2 = replayDeliveries(readAllDeliveryEvents({ stateRoot: tmp })).records.get("P-poison");
			assert.equal(rec2?.corrupt, true, "still corrupt");
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			delete process.env.PI_PPS_EVENTS_PROJECT;
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
