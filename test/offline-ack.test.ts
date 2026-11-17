/**
 * 单 2（offline ack，方案 D）——寻址解耦 + 孤儿投递行可发现性。
 *
 * 上半：`resolveAckTarget` 纯函数（四标识、多候选拒绝批量、voided 不混用）。
 * 下半：真实读取路径——隔离状态根里「账本有记录 / 事件有投递」两侧各缺一半，
 * collectRecords 必须合成「已退」孤儿行并逐条给出 id；逐条 ack（事件）后
 * N 归零、行退出默认视图，且投递不被物理删除。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	mergeAckCandidates,
	resolveAckTarget,
	gatherAllCandidates,
	resolveAckBatchFrom,
	type AckCandidate,
} from "../domain/ack-target.ts";

/* -------------------- 纯函数：寻址 -------------------- */

const cand = (over: Partial<AckCandidate> & { id: string; tab: string }): AckCandidate => ({
	source: "ledger",
	disposition: "待处置",
	kind: "结论",
	...over,
});

test("resolveAckTarget：deliveryId 优先，且不需要活窗/不需要 label 唯一", () => {
	const cs = [
		cand({ id: "d-1", tab: "dead-1" }),
		cand({ id: "d-2", tab: "dead-1", settledAt: "2026-11-11T02:00:00.000Z" }),
		cand({ id: "d-3", tab: "dead-2" }),
	];
	const r = resolveAckTarget({ deliveryId: "d-2", label: "dead-1" }, cs);
	assert.equal(r.ok, true);
	assert.equal(r.ok && r.target.id, "d-2");
});

test("resolveAckTarget：label 唯一命中 → 解析出 tab/sessionId（ack 事件字段来源）", () => {
	const cs = [cand({ id: "d-9", tab: "dead-3", sessionId: "sess-9" })];
	const r = resolveAckTarget({ label: "dead-3" }, cs);
	assert.equal(r.ok, true);
	if (!r.ok) return;
	assert.equal(r.target.id, "d-9");
	assert.equal(r.target.tab, "dead-3");
	assert.equal(r.target.sessionId, "sess-9");
});

test("resolveAckTarget：label 多候选（均已处置也算）→ 报错列 id，拒绝批量", () => {
	const cs = [
		cand({ id: "d-a", tab: "dead-4", settledAt: "2026-11-11T01:00:00.000Z" }),
		cand({ id: "d-b", tab: "dead-4", settledAt: "2026-11-11T02:00:00.000Z" }),
	];
	const r = resolveAckTarget({ label: "dead-4" }, cs);
	assert.equal(r.ok, false);
	if (r.ok) return;
	assert.match(r.error, /2 deliveries for dead-4/);
	assert.match(r.error, /d-a/);
	assert.match(r.error, /d-b/);
	assert.match(r.error, /deliveryId/);
});

test("resolveAckTarget：sessionId 单候选命中 / 多候选报错 / 未命中明确报错", () => {
	const cs = [cand({ id: "d-s", tab: "dead-5", sessionId: "sess-5" })];
	const one = resolveAckTarget({ sessionId: "sess-5" }, cs);
	assert.equal(one.ok, true);
	assert.equal(one.ok && one.target.id, "d-s");

	const multi = resolveAckTarget({ sessionId: "sess-6" }, [
		cand({ id: "d-x", tab: "dead-6", sessionId: "sess-6" }),
		cand({ id: "d-y", tab: "dead-6", sessionId: "sess-6" }),
	]);
	assert.equal(multi.ok, false);
	assert.match(multi.ok ? "" : multi.error, /2 deliveries for session sess-6/);

	const none = resolveAckTarget({ sessionId: "sess-nope" }, cs);
	assert.equal(none.ok, false);
	assert.match(none.ok ? "" : none.error, /no delivery recorded for session sess-nope/);
});

test("resolveAckTarget：voided（死信）不可 ack——不混用 void 与处置语义", () => {
	const cs = [cand({ id: "d-v", tab: "dead-7", voided: true })];
	const byId = resolveAckTarget({ deliveryId: "d-v" }, cs);
	assert.equal(byId.ok, false);
	assert.match(byId.ok ? "" : byId.error, /voided/);
	const byLabel = resolveAckTarget({ label: "dead-7" }, cs);
	assert.equal(byLabel.ok, false);
});

test("resolveAckTarget：无任何标识 → 明确指引；未知 id → 明确报错", () => {
	const cs = [cand({ id: "d-1", tab: "dead-1" })];
	assert.match((resolveAckTarget({}, cs) as { error: string }).error, /deliveryId/);
	assert.match((resolveAckTarget({ deliveryId: "nope" }, cs) as { error: string }).error, /no delivery with id nope/);
});

/* -------------------- 纯函数：批量寻址（补录二十九） -------------------- */

