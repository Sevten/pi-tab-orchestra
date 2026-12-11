/**
 * Pull-mode leg B regression locks (docs/TASKBOOK-pull-mode.md §4):
 *   1. worker send rejected server-side; board pending still correct
 *   2. two delivered turns, ack only the first: the second is still pending;
 *      a narration turn yields zero pending
 *   3. tab_history / reads leave state unchanged (pure-read lock, grep-level)
 *   4. exited worker last-turn conclusion unacked: board shows pending with the
 *      T-number recovered from tab-id assign events
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deliverOnSettle } from "../delivery/delivery.ts";
import { derivePendingFromReading, derivePending } from "../domain/pending.ts";
import { readSessionReading } from "../domain/session-reader.ts";
import { emitEvent } from "../core/events.ts";
import { collectRecords } from "../board/board.ts";
import { renderBoard } from "../domain/board/board-render.ts";

function writeSession(dir: string, turns: string[]): string {
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: dir }];
	let parent: string | null = null;
	let n = 0;
	for (const text of turns) {
		const uid = `u${++n}`;
		lines.push({ type: "message", id: uid, parentId: parent, timestamp: `t${n}a`, message: { role: "user", content: [{ type: "text", text: `turn ${n}` }] } });
		const aid = `a${n}`;
		lines.push({ type: "message", id: aid, parentId: uid, timestamp: `t${n}b`, message: { role: "assistant", content: [{ type: "text", text }] } });
		parent = aid;
	}
	const file = join(dir, "session.jsonl");
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	return file;
}

function withRoot(fn: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "pps-legb-"));
	const prevRoot = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	const prevReg = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(root, "tabs.json");
	try {
		fn(root);
	} finally {
		if (prevRoot === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = prevRoot;
		if (prevReg === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		else process.env.PI_TAB_ORCHESTRA_REGISTRY = prevReg;
		rmSync(root, { recursive: true, force: true });
	}
}

function seedWorker(root: string, opts: { label: string; sessionId: string; sessionFile: string; phase?: string }): void {
	mkdirSync(join(root, "ctl"), { recursive: true });
	writeFileSync(
		join(root, "tabs.json"),
		JSON.stringify({
			tabs: [{
				windowId: "@90", label: opts.label, project: "/tmp/proj", sessionId: opts.sessionId,
				sessionFile: opts.sessionFile, dispatched: true, role: "worker", createdAt: "t0",
			}],
		}),
	);
	writeFileSync(
		join(root, "ctl", `${opts.sessionId}.status.json`),
		JSON.stringify({
			v: 1, sessionId: opts.sessionId, label: opts.label, project: "/tmp/proj", dispatched: true,
			phase: opts.phase ?? "idle", failStreak: 0, lastEventAt: new Date().toISOString(),
			usage: { contextLevel: 0.1 }, lastTools: [],
		}),
	);
}

test("lock 1: worker send is rejected server-side (report stays in the session file)", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-legb-send-"));
	try {
		const file = writeSession(root, ["done\nkind: 结论"]);
		const out = await deliverOnSettle({
			originSessionId: "manager-1",
			tabSessionId: "worker-1",
			tabCwd: root,
			sessionFile: file,
			mailboxDir: join(root, "mailbox"),
			role: "worker",
		});
		assert.equal(out.ok, false, "worker send rejected");
		assert.match(out.message, /worker has no sending permission/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("lock 2: ack only the first turn leaves the second pending; narration => 0", () => {
	const root = mkdtempSync(join(tmpdir(), "pps-legb-turns-"));
	try {
		const twoTurns = writeSession(root, ["first\nkind: 结论", "second\nkind: 结论"]);
		const reading = readSessionReading(twoTurns);
		const all = derivePendingFromReading("w", reading, undefined);
		assert.ok(all);
		const firstTurnId = reading.turns[0]!.messages.filter((m) => m.role === "assistant")[0]!.entryId!;
		const secondTurnId = reading.turns[1]!.messages.filter((m) => m.role === "assistant")[0]!.entryId!;
		assert.equal(all.turnId, secondTurnId, "pending tracks the LAST turn");
		const afterFirstAck = derivePendingFromReading("w", reading, new Set([firstTurnId]));
		assert.equal(afterFirstAck?.turnId, secondTurnId, "acking only the first leaves the second pending");

		const narration = writeSession(mkdtempSync(join(tmpdir(), "pps-legb-narr-")), ["progress\nkind: 中间叙述"]);
		assert.equal(derivePending({ sessionId: "w", sessionFile: narration }, undefined), null, "narration never enters pending");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("lock 3: tab_history is a pure read (no read/readIds writes in the tool or board projection)", () => {
	const tool = readFileSync(join(process.cwd(), "tools", "board.ts"), "utf8");
	assert.ok(!/type:\s*"read"/.test(tool), "tools/board.ts never writes read events");
	assert.ok(!/readDeliveryIds/.test(tool), "tools/board.ts has no readIds writes");
});

test("lock 4: exited worker unacked conclusion => board pending with the event-recovered T-number", () => {
	withRoot((root) => {
		const file = writeSession(root, ["finished\nkind: 结论"]);
		seedWorker(root, { label: "wk-exited", sessionId: "s-wk", sessionFile: file, phase: "exited" });
		emitEvent({ type: "tab-id", tab: "wk-exited", sessionId: "s-wk", tabId: "T42", action: "assign", project: "/tmp/proj" }, { stateRoot: root });
		// U3: pending is the obligation event, not a session-file derivation — the
		// exited worker's report-ready (written unconditionally at turn end) is the fact.
		emitEvent({ type: "report-ready", tab: "wk-exited", sessionId: "s-wk", turnId: "turn-wk-1", origin: "injected", kind: "结论", project: "/tmp/proj" } as never, { stateRoot: root });
		// F2 scope (2026-12-11): the reader = the dispatcher session/its own project
		// scope; the dlId-less obligation belongs to the session's project PM scope.
		const rec = collectRecords([], "manager-1", { available: false, windowIdBySessionId: new Map(), aliveWindowIds: new Set() }, { selfProject: "/tmp/proj" });
		const row = rec.records.find((r) => r.label === "wk-exited");
		assert.ok(row, "exited worker row present");
		assert.equal(row!.counts?.inCount, 1, "pending shown for the exited worker");
		const out = renderBoard(rec.records, { now: new Date().toISOString(), nowMs: Date.now(), tabIdBySessionId: new Map() });
		assert.match(out, /T42/, "T-number recovered from the tab-id assign event");
	});
});
