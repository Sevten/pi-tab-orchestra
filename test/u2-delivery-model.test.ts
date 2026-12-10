/**
 * U2 acceptance locks (delivery-model closeout, design DESIGN-DELIVERY-LOOP
 * sections 5-6): EXPIRED queue timeout with injected clock; queue lines
 * rendered from the ledger with zero probing; the change key excludes
 * durations (clock advance -> no delta; enqueue/dequeue -> delta).
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	enqueueDelivery,
	drainDeliveries,
	resolveQueueExpireMs,
	type QueuedDelivery,
} from "../domain/delivery/delivery-pipeline.ts";
import { readDeliveryEvents, deriveDeliverySnapshot } from "../domain/delivery/ledger.ts";
import { replayDeliveries, type DeliveryRecord } from "../domain/delivery/state-machine.ts";
import { renderQueueLines, queueChangeSegments } from "../domain/board/queue-line.ts";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pps-u2-"));
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = tmp;
	process.env["PI_PPS_EVENTS_PROJECT"] = "u2-test";
	process.env["PI_PPS_EVENTS_FSYNC_MS"] = "0";
});
afterEach(() => {
	delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	delete process.env["PI_PPS_EVENTS_PROJECT"];
	delete process.env["PI_PPS_DSM_QUEUE_EXPIRE_MS"];
	rmSync(tmp, { recursive: true, force: true });
});

/* ---------------- EXPIRED (deliverable 5) ---------------- */

test("u2 expired: default 4h, env-tunable", () => {
	assert.equal(resolveQueueExpireMs({}), 4 * 60 * 60_000);
	assert.equal(resolveQueueExpireMs({ PI_PPS_DSM_QUEUE_EXPIRE_MS: "60000" }), 60_000);
	assert.equal(resolveQueueExpireMs({ PI_PPS_DSM_QUEUE_EXPIRE_MS: "nonsense" }), 4 * 60 * 60_000);
});

test("u2 expired: injected clock - QUEUED delivery over the window transitions QUEUED->EXPIRED and leaves the queue", async () => {
	process.env["PI_PPS_DSM_QUEUE_EXPIRE_MS"] = "60000";
	const born = Date.now() - 120_000; // born 2m ago, window 1m
	const d = enqueueDelivery(
		"spawn",
		{ plan: { mode: "clean", targetCwd: "/tmp/u2-x" } as never },
		{ stateRoot: tmp, admission: { admitted: false, behind: "T18·pi-tab-orchestra（你）", reason: "dirty/2 files" }, now: () => new Date(born).toISOString() },
	);
	const out = await drainDeliveries({
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		rows: [],
		stateRoot: tmp,
	});
	assert.ok(out.dropped.includes(d.id), "expired entry is dropped");
	const chain = readDeliveryEvents(d.id, { stateRoot: tmp }).map((e) => e.to);
	assert.deepEqual(chain, ["QUEUED", "EXPIRED"]);
	const evs = readDeliveryEvents(d.id, { stateRoot: tmp });
	assert.equal((evs[1] as Record<string, unknown>).reason, "queue-timeout");
	// the snapshot no longer holds a QUEUED row (the board line disappears)
	const snap = deriveDeliverySnapshot({ stateRoot: tmp });
	const rec = snap.get(d.id);
	assert.ok(rec);
	assert.equal(rec.state, "EXPIRED");
});

test("u2 expired: young QUEUED delivery survives the drain tick", async () => {
	process.env["PI_PPS_DSM_QUEUE_EXPIRE_MS"] = "600000";
	const born = Date.now() - 60_000; // born 1m ago, window 10m
	const d = enqueueDelivery(
		"message",
		{ targetRef: "T1", text: "x" },
		{ stateRoot: tmp, admission: { admitted: false, behind: "T1", reason: "busy" }, now: () => new Date(born).toISOString() },
	);
	const out = await drainDeliveries({
		sendMessage: async () => ({ ok: true, message: "sent" }),
		dispatch: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		rows: [],
		stateRoot: tmp,
	});
	assert.ok(out.dispatched.includes(d.id), "not expired: flows through");
});

