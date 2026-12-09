/**
 * 归属模型专项单测（2026-11-24 归属判定彻底重构单）。
 * 覆盖验收判据：
 * ① 本项目窗 + 本会话窗 ↔ 行双向映射正确；
 * ② 他项目窗不入映射不计核对；
 * ③ spawn/关窗增减行同帧（渲染层读 registry+tmux 同源快照——模型一次装配）；
 * ④ 核对三态（全平静默 / 失平一行 / tmux 不可用一行）；
 * ⑤ 序号列映射正确（含本会话行）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildOwnershipModel, emptyOwnershipModel, isSessionAliveIn, selfOwnedWindowCount, verdictOf } from "../domain/window-ownership.ts";
import { renderBoard } from "../domain/board/board-render.ts";
import type { WindowInfo } from "../core/tab-env.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const win = (windowId: string, index: number, opts?: Partial<WindowInfo>): WindowInfo => ({
	windowId,
	paneId: `%${index}`,
	index,
	name: `win-${index}`,
	dead: false,
	active: false,
	currentCommand: "pi",
	currentPath: "/p",
	...opts,
});

const model = buildOwnershipModel;

describe("归属模型：装配（唯一装配器）", () => {
	it("①registry 行窗 + 本会话窗一次装配：双向映射/序号/本会话窗齐备", () => {
		const m = model({
			windows: [win("@1", 1), win("@2", 2)],
			registryRows: [
				{ label: "worker-a", sessionId: "sid-a", windowId: "@1" },
				{ label: "pm-b", sessionId: "sid-b", windowId: "@2" },
			],
			selfPane: "%2",
		});
		assert.equal(m.available, true);
		assert.equal(m.windowIdBySessionId.get("sid-a"), "@1");
		assert.equal(m.windowIdBySessionId.get("sid-b"), "@2");
		assert.deepEqual([...m.aliveWindowIds].sort(), ["@1", "@2"]);
		assert.deepEqual(m.selfWindow, { windowId: "@2", index: 2 });
	});

	it("①b dead 窗不入模型；无 selfPane 不设本会话窗", () => {
		const m = model({ windows: [win("@1", 1, { dead: true }), win("@2", 2)], registryRows: [{ label: "a", sessionId: "sid-a", windowId: "@2" }] });
		assert.deepEqual([...m.aliveWindowIds], ["@2"]);
		assert.equal(m.selfWindow, undefined);
	});

	it("②他项目窗（不在 registry、非本会话）不入映射：selfOwnedWindowCount 不计", () => {
		const m = model({
			windows: [win("@1", 1), win("@2", 2), win("@3", 3)],
			registryRows: [{ label: "mine", sessionId: "sid-mine", windowId: "@1" }],
			selfPane: "%3", // 本会话窗 = @3
		});
		assert.equal(selfOwnedWindowCount(m, ["sid-mine"]), 2, "本会话归属 = 行窗 @1 + 本会话窗 @3；@2 不计");
	});

	it("②b 本会话窗有 registry 行时归属窗数不双计（2026-11-26 取数面归一单④）", () => {
		// 病灶回归锚：本会话窗 @2 有 registry 行 pm-b → 行与自证同窗，归属窗数恒 1。
		const m = model({
			windows: [win("@1", 1), win("@2", 2)],
			registryRows: [
				{ label: "worker-a", sessionId: "sid-a", windowId: "@1" },
				{ label: "pm-b", sessionId: "sid-b", windowId: "@2" },
			],
			selfPane: "%2",
		});
		assert.equal(selfOwnedWindowCount(m, ["sid-a", "sid-b"]), 2, "行窗 @1 + 本会话窗 @2（pm-b 行与自证同窗只计一次）");
	});

	it("③同源快照：一次 list-windows 装配出生存集+序号+本会话窗（同帧性单测锚）", () => {
		// 同一 windows 数组喂装配器——三个出口（alive/index/self）必然同帧，不存在
		// 「序号取第二次 tmux 调用」式漂移（旧 refreshOwnershipContext 手拼已收编）。
		const windows = [win("@7", 7)];
		const m = model({ windows, registryRows: [{ label: "x", sessionId: "sid-x", windowId: "@7" }], selfPane: "%7" });
		assert.equal(m.aliveWindowIds.has("@7"), true);
		assert.equal(m.selfWindow?.windowId, "@7");
	});
});

describe("归属模型：判定出口", () => {
	it("verdictOf/isSessionAliveIn 与 ownershipVerdict 同口径（U1：存活归 pid 四步核验；无身份保守）", async () => {
		// The model export resolves the state root from env and reads the REAL
		// /proc table - so sid-alive is declared on this process's own pid
		// (verifiably alive), sid-dead on a pid that never lived.
		const { selfStartTicks, writeProcDeclare } = await import("../domain/proc-liveness.ts");
		const savedRoot = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-wo-"));
		const root = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		const { mkdirSync, writeFileSync } = await import("node:fs");
		mkdirSync(join(root, "ctl"), { recursive: true });
		const declare = (sid: string, pid: number) => {
			writeFileSync(join(root, "ctl", `${sid}.status.json`), JSON.stringify({ v: 1, sessionId: sid, pid, startedTicks: selfStartTicks() }));
			writeProcDeclare({ pid, startedAt: "t0", startedTicks: selfStartTicks()!, currentSession: sid }, root);
		};
		declare("sid-alive", process.pid);
		declare("sid-dead", 999999999);
		const m = model({ windows: [win("@1", 1)], registryRows: [{ label: "alive", sessionId: "sid-alive", windowId: "@1" }, { label: "dead", sessionId: "sid-dead", windowId: "@9" }] });
		// tmux 映射不进判定（U1）：verdict 由 pid 四步核验产出。
		assert.equal(verdictOf(m, "sid-alive"), "alive");
		assert.equal(verdictOf(m, "sid-dead"), "dead");
		assert.equal(verdictOf(m, "sid-mystery"), "dead"); // 无申报不可核验 = 死（fail-closed）
		assert.equal(verdictOf(m, undefined), "unknown"); // 无身份（考古行）：保守不回落
		assert.equal(isSessionAliveIn(m, "sid-alive"), true);
		assert.equal(isSessionAliveIn(m, "sid-dead"), false);
		// cleanup
		if (savedRoot === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT; else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = savedRoot;
	});

	it("rowSessionIdOf：sessionId 显式优先，sessionFile 派生兜底", async () => {
		const { rowSessionIdOf } = await import("../domain/window-ownership.ts");
		assert.equal(rowSessionIdOf({ sessionId: " explicit " }), "explicit");
		assert.equal(rowSessionIdOf({ sessionFile: "/x/abc123_def.jsonl" }), "abc123_def");
		assert.equal(rowSessionIdOf({}), undefined);
	});

	it("emptyOwnershipModel：available=false，映射空（消费方保守跳过）", () => {
		const m = emptyOwnershipModel();
		assert.equal(m.available, false);
		assert.equal(selfOwnedWindowCount(m, ["a"]), 0);
	});
});

describe("归属模型：核对三态（renderBoard 集成）", () => {
	const snapRow = (label: string): import("../domain/board/board-render.ts").TabRecord => ({ label, project: "p", status: "running", lastAt: "" });

	it("④a 全平（活窗区行数 = 本会话归属窗数）→ 静默", () => {
		const m = model({ windows: [win("@1", 1)], registryRows: [{ label: "a", sessionId: "sid-a", windowId: "@1" }] });
		const text = renderBoard([snapRow("a")], { nowMs: 0, ownershipModel: m });
		assert.ok(!text.includes("存活核对"), `全平静默，实际：${text}`);
	});

	it("④b 失平（行在窗关 / 窗在行缺）→ 一行如实呈现", () => {
		// 行在窗关：annotate 口径下窗口不持有 → 行折历史（活窗区 0），但本会话归属窗也 0 ——
		// 同帧口径下「行在窗关」的失平形态 = 本会话窗在场而活窗区空（真实真机形态）；
		// 「窗已关」侧由 reconcile GC 减行承接（本会话窗关 → 行少 → 失平呈现）。
		const m1 = model({ windows: [], registryRows: [], selfPane: "%7" });
		const t1 = renderBoard([{ label: "x", project: "p", status: "running", lastAt: "" } as never], { nowMs: 0, ownershipModel: m1, ownership: { available: true, window: 0, fresh: 0, unknown: 0, orphaned: 0, deadInferred: 0, orphanLabels: [], windowLabels: [], unknownLabels: [] } });
		assert.ok(!t1.includes("存活核对"), "行无窗无本会话窗 → 归属域全平，静默（不虚报）");
		// 窗在行缺：本会话窗在场但活窗区空（空表早退路径也须带核对行）
		const m2 = model({ windows: [win("@5", 5)], registryRows: [], selfPane: "%5" });
		const t2 = renderBoard([], { nowMs: 0, ownershipModel: m2, ownership: { available: true, window: 0, fresh: 0, unknown: 0, orphaned: 0, deadInferred: 0, orphanLabels: [], windowLabels: [], unknownLabels: [] } });
		assert.match(t2, /存活核对：活窗区 0 ≠ 本会话归属窗 1.*少 1 行（窗在而看板无行）/, t2);
	});

	it("④c tmux 不可用 → 「存活核对不可用」一行（带 ownership 时）；模型缺省 → 静默", () => {
		const t1 = renderBoard([snapRow("a")], { nowMs: 0, ownership: { available: false, window: 0, fresh: 0, unknown: 0, orphaned: 0, deadInferred: 0, orphanLabels: [], windowLabels: [], unknownLabels: [] } });
		assert.match(t1, /存活核对不可用/);
		const t2 = renderBoard([snapRow("a")], { nowMs: 0, ownershipModel: emptyOwnershipModel() });
		assert.ok(!t2.includes("存活核对"));
	});

	it("④d 他项目窗在场不造成假失平（机械一致拍板①的核心回归锚）", () => {
		// 本会话 1 窗 + 他项目 5 窗：旧口径数全服务器窗（0≠6 假失平），新口径只在归属域判。
		const m = model({
			windows: [win("@1", 1), win("@2", 2), win("@3", 3), win("@4", 4), win("@5", 5), win("@6", 6)],
			registryRows: [{ label: "mine", sessionId: "sid-mine", windowId: "@1" }],
		});
		const text = renderBoard([{ ...snapRow("mine"), sessionId: "sid-mine" } as never], { nowMs: 0, ownershipModel: m });
		assert.ok(!text.includes("存活核对"), `他项目 5 窗不得触发本会话失平，实际：${text}`);
	});
});

describe("归属模型：序号列（renderBoard indexCol 走模型出口）", () => {
	it("⑤ tabIdBySessionId 供序号（T 号口径，键 = sessionId）：行首序号 = T 号；无号行如实显 —", () => {
		const m = model({ windows: [win("@1", 3), win("@2", 4)], registryRows: [{ label: "w1", sessionId: "sid-w1", windowId: "@1" }], selfPane: "%2" });
		const text = renderBoard(
			[{ label: "w1", sessionId: "sid-w1", project: "p", status: "running", lastAt: "" } as never],
			{ nowMs: 0, tabIdBySessionId: new Map([["sid-w1", "T5"]]) },
		);
		const row = text.split("\n").find((l) => l.includes("w1"));
		// T 号口径（窗 id 退役单 2026-12-01：所见即所寻址；窗 id 不再呈现）
		assert.ok(row?.trimStart().startsWith("T5"), `T5：${row}`);
	});
});
