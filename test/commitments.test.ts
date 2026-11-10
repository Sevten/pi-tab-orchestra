/**
 * P3b 承诺清单测试（BOARD-EVENTS-UNIFY §12-4）：goal/waitingParty 持久化与
 * 默认值班视图分组、门铃行带名、快照同步。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldProjection, inheritGoal, readProjection } from "../projection.ts";
import {
	countsDeltaLine,
	countsKey,
	renderCommitments,
	waitingOf,
	type TabRecord,
} from "../board-core.ts";
import { extractGoal } from "../dispatch.ts";

const T0 = "2026-11-10T10:00:00.000Z";

/** 构造 TabRecord（带承诺清单扩展字段）。 */
function rec(patch: Partial<TabRecord> & { label: string }): TabRecord {
	return { project: "p", status: "running", lastAt: T0, ...patch };
}

test("fold: spawn 事件带 goal → 投影 goal/startedAt；取首个非空不可原地改写", () => {
	const proj = foldProjection([
		{ v: 1, id: "e1", at: T0, type: "spawn", tab: "a", sessionId: "s1", goal: "实施单 P3b" },
		{ v: 1, id: "e2", at: "2026-11-10T11:00:00.000Z", type: "spawn", tab: "a", sessionId: "s1", goal: "后来的 goal 不覆盖" },
	]);
	const t = proj.tabs.get("a")!;
	assert.equal(t.goal, "实施单 P3b");
	assert.equal(t.startedAt, T0);
});

test("fold: 无 goal 事件（旧流）→ goal 缺省，投影不炸", () => {
	const proj = foldProjection([{ v: 1, id: "e1", at: T0, type: "spawn", tab: "old" }]);
	const t = proj.tabs.get("old")!;
	assert.equal(t.goal, undefined);
	assert.equal(t.startedAt, T0);
});

test("waitingOf：在跑→等tab；未消费投递→等我；提问未答→等你；已结→undefined", () => {
	assert.equal(waitingOf(rec({ label: "r1", status: "running" }))?.party, "等tab");
	assert.equal(
		waitingOf(rec({ label: "r2", status: "reported", deliveries: { pending: 1, debt: 0, followUp: 0, stalePending: 0 } }))
			?.party,
		"等我",
	);
	assert.equal(waitingOf(rec({ label: "r3", status: "reported", pendingQuestions: 1 }))?.party, "等你");
	assert.equal(
		waitingOf(rec({ label: "r4", status: "reported", deliveries: { pending: 0, debt: 1, followUp: 0, stalePending: 0 } }))
			?.party,
		"等你",
	);
	assert.equal(waitingOf(rec({ label: "r5", status: "reported" })), undefined);
});

test("waitingOf：投影叠加的 waitingParty/waitingSince 直接采信", () => {
	const w = waitingOf(rec({ label: "r6", status: "reported", waitingParty: "等我", waitingSince: "2026-11-10T09:00:00.000Z" }))!;
	assert.equal(w.party, "等我");
	assert.equal(w.since, "2026-11-10T09:00:00.000Z");
});

test("renderCommitments：分组序 等你→等我→等tab，组内已等降序，已结不列，goal 回退单名", () => {
	const nowMs = Date.parse("2026-11-10T12:00:00.000Z");
	const records: TabRecord[] = [
		rec({ label: "settled", status: "reported", lastAt: "2026-11-10T11:00:00.000Z" }),
		rec({ label: "run-a", status: "running", goal: "实施单 P3b", startedAt: "2026-11-10T08:00:00.000Z" }),
		rec({ label: "run-b", status: "running", startedAt: "2026-11-10T09:00:00.000Z" }),
		rec({ label: "ask", status: "reported", pendingQuestions: 1, lastAt: "2026-11-10T10:00:00.000Z" }),
		rec({ label: "hold", status: "reported", deliveries: { pending: 2, debt: 0, followUp: 0, stalePending: 0 }, lastAt: "2026-11-10T07:00:00.000Z" }),
	];
	const text = renderCommitments(records, { nowMs });
	assert.match(text, /\[承诺清单\] 未结 4：等你 1 · 等我 1 · 等 tab 2/);
	// 分组序：等你 → 等我 → 等 tab（提问置顶）
	const iAsk = text.indexOf("—— 等你（1）——");
	const iHold = text.indexOf("—— 等我（1）——");
	const iTab = text.indexOf("—— 等tab（2）——");
	assert.ok(iAsk >= 0 && iHold > iAsk && iTab > iHold, "分组序 等你→等我→等tab");
	// 组内已等降序：run-a（08:00 起）在 run-b（09:00 起）前
	assert.ok(text.indexOf("run-a") < text.indexOf("run-b"));
	// goal 一句话入行；提取失败的回退 tab 名展示
	assert.match(text, /实施单 P3b/);
	assert.match(text, /run-b（goal 未提取）/);
	// 已结单不进默认视图
	assert.ok(!text.includes("settled"));
	// 行含 单名|goal|状态|等待方|已等|下一步
	assert.match(text, /ask \(p\) \| ask（goal 未提取） \| 已回执 \| 等你 \| 2\.0h \| tab_ack 处置或回答提问/);
	assert.match(text, /run-a \(p\) \| 实施单 P3b \| 在跑 \| 等tab \| 4\.0h \| 等回执\/中间叙述/);
});

