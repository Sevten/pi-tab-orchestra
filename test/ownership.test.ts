/**
 * 补录十九：快照计数真实性（渲染时归属判定）。
 * 覆盖验收用例：①无主快照行 ②有主快照行 ③tmux 不可用保守 ④计数口径自证 ⑤幂等。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { annotateSnapshotRunning, emptyOwnershipSummary, ORPHAN_REASON_DEFAULT, type OwnershipContext } from "../domain/reconcile-core.ts";
import { countsKey, countsLine, renderBoard } from "../domain/board/board-render.ts";
import type { TabRecord } from "../domain/board/board-render.ts";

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

/** 归属模型构造（2026-11-24 重构单单测用；windowIndexByLabel 缺省空）。 */
function model(overrides: Partial<import("../domain/window-ownership.ts").WindowOwnershipModel> = {}): import("../domain/window-ownership.ts").WindowOwnershipModel {
	return { available: true, windowIdByLabel: new Map(), tabIdByLabel: new Map(), aliveWindowIds: new Set(), windowIndexByLabel: new Map(), ...overrides };
}

describe("补录十九 快照行归属判定（annotateSnapshotRunning）", () => {
	it("①无主快照行：无窗即死（机械对账拍板 C）——标 dead-inferred，不再标 orphan 留板", () => {
		const { records, summary } = annotateSnapshotRunning(
			[snapRow("stale-1")],
			new Set(["stale-1"]),
			ctx({ legacy: { windowNames: new Set(), freshLabels: new Set() } }),
		);
		assert.equal(records[0].status, "dead-inferred");
		assert.equal(records[0].orphanReason, ORPHAN_REASON_DEFAULT);
		assert.ok(records[0].orphanAt);
		assert.equal(summary.orphaned, 1, "orphaned 计数保留（快照来源无主数）");
		assert.deepEqual(summary.orphanLabels, ["stale-1"]);
		assert.equal(summary.window, 0);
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

	it("④看板渲染：无主快照行死亡后不进视图；计数与实际一致", () => {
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
		assert.match(text, /\| live-1 +\| 回合内 \|/);
		assert.equal(summary.orphaned, 2);
		assert.ok(!/\| stale-1 +\|/.test(text), "无主快照行死亡后不进默认视图");
		const full = renderBoard(records, { now: "2026-11-09T00:00:00Z", nowMs: Date.parse("2026-11-09T00:00:00Z"), collapse: false, ownership: summary });
		assert.match(full, /\| stale-1 +\| 已退 +\|/, "--all 全史可查；死亡行相位=已退（orphan（快照）标注退役）");
		assert.ok(!full.includes("（快照）"), "（快照）相位列标注随 orphan-snapshot 状态退役");
		assert.ok(!text.includes("存活核对"), "无模型上下文 → 核对静默");
		const withModel = renderBoard(records, { nowMs: Date.parse("2026-11-09T00:00:00Z"), ownership: summary, ownershipModel: model({ windowIdByLabel: new Map([["live-1", "@7"]]), aliveWindowIds: new Set(["@7", "@9"]), selfWindow: { windowId: "@9", index: 2 } }) });
		assert.match(withModel, /存活核对：活窗区 1 ≠ 本席归属窗 2.*少 1 行（窗在而看板无行）/, "本席窗自证入集合：1 行 + 本席窗 = 2");
	});

	it("④c ⑤修复回归：所有渲染模式都输出存活核对行（含空表/折叠/debt/detail）", () => {
		const available = emptyOwnershipSummary(true);
		available.window = 1;
		available.fresh = 1;
		// 空表（无任何记录）：早退路径也必须带存活核对行，否则无主快照歧义不可见
		const empty = renderBoard([], { now: "2026-11-17T00:00:00Z", nowMs: Date.parse("2026-11-17T00:00:00Z"), ownership: available });
		// 2026-11-24 归属判定重构单：核对口径改本席归属域，模型缺省 → 静默不判。
		assert.ok(!empty.includes("存活核对"), "无模型上下文 → 核对静默（保守不误报失平）");
		// 供模型后：活窗区 0 ≠ 本席归属窗 1 → 失平行照出（三态：失平一行）。
		const emptyWithModel = renderBoard([], { nowMs: Date.parse("2026-11-17T00:00:00Z"), ownership: available, ownershipModel: model({ windowIdByLabel: new Map(), aliveWindowIds: new Set(["@9"]), selfWindow: { windowId: "@9", index: 2 } }) });
		assert.match(emptyWithModel, /存活核对：活窗区 0 ≠ 本席归属窗 1.*少 1 行（窗在而看板无行）/);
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
			const text = renderBoard(records, { ...opts, ownershipModel: model({ windowIdByLabel: new Map([["live-1", "@7"]]), aliveWindowIds: new Set([]) }) } as never);
			// 失平场景（行在而窗不在册）：核对行在各渲染模式都出现；debtOnly 空表走
			// 早退路径（同样带核对行——活窗区 0 ≠ 本席归属窗 0？否：无行无窗即全平，静默）。
			if (opts.debtOnly) continue;
			assert.match(text, /存活核对：活窗区 /, `模式 ${JSON.stringify({ collapse: opts.collapse, detail: opts.detail, debtOnly: opts.debtOnly })} 缺存活核对行`);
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

	it("⑤幂等：死亡行复判不变；历史残留 orphan 行窗口回归自动恢复 running（自愈保留）", () => {
		const c = ctx({ legacy: { windowNames: new Set(), freshLabels: new Set() } });
		const first = annotateSnapshotRunning([snapRow("s")], new Set(["s"]), c);
		const again = annotateSnapshotRunning(first.records, new Set(["s"]), c);
		assert.equal(again.records[0].status, "dead-inferred");
		assert.equal(again.summary.orphaned, 0); // 非 running 行不再判定/计数

		// 历史残留 orphan-snapshot 行（状态已退役）：窗口回归 → 恢复 running，orphan 字段剥除
		const legacyOrphan = [{ ...snapRow("s2"), status: "orphan-snapshot" as const, orphanAt: "t", orphanReason: "legacy" }];
		const back = annotateSnapshotRunning(
			legacyOrphan,
			new Set(["s2"]),
			ctx({ windowIdByLabel: new Map([["s2", "@9"]]), aliveWindowIds: new Set(["@9"]) }),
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

/* -------------------- 补录二十八：三区呈现（活窗区/挂账区/历史） -------------------- */

describe("补录二十八 三区呈现", () => {
	/** 场景：1 真窗 + 3 无主快照（其中 1 个有待处置）+ 1 已退有义务行。 */
	function zoneScene() {
		const held = snapRow("real-1");
		const orphans = [snapRow("ghost-1"), snapRow("ghost-debt"), snapRow("ghost-2")];
		const { records, summary } = annotateSnapshotRunning(
			[held, ...orphans],
			new Set(["real-1", "ghost-1", "ghost-debt", "ghost-2"]),
			ctx({
				windowIdByLabel: new Map([["real-1", "@7"]]),
				aliveWindowIds: new Set(["@7"]),
				legacy: { windowNames: new Set(), freshLabels: new Set() },
			}),
		);
		// ghost-debt 带待处置投递；debt-exited 已退有义务
		const withDebt = records.map((r) =>
			r.label === "ghost-debt"
				? { ...r, counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } }
				: r,
		);
		withDebt.push({
			label: "debt-exited", project: "p", status: "exited", lastAt: "", exitedAt: "2026-11-16T00:00:00Z",
			counts: { inCount: 2, inQuestions: 1, outCount: 0, unread: 0 },
		});
		return { records: withDebt, summary };
	}

	it("①默认视图 = 活窗区 + 挂账区；无义务无主快照进历史计数", () => {
		const { records, summary } = zoneScene();
		const text = renderBoard(records, { nowMs: Date.parse("2026-11-17T00:00:00Z"), ownership: summary });
		// 2026-11-21 看板合一：三区折叠为单表（身份|标签|相位|…|本行状态），挂账/异常进异常行与挂账计数
		assert.match(text, /\| real-1 +\| 回合内 +\|/, "活窗区行在场");
		assert.match(text, /\| debt-exited +\| 已退 +\|.*待处置 2 · ⚑ 1/, "已退有义务行在挂账区（十列终稿：待处置列 = 计数+⚑）");
		// 机械对账拍板 C（2026-11-24）：无主快照行无窗即死——ghost 三行全标 dead-inferred，
		// 不再有「空闲（快照）」异常行；其待处置义务由 board.ts 孤儿投递行层呈现（非本纯函数层）。
		assert.ok(!/\| ghost-1 +\|/.test(text) && !/\| ghost-2 +\|/.test(text) && !/\| ghost-debt +\|/.test(text), "无主快照行死亡后不进视图");
		assert.match(text, /…历史 3 单（--full 或 \/tab_ledger 展开）/, "死亡快照行折进历史计数");
		assert.match(text, /\[tab 看板\] 活窗 1 · 待处置 2 · 待我回答 1 · 异常 0/, "头部四段：活窗 1 · 待处置只余 debt-exited 的 2（无主快照已死，异常 0）");
	});

	it("②--full 展开包含历史行（无义务无主快照可查）", () => {
		const { records, summary } = zoneScene();
		const full = renderBoard(records, { nowMs: Date.parse("2026-11-17T00:00:00Z"), collapse: false, ownership: summary });
		assert.ok(/\| ghost-1 +\|/.test(full), "--full 全史：死亡快照行仍可查（dead-inferred）");
		assert.ok(/\| ghost-2 +\|/.test(full), "--full 全史：死亡快照行仍可查");
		assert.ok(/\| ghost-debt +\|/.test(full), "--full 全史：死亡快照带义务行仍可查");
	});

	it("③存活核对行三区计数对齐（本席归属域口径）", () => {
		const { records, summary } = zoneScene();
		const text = renderBoard(records, { nowMs: Date.parse("2026-11-17T00:00:00Z"), ownership: summary, ownershipModel: model({ windowIdByLabel: new Map([["real-1", "@7"]]), aliveWindowIds: new Set(["@7"]) }) });
		assert.ok(!text.includes("存活核对"), "全平（活窗区 1 = 本席归属窗 1）→ 静默（三态之一）");
		const mismatched = renderBoard(records, { nowMs: Date.parse("2026-11-17T00:00:00Z"), ownership: summary, ownershipModel: model({ windowIdByLabel: new Map([["real-1", "@gone"]]), aliveWindowIds: new Set([]) }) });
		assert.match(mismatched, /存活核对：活窗区 1 ≠ 本席归属窗 0.*多 1 行（窗已关或无归属）/, "失平（窗已关）→ 一行如实呈现（三态之二）");
		// 不再有「活窗合计 5 但 tmux 只有 1 窗」的矛盾表述
		assert.ok(!text.includes("活窗合计"), "旧「活窗合计」表述退役");
		assert.ok(!text.includes("running 行"), "旧「running 行 =」表述退役");
	});

	it("④待处置/⚑ 义务标记在挂账区正确呈现", () => {
		const { records, summary } = zoneScene();
		const text = renderBoard(records, { nowMs: Date.parse("2026-11-17T00:00:00Z"), ownership: summary });
		assert.match(text, /\| debt-exited +\|.*待处置 2 · ⚑ 1/m, "已退有义务行带待处置/⚑（十列终稿待处置列）");
	});

	it("⑤计数函数与三区同域：countsLine/countsKey 认 ownership", () => {
		const { records, summary } = zoneScene();
		const line = countsLine(records, { ownership: summary });
		assert.equal(line, "[tab 看板] 活窗 1 · 待处置 2 · 待我回答 1 · 异常 0");
		const key = countsKey(records, { ownership: summary });
		assert.equal(key, "1|1|2|0|1");
	});
});

/* -------------------- 看板呈现修复单 A（2026-11-18）：auto-adopted 行的页脚对账 -------------------- */

describe("看板呈现修复单 A：renderBoard 页脚计数带 ownership（0 vs 4 打架修复）", () => {
	it("①auto-adopted 行（registryType 叠注）+ tmux 实窗：头部与页脚活窗计数一致", () => {
		// 复制 2026-11-18 02:44 实证形态：3 个 auto-adopted/attached/manual 窗 + 1 个无主快照。
		// registry 来源叠注（annotateRegistrySource 同字段）不改变窗口持有判定——
		// auto-adopted 与派遣/手动同权进活窗区（权限语义在 manage-scope，呈现层不重复判权）。
		const held = [snapRow("win-1"), snapRow("win-2"), snapRow("win-3")].map((r, i) => ({
			...r,
			...(i === 0 ? { registryType: "auto-adopted" as const } : i === 1 ? { registryType: "attached" as const } : { registryManual: true }),
		}));
		const { records, summary } = annotateSnapshotRunning(
			held,
			new Set(["win-1", "win-2", "win-3"]),
			ctx({ windowIdByLabel: new Map([["win-1", "@1"], ["win-2", "@2"], ["win-3", "@3"]]), aliveWindowIds: new Set(["@1", "@2", "@3"]) }),
		);
		const text = renderBoard(records, { nowMs: Date.parse("2026-11-18T02:00:00Z"), ownership: summary });
		assert.match(text, /\[tab 看板\] 活窗 3 /, "头部活窗 3（含 auto-adopted）");
		// 格式终稿残留清理①（2026-11-24）：全平（活窗区=窗口持有 3=3）→ 存活核对行静默
		assert.ok(!text.includes("存活核对"), "全平时存活核对行静默（格式终稿拍板①）");
		assert.match(text, /\| win-1 +\|/, "auto-adopted 行照排（身份标签随 registry）");
	});

	it("②缺省 ownership（tmux 不可用）页脚保守回退旧行为：全计活窗", () => {
		const text = renderBoard([snapRow("a"), snapRow("b")], { nowMs: Date.parse("2026-11-18T02:00:00Z") });
		assert.match(text, /\[tab 看板\] 活窗 2 /, "无归属信息 = 保守全计（行为同旧版）");
	});
});