/* ---------------- queue line rendering (deliverable 6) ---------------- */

function recOf(id: string, state: DeliveryRecord["state"], enqueuedAt: string, kind?: string): DeliveryRecord {
	return { id, state, since: enqueuedAt, enqueuedAt, transitions: 1, corrupt: false, ...(kind ? { kind } : {}) };
}

test("u2 queue line: fields from the ledger, zero probing (wait/position/behind/reason)", () => {
	const born1 = "2026-12-09T08:00:00Z";
	const born2 = "2026-12-09T09:00:00Z";
	const nowMs = Date.parse("2026-12-09T10:13:00Z");
	const records = [recOf("P1", "QUEUED", born1, "spawn"), recOf("P2", "QUEUED", born2, "spawn"), recOf("P3", "WRITTEN", born2, "spawn")];
	const events = [
		{ type: "delivery", deliveryId: "P1", from: "QUEUED", to: "QUEUED", at: born1, by: "agent:dispatch", kind: "spawn", behind: "T18·pi-tab-orchestra（你）", reason: "dirty/3 files", payload: { plan: { targetCwd: "/repo" } } },
		{ type: "delivery", deliveryId: "P2", from: "QUEUED", to: "QUEUED", at: born2, by: "agent:dispatch", kind: "spawn", behind: "T7·worker", reason: "busy", payload: { plan: { targetCwd: "/repo" } } },
		{ type: "delivery", deliveryId: "P3", from: "QUEUED", to: "WRITTEN", at: born2, by: "agent:dispatch", kind: "spawn" },
	];
	const lines = renderQueueLines(records, events, nowMs);
	assert.equal(lines.length, 2, "only QUEUED rows render");
	// birth order = queue order: P1 ahead of P2 on the same key
	const l1 = lines.find((r) => r.id === "P1")!.line;
	const l2 = lines.find((r) => r.id === "P2")!.line;
	assert.ok(l1.includes("⏳ P1 (spawn)"), `line head: ${l1}`);
	assert.ok(l1.includes("排队 2h13m"), `wait time from birth vs now: ${l1}`);
	assert.ok(l1.includes("前面 0 条"), `position: ${l1}`);
	assert.ok(l1.includes("等 T18·pi-tab-orchestra（你）（树脏：3 files）"), `behind + reason from the EVENT: ${l1}`);
	assert.ok(l1.includes("绕过：worktree 重派"), `bypass hint always present: ${l1}`);
	assert.ok(l2.includes("前面 1 条"), `P2 has P1 ahead: ${l2}`);
	assert.ok(l2.includes("等 T7·worker（忙）"), `busy reason: ${l2}`);
});

test("u2 queue line: change key excludes durations (clock advance -> no delta)", () => {
	const born = "2026-12-09T08:00:00Z";
	const events = [
		{ type: "delivery", deliveryId: "P1", from: "QUEUED", to: "QUEUED", at: born, by: "agent:dispatch", kind: "spawn", behind: "T18·pi-tab-orchestra（你）", reason: "dirty/3 files", payload: { plan: { targetCwd: "/repo" } } },
	];
	const records = [recOf("P1", "QUEUED", born)];
	const t0 = Date.parse("2026-12-09T09:00:00Z");
	const t1 = Date.parse("2026-12-09T11:00:00Z"); // 2h later, same facts
	assert.deepEqual(
		queueChangeSegments(renderQueueLines(records, events, t0)),
		queueChangeSegments(renderQueueLines(records, events, t1)),
		"clock advance does not flip the change key (P8)",
	);
});