test("renderCommitments：空清单只报零头", () => {
	const text = renderCommitments([rec({ label: "done", status: "reported" })], { nowMs: 0 });
	assert.match(text, /未结 0：等你 0 · 等我 0 · 等 tab 0/);
	assert.ok(!text.includes("done"));
});

test("countsDeltaLine：判变带名、数字没变零标注、prev 缺省纯计数；countsKey 口径不变", () => {
	const mk = (label: string, status: TabRecord["status"], openItems?: string): TabRecord =>
		rec({ label, status, openItems });
	const prev = new Map<string, "在跑" | "已结束" | "待答" | "异常" | "挂账">([
		["a", "在跑"],
		["b", "在跑"],
		["d1", "挂账"],
		["d2", "挂账"],
		["d3", "挂账"],
		["d4", "挂账"],
		["d5", "挂账"],
	]);
	const now = [
		mk("a", "running"),
		mk("b", "running"),
		mk("c", "running"), // 在跑 2→3（+c）
		mk("d1", "reported", "真挂账"),
		mk("d2", "reported", "真挂账"),
		mk("d3", "reported", "真挂账"),
		mk("d4", "reported", "真挂账"),
		// d5 已处置：挂账 5→4（-d5）
	];
	const line = countsDeltaLine(now, prev);
	assert.match(line, /在跑 2→3（\+c）/);
	assert.match(line, /挂账 5→4（-d5）/);
	assert.match(line, /待答 0 · 异常 0/);
	// 判变语义：数字没变 → 无箭头无名单
	const samePrev = new Map(now.map((r) => [r.label, r.status === "running" ? "在跑" as const : "挂账" as const]));
	const same = countsDeltaLine(now, samePrev);
	assert.match(same, /在跑 3 · 待答 0 · 异常 0 · 挂账 4/);
	assert.ok(!same.includes("→"));
	// 首次推送（无 prev）：纯计数
	const first = countsDeltaLine(now);
	assert.match(first, /在跑 3/);
	assert.ok(!first.includes("→"));
	// countsKey 判变键口径不变：数字没变键不变
	assert.equal(countsKey([mk("a", "running")]), countsKey([mk("x", "running")]));
});

test("extractGoal：取首个目标句；样板/标题/列表跳过；失败留空", () => {
	const briefing = "---- Repo state at handoff: HEAD abc, clean tree.\n\n实施单 P3b（承诺清单视图）。现场 /opt/workspace，先 fetch/rebase。\n\n## 验收\n- 用例①";
	assert.equal(extractGoal(briefing), "实施单 P3b（承诺清单视图）。现场 /opt/workspace，先 fetch/rebase。");
	assert.equal(extractGoal("---- only boilerplate\n\n## 标题\n"), "");
	assert.equal(extractGoal(undefined), "");
	assert.equal(extractGoal(""), "");
	assert.ok(extractGoal("x".repeat(300) + "。").length <= 120);
});

test("P3b 快照同步：goal/startedAt 落快照；删快照重建逐项一致", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-p3b-"));
	try {
		const slugDir = join(dir, "events", "proj-a");
		mkdirSync(slugDir, { recursive: true });
		const line = (o: unknown) => JSON.stringify(o) + "\n";
		writeFileSync(
			join(slugDir, "events.jsonl"),
			line({ v: 1, id: "e1", at: T0, type: "spawn", tab: "t1", sessionId: "s1", goal: "一句话目标" }),
		);
		const r1 = readProjection(dir);
		assert.ok(!r1.degraded);
		const t1 = r1.tabs.get("t1")!;
		assert.equal(t1.goal, "一句话目标");
		assert.equal(t1.startedAt, T0);
		assert.ok(existsSync(join(dir, "events", "snapshot.json")), "快照已写（含 goal/startedAt）");
		// 删快照 → 重建，goal/startedAt 逐项一致
		rmSync(join(dir, "events", "snapshot.json"));
		const r2 = readProjection(dir);
		assert.ok(!r2.degraded);
		const t2 = r2.tabs.get("t1")!;
		assert.equal(t2.goal, t1.goal);
		assert.equal(t2.startedAt, t1.startedAt);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("inheritGoal：读事件日志该 sessionId 最新非空 goal；无则留空不猜", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-goal-"));
	try {
		const slugDir = join(dir, "events", "proj-a");
		mkdirSync(slugDir, { recursive: true });
		const line = (o: unknown) => JSON.stringify(o) + "\n";
		writeFileSync(
			join(slugDir, "events.jsonl"),
			line({ v: 1, id: "e1", at: T0, type: "spawn", tab: "t1", sessionId: "s-inherit", goal: "原任务目标" }) +
				line({ v: 1, id: "e2", at: "2026-11-10T11:00:00.000Z", type: "reopen", tab: "t1", sessionId: "s-inherit", goal: "继承后的目标" }) +
				line({ v: 1, id: "e3", at: T0, type: "spawn", tab: "t2", sessionId: "s-other", goal: "别的会话" }),
		);
		assert.equal(inheritGoal("s-inherit", dir), "继承后的目标");
		assert.equal(inheritGoal("s-missing", dir), "");
		assert.equal(inheritGoal("", dir), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
