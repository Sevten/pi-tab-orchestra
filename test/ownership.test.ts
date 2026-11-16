/**
 * 补录十九：快照计数真实性（渲染时归属判定）。
 * 覆盖验收用例：①无主快照行 ②有主快照行 ③tmux 不可用保守 ④计数口径自证 ⑤幂等。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { annotateSnapshotRunning, emptyOwnershipSummary, ORPHAN_REASON_DEFAULT, type OwnershipContext } from "../domain/reconcile-core.ts";
import { countsKey, countsLine, renderBoard } from "../domain/board-core.ts";
import type { TabRecord } from "../domain/board-core.ts";

function ctx(overrides: Partial<OwnershipContext> = {}): OwnershipContext {
	return {
		windowIdByLabel: new Map<string, string>(overrides.windowIdByLabel ?? []),
		aliveWindowIds: overrides.aliveWindowIds ?? new Set<string>(),
		...(overrides.legacy ? { legacy: overrides.legacy } : {}),
		available: overrides.available ?? true,
	};
}

function snapRow(label: string, project = "p"): TabRecord {
	return { label, project, status: "running", lastAt: "" };
}

describe("补录十九 快照行归属判定（annotateSnapshotRunning）", () => {
	it("①无主快照行：不计在跑、相位=快照(无主)，行保留不删", () => {
		const { records, summary } = annotateSnapshotRunning(
			[snapRow("stale-1")],
			new Set(["stale-1"]),
			ctx({ legacy: { windowNames: new Set(), freshLabels: new Set() } }),
		);
		assert.equal(records[0].status, "orphan-snapshot");
		assert.equal(records[0].orphanReason, ORPHAN_REASON_DEFAULT);
		assert.ok(records[0].orphanAt);
		assert.equal(summary.orphaned, 1);
		assert.equal(summary.window, 0);
		// 计数口径（§15）：活窗=回合内+空闲，orphan 归空闲不计活窗
		assert.equal(countsKey(records).split("|")[0], "0");
		assert.match(countsLine(records), /活窗 0/);
	});

	it("②b 台账/投影来源 running 行无主（e2e 造数/僵尸）：内存视图标 dead-inferred，不计活窗不进页脚", () => {
		// 2026-11-11 拍板：无窗口持有且快照无近期活动的台账 running 行不得计入活窗
		const fake = snapRow("e2e-fake");
		const { records, summary } = annotateSnapshotRunning(
			[fake, snapRow("real", "p")],
			new Set(["real"]), // e2e-fake 是台账来源行（不在快照来源集）
			ctx({ legacy: { windowNames: new Set(["real"]), freshLabels: new Set(["real"]) } }),
		);
		const byLabel = new Map(records.map((r) => [r.label, r]));
		assert.equal(byLabel.get("e2e-fake")!.status, "dead-inferred");
		assert.equal(byLabel.get("real")!.status, "running");
		assert.equal(summary.deadInferred, 1);
		assert.match(countsLine(records), /活窗 1/);
		assert.equal(countsKey(records).split("|")[0], "1");
	});

	it("②c 台账来源行有窗口持有：计活窗（不被误杀）", () => {
		const { records } = annotateSnapshotRunning(
			[snapRow("held")],
			new Set([]),
			ctx({ windowIdByLabel: new Map([["held", "@7"]]), aliveWindowIds: new Set(["@7"]) }),
		);
		assert.equal(records[0].status, "running");
		assert.match(countsLine(records), /活窗 1/);
	});

	it("②有主快照行（windowId 活着 / 窗口名匹配）：照常 running", () => {
		const byWindowId = annotateSnapshotRunning(
			[snapRow("a")],
			new Set(["a"]),
			ctx({ windowIdByLabel: new Map([["a", "@1"]]), aliveWindowIds: new Set(["@1"]) }),
		);
		assert.equal(byWindowId.records[0].status, "running");
		assert.equal(byWindowId.summary.window, 1);

		const byName = annotateSnapshotRunning(
			[snapRow("b")],
			new Set(["b"]),
			ctx({ legacy: { windowNames: new Set(["b"]), freshLabels: new Set() } }),
		);
		assert.equal(byName.records[0].status, "running");
		assert.equal(byName.summary.window, 1);
	});

	it("②b 无窗口但会话近期有活动（fresh）：保守 running，不计入窗口持有", () => {
		const { records, summary } = annotateSnapshotRunning(
			[snapRow("busy")],
			new Set(["busy"]),
			ctx({ legacy: { windowNames: new Set(), freshLabels: new Set(["busy"]) } }),
		);
		assert.equal(records[0].status, "running");
		assert.equal(summary.fresh, 1);
	});

	it("③tmux 不可用：保守跳过判定，行维持 running，summary.available=false", () => {
		const { records, summary } = annotateSnapshotRunning(
			[snapRow("x")],
			new Set(["x"]),
			ctx({ available: false }),
		);
		assert.equal(records[0].status, "running");
		assert.deepEqual(summary, emptyOwnershipSummary(false));
	});

	it("④看板渲染：无主行显示「快照(无主)」+ 页脚构成自证；计数与实际一致", () => {
		const { records, summary } = annotateSnapshotRunning(
			[snapRow("live-1"), snapRow("stale-1"), snapRow("stale-2")],
			new Set(["live-1", "stale-1", "stale-2"]),
			ctx({
				windowIdByLabel: new Map([["live-1", "@7"]]),
				aliveWindowIds: new Set(["@7"]),
				legacy: { windowNames: new Set(), freshLabels: new Set() },
			}),
		);
		const text = renderBoard(records, { now: "2026-11-09T00:00:00Z", nowMs: Date.parse("2026-11-09T00:00:00Z"), ownership: summary });
		assert.match(text, /活窗 1 ·/);
		assert.match(text, /live-1 \(p\) \| 回合内 \|/);
		assert.match(text, /无主快照 2（不计活窗）/);
		assert.ok(!text.includes("stale-1 ("), "行集收敛（2026-11-11）：无主快照僵尸行不进默认视图");
		const full = renderBoard(records, { now: "2026-11-09T00:00:00Z", nowMs: Date.parse("2026-11-09T00:00:00Z"), collapse: false, ownership: summary });
		assert.match(full, /stale-1 \(p\) \| 空闲（快照） \|/, "--all 全史仍可见；无主快照行相位列后缀（快照）标注，不与真窗混浨");
		assert.match(text, /存活核对：running 行 1 = 窗口持有 1 \+ 快照活跃 0 · 活窗合计 1 · 无主快照 2（不计活窗）/);
	});

	it("④c ⑤修复回归：所有渲染模式都输出存活核对行（含空表/折叠/debt/detail）", () => {
		const available = emptyOwnershipSummary(true);
		available.window = 1;
		available.fresh = 1;
		// 空表（无任何记录）：早退路径也必须带存活核对行，否则无主快照歧义不可见
		const empty = renderBoard([], { now: "2026-11-17T00:00:00Z", nowMs: Date.parse("2026-11-17T00:00:00Z"), ownership: available });
		assert.match(empty, /存活核对：running 行 0 = 窗口持有 1 \+ 快照活跃 1/, "空表早退路径含存活核对行（⑤ 缺行修复回归锚）");
		// 常规多模式：默认 / 折叠关闭(--all) / detail / debtOnly
		const { records, summary } = annotateSnapshotRunning(
			[snapRow("live-1"), snapRow("stale-1")],
			new Set(["live-1", "stale-1"]),
			ctx({
				windowIdByLabel: new Map([["live-1", "@7"]]),
				aliveWindowIds: new Set(["@7"]),
				legacy: { windowNames: new Set(), freshLabels: new Set() },
			}),
		);
		const base: { now: string; nowMs: number; ownership: typeof summary; collapse?: boolean; detail?: boolean; debtOnly?: boolean } = {
			now: "2026-11-09T00:00:00Z",
			nowMs: Date.parse("2026-11-09T00:00:00Z"),
			ownership: summary,
		};
		for (const opts of [
			base,
			{ ...base, collapse: false },
			{ ...base, detail: true },
			{ ...base, debtOnly: true },
			{ ...base, collapse: false, detail: true, debtOnly: true },
		]) {
			const text = renderBoard(records, opts as never);
			assert.match(text, /存活核对：running 行 /, `模式 ${JSON.stringify({ collapse: opts.collapse, detail: opts.detail, debtOnly: opts.debtOnly })} 缺存活核对行`);
		}
	});

	it("④b tmux 不可用：页脚标注「存活核对不可用」", () => {
		const text = renderBoard([snapRow("x")], {
			now: "2026-11-09T00:00:00Z",
			nowMs: Date.parse("2026-11-09T00:00:00Z"),
			ownership: emptyOwnershipSummary(false),
		});
		assert.match(text, /存活核对不可用/);
		assert.doesNotMatch(text, /无主/);
	});

	it("⑤幂等：orphan 行复判不变；窗口回归自动恢复 running", () => {
		const c = ctx({ legacy: { windowNames: new Set(), freshLabels: new Set() } });
		const first = annotateSnapshotRunning([snapRow("s")], new Set(["s"]), c);
		const again = annotateSnapshotRunning(first.records, new Set(["s"]), c);
		assert.equal(again.records[0].status, "orphan-snapshot");
		assert.equal(again.summary.orphaned, 0); // 非 running 行不再判定/计数
		assert.equal(again.records[0].orphanAt, first.records[0].orphanAt);

		// 窗口回归：orphan 行恢复 running（自愈），orphan 字段剥除
		const back = annotateSnapshotRunning(
			first.records,
			new Set(["s"]),
			ctx({ windowIdByLabel: new Map([["s", "@9"]]), aliveWindowIds: new Set(["@9"]) }),
		);
		assert.equal(back.records[0].status, "running");
		assert.equal(back.records[0].orphanAt, undefined);
		assert.equal(back.records[0].orphanReason, undefined);
	});

	it("非快照行不判定：台账 reported/exited/closed 行一律不动", () => {
		const rows: TabRecord[] = [
			{ label: "done", project: "p", status: "reported", lastAt: "" },
			{ label: "bye", project: "p", status: "exited", lastAt: "", exitedAt: "2026-11-08T00:00:00Z" },
			{ label: "closed", project: "p", status: "closed", lastAt: "", closedAt: "2026-11-08T00:00:00Z", closedBy: "origin" },
		];
		const { records, summary } = annotateSnapshotRunning(
			rows,
			new Set(["done", "bye", "closed"]),
			ctx({ legacy: { windowNames: new Set(), freshLabels: new Set() } }),
		);
		assert.deepEqual(records.map((r) => r.status), ["reported", "exited", "closed"]);
		assert.deepEqual(summary.orphanLabels, []);
	});
});