test("gatherAllCandidates：跨 tab 台账 ∪ 事件投影全部 tab，同 id 合并；逐笔 id 寻址可用", () => {
	const all = gatherAllCandidates(
		[
			{ id: "L-1", tab: "t-a", sessionId: "sa", disposition: "待处置" },
			{ id: "L-2", tab: "t-b", disposition: "待处置" },
			{ id: "L-void", tab: "t-a", voided: { reason: "x" } },
		],
		[
			{ tab: "t-a", unacked: new Map([["E-1", { id: "E-1", kind: "结论", settledAt: "2026-11-17T10:00:00.000Z" }]]) },
			{ tab: "t-c", unacked: new Map([["E-2", { id: "E-2", kind: "提问", settledAt: "2026-11-17T11:00:00.000Z" }]]) },
		],
	);
	const byId = new Map(all.map((c) => [c.id, c]));
	assert.equal(byId.get("L-1")?.tab, "t-a");
	assert.equal(byId.get("E-1")?.tab, "t-a");
	assert.equal(byId.get("E-1")?.source, "event");
	assert.equal(byId.get("E-2")?.tab, "t-c");
	assert.equal(byId.get("L-void")?.voided, true);
	assert.equal(all.length, 5, "台账 3 + 事件 2，同 id 合并后 5");
});

test("resolveAckBatchFrom：只取待处置（已处置/死信不在列），settledAt 倒序；空 → 明确报错", () => {
	const cs = [
		cand({ id: "p-old", tab: "t", settledAt: "2026-11-17T09:00:00.000Z" }),
		cand({ id: "p-new", tab: "t", settledAt: "2026-11-17T12:00:00.000Z" }),
		cand({ id: "done", tab: "t", disposition: "已交付" }),
		cand({ id: "dead", tab: "t", voided: true }),
		cand({ id: "other-tab", tab: "u" }),
	];
	const r = resolveAckBatchFrom("t", cs);
	assert.ok(r.ok);
	if (r.ok) assert.deepEqual(r.targets.map((t) => t.id), ["p-new", "p-old"], "只待处置、新账在前");
	const empty = resolveAckBatchFrom("u", [cand({ id: "done-u", tab: "u", disposition: "已交付" })]);
	assert.equal(empty.ok, false);
	assert.match(empty.ok ? "" : empty.error, /no pending deliveries for tab u/);
});

test("mergeAckCandidates：台账 ∪ 事件投影，同 id 合并且台账侧字段优先补缺", () => {
	const merged = mergeAckCandidates(
		"dead-8",
		"sess-8",
		[{ id: "both-1", tab: "dead-8", disposition: "待处置" }],
		[
			{ id: "both-1", kind: "结论", settledAt: "2026-11-11T03:00:00.000Z", summary: "摘要" },
			{ id: "event-only-1", kind: "系统通知", settledAt: "2026-11-11T04:00:00.000Z" },
		],
	);
	const byId = new Map(merged.map((c) => [c.id, c]));
	assert.equal(byId.get("both-1")?.source, "both");
	assert.equal(byId.get("both-1")?.kind, "结论"); // 事件侧补 kind
	assert.equal(byId.get("both-1")?.sessionId, "sess-8"); // 台账/参数补 sessionId
	assert.equal(byId.get("event-only-1")?.source, "event");
	assert.equal(byId.get("event-only-1")?.tab, "dead-8");
});

/* -------------------- 真实读取路径：孤儿行 → ack 归零 -------------------- */

/** 设计报告里的 5 笔真实死账号投递（@124 ×2 / @125 ×3；id 来自事件与账本两侧）。 */
const REAL_DEAD_IDS = [
	"01a1abe2-9c4e-7f3a-9b1d-1794382542794-f2a7a24c",
	"01a1abe2-9c4e-7f3a-9b1d-1794386847523-1ae02e86",
	"01a1abe2-9c4e-7f3a-9b1d-1794386478123-4c0a91de",
	"01a1abe2-9c4e-7f3a-9b1d-1794386931483-35716483",
	"01a1abe2-9c4e-7f3a-9b1d-1794388224670-afee335c",
];