test("u2 queue line: change key flips on enqueue / position / blocker / dequeue", () => {
	const born = "2026-12-09T08:00:00Z";
	const nowMs = Date.parse("2026-12-09T09:00:00Z");
	const mk = (rows: DeliveryRecord[], evs: unknown[]) => queueChangeSegments(renderQueueLines(rows, evs as never, nowMs));
	const records = [recOf("P1", "QUEUED", born)];
	const events = [{ type: "delivery", deliveryId: "P1", from: "QUEUED", to: "QUEUED", at: born, by: "a", kind: "spawn", behind: "T1", reason: "busy", payload: { plan: { targetCwd: "/r" } } }];
	const base = mk(records, events);
	assert.ok(base.length === 1, "enqueued: segment exists");
	// position change: a younger row joins the same key (P1 stays ahead; P2 has position 1)
	const records2 = [...records, recOf("P2", "QUEUED", "2026-12-09T08:30:00Z")];
	const events2 = [...events, { type: "delivery", deliveryId: "P2", from: "QUEUED", to: "QUEUED", at: "2026-12-09T08:30:00Z", by: "a", kind: "spawn", behind: "T1", reason: "busy", payload: { plan: { targetCwd: "/r" } } }];
	assert.notDeepEqual(mk(records2, events2), base, "position change flips the key");
	// blocker change
	const events3 = [{ ...events[0], behind: "T7·other" }];
	assert.notDeepEqual(mk(records, events3), base, "blocker change flips the key");
	// dequeue: the row leaves QUEUED -> the segment disappears (the flip IS the wake)
	const records4 = [recOf("P1", "WRITTEN", born)];
	assert.deepEqual(mk(records4, events), [], "dequeued-or-expired: segment gone, key flips");
});

/* ---------------- birth acceptance locks ---------------- */

test("u2 birth: direct-path chain QUEUED->WRITTEN then WRITTEN->ACCEPTED replays non-corrupt", () => {
	const out = replayDeliveries([
		{ type: "delivery", deliveryId: "P9", from: "QUEUED", to: "WRITTEN", at: "2026-12-09T08:00:00Z", by: "agent:dispatch", kind: "spawn" },
		{ type: "delivery", deliveryId: "P9", from: "WRITTEN", to: "ACCEPTED", at: "2026-12-09T08:01:00Z", by: "worker:input-hook" },
	]);
	const rec = out.records.get("P9")!;
	assert.equal(rec.corrupt, false);
	assert.equal(rec.state, "ACCEPTED");
});

test("u2 receipt: self-blocked queue names the caller; escape clause present", async () => {
	// spawn.ts receipt copy — grep-locked here (source-shape lock, no runner needed)
	const src = (await import("node:fs")).readFileSync("tools/spawn.ts", "utf8");	assert.ok(src.includes("已排队 ${queued.id}"), "receipt line present");
	assert.ok(src.includes("不想等：用 worktree 参数重派可立即执行"), "escape clause present");
	assert.ok(src.includes('behind: blocker') || src.includes("behind: blocker"), "behind fact on the event");
	assert.ok(src.includes("admission: { admitted: false, behind: blocker, reason }"), "queued path goes through the one enqueue with the verdict");
	assert.ok(src.includes('"you (the dispatcher\'s own tree)"'), "self-blocked queue names the caller");
});

/* ---------------- queue-line field hygiene (E-fix, U2 follow-up) ---------------- */

test("u2 queue line: blocker and reason never render as duplicated text", () => {
	const born = "2026-12-09T08:00:00Z";
	const records = [recOf("P1", "QUEUED", born)];
	// (a) healthy facts: blocker ref + machine reason -> both shown, distinct
	const events = [
		{ type: "delivery", deliveryId: "P1", from: "QUEUED", to: "QUEUED", at: born, by: "a", kind: "spawn", behind: "T18·pm", reason: "dirty/3 files", payload: { plan: { targetCwd: "/r" } } },
	];
	const lines = renderQueueLines(records, events, Date.parse(born) + 120_000).map((r) => r.line);
	assert.match(lines[0], /等 T18·pm（树脏：3 files）/, "blocker tab ref + machine reason");
	assert.ok(!lines[0].includes("目录被占"), "no duplicated fallback copy");
	// (b) missing facts: explicit unknown markers, never a duplicated copy
	const events2 = [{ type: "delivery", deliveryId: "P1", from: "QUEUED", to: "QUEUED", at: born, by: "a", kind: "spawn" }];
	const lines2 = renderQueueLines(records, events2, Date.parse(born) + 60_000).map((r) => r.line);
	assert.match(lines2[0], /等 未知阻挡者（原因未知）/, "lost facts render as unknown, not duplicated 目录被占");
});
