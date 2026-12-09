/**
 * 看板严格一致·机械对账（2026-11-24 拍板）验收测试。
 * A：graceful-quit 关窗同步删快照/registry（纯函数层无法测 tmux，钉字段口径在
 *    close.test；此处钉 C/B/E 渲染口径 + GC 机械判据）。
 * B：快照新鲜度退役——mergeSnapshots 不再按 lastEventAt 滤。
 * C：无窗快照不成行（快照来源行也判死，orphan-snapshot 状态退役）。
 * E：presentedAnomaly 机械重建（信号 × 投影 lastReadAt）。
 */
import "./setup-guard.ts";
import { test, describe } from "node:test";
import assert from "node:assert/strict";

const { mergeSnapshots, renderBoard, rebuildPresentedAnomaly, mechPhaseOf, fiveStateOf, isAnomalousRow } = await import(
	"../domain/board/board-render.ts"
);
const reconcile = await import("../domain/reconcile-core.ts");
const { annotateSnapshotRunning, planSnapshotGc } = reconcile;
type OwnershipContext = import("../domain/reconcile-core.ts").OwnershipContext;

const ctx = (partial: Partial<OwnershipContext> = {}): OwnershipContext => ({
	windowIdBySessionId: partial.windowIdBySessionId ?? new Map(),
	aliveWindowIds: partial.aliveWindowIds ?? new Set(),
	fresh: partial.fresh ?? { freshSessions: new Set() },
	available: partial.available ?? true,
});

describe("机械对账 B：快照新鲜度退役", () => {
	test("无 lastEventAt / 陈旧快照照常入列（行存在与否只由窗口持有决定）", () => {
		const out = mergeSnapshots([], [
			{ label: "no-ts", project: "p", phase: "idle" },
			{ label: "stale", project: "p", phase: "idle", lastEventAt: "2020-01-01T00:00:00Z" },
		]);
		assert.deepEqual(out.map((r) => r.label).sort(), ["no-ts", "stale"]);
		assert.equal(out[0].status, "running");
	});
});

describe("机械对账 C：无窗快照不成行（快照来源行也判死）", () => {
	test("快照来源行无窗 → dead-inferred（不再标 orphan-snapshot 留板）", () => {
		const { records, summary } = annotateSnapshotRunning(
			[{ label: "ghost", sessionId: "sid-ghost", project: "p", status: "running", lastAt: "" }],
			new Set(["ghost"]), // 快照来源
			ctx(),
		);
		assert.equal(records[0]!.status, "dead-inferred");
		assert.equal(summary.orphaned, 1);
		assert.equal(summary.window, 0);
		// 渲染层：无窗快照不进活窗区
		const text = renderBoard(records, { nowMs: 0, ownership: summary });
		assert.match(text, /活窗 0/);
		assert.ok(!/\| ghost +\|/.test(text), "无窗快照不成行");
		assert.equal(mechPhaseOf({ label: "g", project: "p", status: "orphan-snapshot", lastAt: "" } as never), "已退", "历史残留 orphan 行按终态呈现");
		assert.equal(fiveStateOf({ label: "g", project: "p", status: "orphan-snapshot", lastAt: "" } as never), "已结束", "orphan → 异常 特判退役");
		assert.equal(isAnomalousRow({ label: "g", project: "p", status: "orphan-snapshot", lastAt: "" } as never), false);
	});
	test("GC 判据纯机械：无窗即候选（新快照也候选；超龄阈值退役）", () => {
		const files = [{ name: "sid-ghost.status.json", sessionId: "sid-ghost", label: "ghost", mtimeMs: Date.now(), lastEventAt: new Date().toISOString() }];
		const plan = planSnapshotGc(files, new Set(), ctx(), { maxAgeMs: 7 * 24 * 3600 * 1000, nowMs: Date.now() });
		assert.equal(plan.candidates.length, 1, "maxAgeMs 传入也不消费——无窗即候选");
	});
});

describe("机械对账 E：presentedAnomaly 机械重建（跨进程一致）", () => {
	test("信号 firing + 投影行有 lastReadAt → 机械登记已呈现（补缺不覆盖）", () => {
		const map = new Map<string, string>();
		const added = rebuildPresentedAnomaly(
			map,
			[{ kind: "err-burst", tabLabel: "t1" }, { kind: "out-stuck", tabLabel: "t2" }],
			(label) => (label === "t1" ? "2026-11-24T01:00:00Z" : undefined),
		);
		assert.equal(added, 1);
		assert.equal(map.get("anom:err-burst:t1"), "2026-11-24T01:00:00Z");
		assert.equal(map.has("anom:out-stuck:t2"), false, "无查看记录 → 未呈现，留给首次注入");
		// 幂等补缺不覆盖：已有登记的指纹不动
		const map2 = new Map([["anom:err-burst:t1", "2026-11-01T00:00:00Z"]]);
		rebuildPresentedAnomaly(map2, [{ kind: "err-burst", tabLabel: "t1" }], () => "2026-11-24T00:00:00Z");
		assert.equal(map2.get("anom:err-burst:t1"), "2026-11-01T00:00:00Z", "本进程第一手事实不被投影覆盖");
	});
});