function seedStateRoot(deadLabel: string, ledgerLabel: string): string {
	const root = mkdtempSync(join(tmpdir(), "pps-offline-ack-"));
	// 台账侧：2 笔（其中 1 笔同时有事件 → 双源；1 笔仅台账）
	mkdirSync(join(root, "delivery-ledger"), { recursive: true });
	writeFileSync(
		join(root, "delivery-ledger", "origin-test.json"),
		JSON.stringify({
			v: 1,
			updatedAt: "2026-11-11T05:00:00.000Z",
			deliveries: {
				[REAL_DEAD_IDS[1]!]: {
					id: REAL_DEAD_IDS[1],
					tab: ledgerLabel,
					sessionId: "dead-sess-124",
					kind: "系统通知",
					settledAt: "2026-11-11T02:10:00.000Z",
					disposition: "待处置",
					history: [{ at: "2026-11-11T02:10:00.000Z", from: "待处置", to: "待处置", by: "mailbox" }],
				},
				[REAL_DEAD_IDS[3]!]: {
					id: REAL_DEAD_IDS[3],
					tab: ledgerLabel,
					sessionId: "dead-sess-125",
					kind: "系统通知",
					settledAt: "2026-11-11T02:12:00.000Z",
					disposition: "待处置",
					history: [{ at: "2026-11-11T02:12:00.000Z", from: "待处置", to: "待处置", by: "mailbox" }],
				},
			},
		}),
	);
	// 事件侧：5 笔全有 deliver（含仅事件的 3 笔结论）
	mkdirSync(join(root, "events", "dead-proj"), { recursive: true });
	const lines = REAL_DEAD_IDS.map((id, i) =>
		JSON.stringify({
			v: 1,
			at: `2026-11-11T02:${(10 + i).toString().padStart(2, "0")}:00.000Z`,
			type: "deliver",
			deliveryId: id,
			tab: i >= 3 ? ledgerLabel : deadLabel,
			sessionId: `dead-sess-${i >= 3 ? 125 : 124}`,
			kind: i === 0 || i === 3 ? "结论" : "系统通知",
			project: "dead-proj",
			summary: `死账号投递 #${i + 1}`,
		}),
	);
	writeFileSync(join(root, "events", "dead-proj", "events.jsonl"), `${lines.join("\n")}\n`);
	return root;
}

test("S2/S4 验收：无 board 记录的孤儿投递合成「已退」行，逐条可见 id；逐条 ack 后 N 归零且不删投递", async () => {
	const prevRoot = process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
	const prevEventsProject = process.env.PI_PPS_EVENTS_PROJECT;
	const root = seedStateRoot("dead-tab-124", "dead-tab-125");
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = root;
	process.env.PI_PPS_EVENTS_PROJECT = "dead-proj";
	try {
		const { collectRecords } = await import("../board/board.ts");
		const { emitEvent } = await import("../core/events.ts");
		const before = collectRecords([], "origin-test", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() });
		const rows = before.records.filter((r) => r.orphanDeliveryRow);
		const labels = rows.map((r) => r.label).sort();
		assert.deepEqual(labels, ["dead-tab-124", "dead-tab-125"], "两个死账号各一行（board 台账无行也可见）");
		const ids = rows.flatMap((r) => (r.pendingDeliveries ?? []).map((d) => d.id));
		assert.equal(ids.length, 5, "5 笔死账 id 全部可复制（台账独有 + 事件独有都在）");
		for (const id of REAL_DEAD_IDS) assert.ok(ids.includes(id), `id 可见: ${id}`);
		assert.ok(rows.every((r) => r.status === "exited"), "孤儿行按已退呈现（不冒充在跑）");
		assert.ok(rows.every((r) => (r.counts?.unread ?? 0) > 0), "未读可计（只呈现，不自动销读）");

		// 逐条处置（真实写入路径 = ack 事件；一次一个 id，不批量）
		for (const id of REAL_DEAD_IDS) {
			const tab = REAL_DEAD_IDS.indexOf(id) >= 3 ? "dead-tab-125" : "dead-tab-124";
			emitEvent({ type: "ack", tab, deliveryId: id, disposition: "已交付", offline: true, note: "离线处置验收", by: "test origin" });
		}
		const after = collectRecords([], "origin-test", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() });
		const still = after.records.filter((r) => r.orphanDeliveryRow);
		assert.deepEqual(still.map((r) => r.label), [], "处置完毕 → 孤儿行退出默认视图（N=0 自然消失）");
		// 不物理删除：账本记录仍在（审计可复盘）
		const { loadMergedDeliveryLedger } = await import("../domain/dispositions.ts");
		const ledger = loadMergedDeliveryLedger("origin-test", root);
		// 台账侧那 2 笔记录必须仍在（ack 只加事件，不删投递）
		for (const id of [REAL_DEAD_IDS[1]!, REAL_DEAD_IDS[3]!]) assert.ok(ledger.deliveries[id], `投递记录保留（非物理删除）: ${id}`);
	} finally {
		if (prevRoot === undefined) delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
		else process.env.PI_PROJECT_SWITCHER_STATE_ROOT = prevRoot;
		if (prevEventsProject === undefined) delete process.env.PI_PPS_EVENTS_PROJECT;
		else process.env.PI_PPS_EVENTS_PROJECT = prevEventsProject;
		rmSync(root, { recursive: true, force: true });
	}
});
