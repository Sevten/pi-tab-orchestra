/**
 * 标签碰撞回归（2026-11-16 单）：
 * ① name 参数生效路径（dispatchToTab → registry/事件 label 同源）；
 * ② name 缺失回落标签不再同月同名（2026-11-16 实测：slice(0,8) 取到「2026-11-」，
 *    同月所有回落标签同名，与八天前已退旧窗碰撞致看板串内容）；
 * ③ 同 label 两个 sessionId：投影按 sessionId 分行，各自 Outcome/ack 不串；
 * ④ 残留回执剔除（dropStaleLabelReport）：【2026-11-17 起降为老格式回执兜底路径】
 *    新格式回执头带 sid（parseReportMessage 精确归属），本时点判据仅对老格式
 *    （无 sid，label 匹配）生效——保留作为降级路径的行为锁。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { after as afterAll } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchToTab, type DispatchPlan } from "../dispatch/dispatch.ts";
import { openRegistry } from "../domain/registry.ts";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { foldProjection, projectionRowFor } from "../domain/projection.ts";
import { dropStaleLabelReport } from "../domain/board/board-render.ts";

process.env.PI_TAB_ORCHESTRA_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-label-state-"));
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-labelcol-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

process.env.PI_PPS_EVENTS_PROJECT = "label-collision-test";
afterAll(() => rmSync(process.env.PI_TAB_ORCHESTRA_STATE_ROOT!, { recursive: true, force: true }));

const tmux = {
	spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }),
} as never;

function plan(over: Partial<DispatchPlan> = {}): DispatchPlan {
	return { mode: "clean", targetCwd: "/proj/lc", briefing: "do it", ...over };
}

test("① name 参数生效：label 与会话名、registry 同源", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-label-name-");
	try {
		const registry = openRegistry(`${dir}/tabs.json`);
		const outcome = await dispatchToTab(
			{ tmux, registry, tabs: [], origin: { cwd: "/a", sessionId: "o1" }, maxTabs: 5, mailboxDir: dir },
			plan({ name: "origin-budget-soften" }),
		);
		assert.equal(outcome.ok, true);
		assert.equal(outcome.label, "origin-budget-soften", "label = 传入 name（实测事故：回落为项目名+日期）");
		const rec = registry.load()[0];
		assert.equal(rec.label, "origin-budget-soften", "registry 落库同源");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("② name 缺失回落标签：分层规范（拍板单①：工人取任务名，无任务名回落 adhoc）", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-label-fb-");
	try {
		const registry = openRegistry(`${dir}/tabs.json`);
		const outcome = await dispatchToTab(
			{ tmux, registry, tabs: [], origin: { cwd: "/a", sessionId: "o1" }, maxTabs: 5, mailboxDir: dir },
			plan(),
		);
		assert.equal(outcome.ok, true);
		assert.match(outcome.label ?? "", /^lc-/, "回落标签以项目名开头");
		assert.doesNotMatch(outcome.label ?? "", /2026-11/, "不再出现日期段（旧 bug 形态）");
		assert.doesNotMatch(outcome.label ?? "", /[0-9a-f]{8}$/, "会话尾号哈希不再示人（拍板单①）");
		assert.notEqual(
			sessionIdFromSessionFile(registry.load()[0].sessionFile!).slice(0, 8),
			"",
		);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("③ 同 label 两个 sessionId：投影分行，各自投递/ack 不串", () => {
	const AT = "2026-11-16T10:00:00.000Z";
	const ev = (o: Record<string, unknown>) => ({ v: 1, at: AT, ...o } as never);
	// 2026-11-08 旧窗与 2026-11-16 新窗回落标签同名
	const old1 = ev({ id: "e1", type: "spawn", tab: "pi-tab-orchestra-2026-11-", sessionId: "s-old" });
	const old2 = ev({ id: "e2", type: "deliver", tab: "pi-tab-orchestra-2026-11-", sessionId: "s-old", deliveryId: "d-old", kind: "结论", summary: "旧窗八天前的结论", settledAt: AT });
	const old3 = ev({ id: "e3", type: "exit", tab: "pi-tab-orchestra-2026-11-", sessionId: "s-old", by: "idle-exit" });
	const new1 = ev({ id: "e4", type: "spawn", tab: "pi-tab-orchestra-2026-11-", sessionId: "s-new" });
	const new2 = ev({ id: "e5", type: "deliver", tab: "pi-tab-orchestra-2026-11-", sessionId: "s-new", deliveryId: "d-new", kind: "结论", summary: "新单的结论", settledAt: AT });
	const p = foldProjection([old1, old2, old3, new1, new2]);
	const oldRow = projectionRowFor(p, { label: "pi-tab-orchestra-2026-11-", sessionId: "s-old" });
	const newRow = projectionRowFor(p, { label: "pi-tab-orchestra-2026-11-", sessionId: "s-new" });
	assert.ok(oldRow && newRow, "两代各自成行");
	assert.ok(oldRow !== newRow);
	assert.ok(oldRow.unacked.has("d-old") && !oldRow.unacked.has("d-new"), "旧窗行只含旧投递");
	assert.ok(newRow.unacked.has("d-new") && !newRow.unacked.has("d-old"), "新单行只含新投递（串内容缺陷回归锚）");
	assert.equal(newRow.phase, "running", "新单在跑不受旧窗 exit 影响");
	assert.equal(oldRow.phase, "exited");
	// 无 sessionId 时的消歧：非终态优先
	assert.equal(projectionRowFor(p, { label: "pi-tab-orchestra-2026-11-" }), newRow);
});

test("④ dropStaleLabelReport：上一代同 label 残留回执早于本轮 startedAt 即剔除", () => {
	const rec = {
		label: "same-label",
		project: "p",
		status: "reported" as const,
		outcome: "旧窗 Outcome：tab_remodel 第一档 ctl 直通已实施",
		changes: "code/x.ts",
		openItems: "",
		lastAt: "2026-11-08T10:00:00.000Z",
	};
	const kept = dropStaleLabelReport(rec, "2026-11-08T09:00:00.000Z");
	assert.equal(kept.outcome, rec.outcome, "本轮运行期内（startedAt 早于回执）的回执保留");
	const dropped = dropStaleLabelReport(rec, "2026-11-16T10:00:00.000Z");
	assert.equal(dropped.outcome, undefined, "新单行不显示旧窗回执");
	assert.equal(dropped.changes, undefined);
	assert.equal(dropped.label, "same-label", "其余字段不动");
});
