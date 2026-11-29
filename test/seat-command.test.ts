/**
 * 席位模型坍缩重构·阶段一（语义坍缩，2026-11-25）测试重写（非迁移）：
 *
 * 单字段 seat {pm, worker}，缺省 worker——三层来源（explicit/pinned/heuristic）
 * 与启发式推断已退役；显式 /seat 为唯一升席通道。验收钉点：
 *  - 单字段缺省 worker（resolveSeat 统一尺）；
 *  - 一项目第二 PM 硬拒绝（setTabSeat，无 force）；
 *  - --force 接管后旧席降 worker 且事件留痕（seat-set by "*--force takeover"）；
 *  - clear 别名行为与 worker 一致；
 *  - 看板身份/过滤域与 registry 行现势一致（isPmSeatRow 按 windowId 查现势）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-seatcmd-state-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;

import {openRegistry, type TabRecord} from "../domain/registry.ts";
import {resolveSeat, seatSetPatch} from "../domain/seat.ts";
import { resolveRouteTarget, routeSeatEligible, routeSeatRejectError } from "../tools/route.ts";
import { setTabSeat, isSeatAction, normalizeSeatWindowId, SEAT_ACTIONS, type SeatOpDeps } from "../domain/seat.ts";
import { isPmSeatRow } from "../domain/scope.ts";

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-abc123",
	project: "/proj/a",
	createdAt: "t",
	...over,
});

describe("阶段一①：seat 单字段，缺省 worker（resolveSeat 统一尺）", () => {
	test("pm 即管家；worker/缺省一律 worker（无启发式、无来源分层）", () => {
		assert.equal(resolveSeat({ seat: "pm" }), "pm");
		assert.equal(resolveSeat({ seat: "worker" }), "worker");
		assert.equal(resolveSeat({}), "worker", "老记录无 seat 字段 → 缺省 worker");
	});
	test("seatSetPatch：写单字段 seat（last-write-wins）", () => {
		assert.deepEqual(seatSetPatch("pm"), { seat: "pm" });
		assert.deepEqual(seatSetPatch("worker"), { seat: "worker" });
	});
});

describe("阶段一②：一项目一管家（setTabSeat 硬拒 + --force 接管）", () => {
	/** 内存版 deps（不碰 tmux）。 */
	function makeDeps(opts: {
		tabs?: TabRecord[];
		selfId?: string;
		excluded?: string[];
		patchFail?: boolean;
	} = {}): SeatOpDeps & { patched: Partial<TabRecord>[] } {
		const tabs = (opts.tabs ?? [rec()]).map((t) => ({ ...t }));
		const patched: Partial<TabRecord>[] = [];
		return {
			patched,
			listTabs: () => tabs,
			patch: (id, patch) => {
				patched.push(patch);
				if (opts.patchFail) return undefined;
				const i = tabs.findIndex((t) => t.windowId === id);
				if (i < 0) return undefined;
				tabs[i] = { ...tabs[i]!, ...patch } as TabRecord;
				return tabs[i];
			},
			currentWindowId: async () => opts.selfId,
			excluded: (id) => (opts.excluded ?? []).includes(id),
		};
	}
	test("第二 PM 硬拒绝（无 force）：提示 --force，不改任何席", async () => {
		const deps = makeDeps({
			tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/p/", seat: "pm" })],
		});
		const out = await setTabSeat(deps, "@1", "pm", "agent:tab_seat");
		assert.equal(out.ok, false, "硬拒绝（不再 last-write-wins 提示放行）");
		assert.equal(out.level, "error");
		assert.match(out.message, /--force/);
		assert.deepEqual(deps.patched, [], "拒绝时不落任何 patch");
	});
	test("--force 接管：旧 PM 席降 worker + 回执点名", async () => {
		const deps = makeDeps({
			tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/p/", seat: "pm" })],
		});
		const out = await setTabSeat(deps, "@1", "pm", "agent:tab_seat", { force: true });
		assert.ok(out.ok);
		assert.equal(out.level, "warning");
		assert.match(out.message, /force takeover: old PM seat "b" \(@2\) demoted to worker/);
		assert.ok(deps.patched.some((p) => p.seat === "worker"), "旧席降 worker patch 在案");
	});
	test("--force 接管留痕：system(seat-set) 事件含 --force takeover 署名", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-seatcmd-force-"));
		const prev = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
		try {
			const deps = makeDeps({
				tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/p/", seat: "pm" })],
			});
			const out = await setTabSeat(deps, "@1", "pm", "user:/seat", { force: true });
			assert.ok(out.ok);
			let forceEvt = false;
			for (const d of readdirSync(join(dir, "events"))) {
				for (const l of readFileSync(join(dir, "events", d, "events.jsonl"), "utf8").split("\n")) {
					if (l.includes('"subtype":"seat-set"') && l.includes("--force takeover") && l.includes('"seat":"worker"')) forceEvt = true;
				}
			}
			assert.ok(forceEvt, "旧席降 worker 的 seat-set 事件在案（by 含 --force takeover）");
		} finally {
			if (prev === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("他项目 PM 不构成同项目冲突；released 席不算活席", async () => {
		const deps = makeDeps({
			tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/q", seat: "pm" }), rec({ windowId: "@3", label: "c", project: "/p", seat: "pm", releasedAt: "t" })],
		});
		const out = await setTabSeat(deps, "@1", "pm", "agent:tab_seat");
		assert.ok(out.ok);
		assert.equal(out.level, "info");
	});
	test("护栏：非纳管窗 / 排除窗 / 本席自降 / patch 失败照旧", async () => {
		assert.equal((await setTabSeat(makeDeps({ tabs: [] }), "@9", "pm", "x")).ok, false);
		assert.match((await setTabSeat(makeDeps({ excluded: ["@1"] }), "@1", "pm", "x")).message, /excluded from management/);
		assert.match((await setTabSeat(makeDeps({ selfId: "@1", tabs: [rec({ seat: "pm" })] }), "1", "worker", "x")).message, /own seat/);
		assert.match((await setTabSeat(makeDeps({ patchFail: true }), "@1", "worker", "x")).message, /vanished between listing and patching/);
	});
	test("本席升格放行：worker→pm（2026-11-20 拍板解禁升格方向）", async () => {
		const out = await setTabSeat(makeDeps({ selfId: "@1", tabs: [rec({ seat: "worker" })] }), "1", "pm", "agent:tab_seat");
		assert.equal(out.ok, true);
	});
});

describe("阶段一③：clear 退役为 worker 别名", () => {
	test("SEAT_ACTIONS / isSeatAction：clear 接受但归一 worker", () => {
		assert.deepEqual([...SEAT_ACTIONS], ["pm", "worker"]);
		assert.ok(isSeatAction("pm") && isSeatAction("worker") && isSeatAction("clear"), "clear 仍被接受（别名）");
		assert.equal(isSeatAction("PM"), false);
		assert.equal(isSeatAction("owner"), false);
	});
	test("setTabSeat clear = worker：写 {seat:worker}，文案按 worker 呈现", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-seatcmd-clear-"));
		try {
			const reg = openRegistry(join(dir, "tabs.json"));
			reg.upsert(rec({ windowId: "@7", label: "w7", seat: "pm" }));
			const deps: SeatOpDeps = {
				listTabs: () => reg.load().filter((t) => t.windowId === "@7"),
				patch: (id, patch) => reg.patch(id, patch),
				currentWindowId: async () => undefined,
				excluded: () => false,
			};
			const out = await setTabSeat(deps, "@7", "clear", "user:/seat");
			assert.ok(out.ok);
			const after = reg.load().find((t) => t.windowId === "@7") as TabRecord;
			assert.equal(after.seat, "worker", "clear 别名 = worker（单字段覆盖写）");
			assert.equal(resolveSeat(after), "worker");
			assert.match(out.message, /set to worker/, "文案按 worker 呈现（无 cleared 措辞）");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("阶段一④：route 落点判定走单字段（配套）", () => {
	test("worker 钉座 /seat pm 修复后可路由；反向降 worker 后 route 拒", () => {
		const live = new Set(["@1"]);
		const before = resolveRouteTarget([rec({ seat: "worker" })], "/proj/a", live);
		assert.equal(before.ok, false);
		const fixed = rec({ ...seatSetPatch("pm") });
		assert.ok(resolveRouteTarget([fixed], "/proj/a", live).ok);
		assert.ok(routeSeatEligible(fixed), "统一尺判 pm");
		const demoted = rec({ ...seatSetPatch("worker") });
		assert.equal(resolveRouteTarget([demoted], "/proj/a", live).ok, false);
		assert.match(routeSeatRejectError(demoted), /worker seat/);
	});
	test("registry 写点 roundtrip：patch seat → 读回", () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-seatcmd-reg-"));
		try {
			const reg = openRegistry(join(dir, "tabs.json"));
			reg.upsert(rec({ windowId: "@7", label: "w7", seat: "worker" }));
			const patched = reg.patch("@7", seatSetPatch("pm"));
			assert.equal(patched?.seat, "pm");
			assert.equal(resolveSeat(patched!), "pm");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("阶段一⑤：看板身份/过滤域与 registry 行现势一致（isPmSeatRow 按 windowId 查现势）", () => {
	test("行 windowId 命中 registry seat=pm → 放行；改席后判定随现势翻转（不再读行内残留字段）", () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-seatcmd-scope-"));
		const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
		const regFile = join(dir, "tabs.json");
		process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
		try {
			const reg = openRegistry(regFile);
			reg.upsert(rec({ windowId: "@5", label: "p5", project: "/other", seat: "pm" }));
			// board-ledger-unify 单二 + foreign-pm-row-identity 单：project 键对账
			// + 行身份对账（行 label = registry PM 记录 label）
			assert.equal(isPmSeatRow({ project: "/other", label: "p5" }), true, "project 对上账 + 行 label = PM 记录 label → 放行");
			assert.equal(isPmSeatRow({ project: "/other", label: "p5-worker" }), false, "同项目工人行（label ≠ PM 记录 label）不放行");
			assert.equal(isPmSeatRow({ project: "/other" }), false, "行 label 缺失 → fail-closed");
			// 现势改 worker → 同一行不再放行
			reg.patch("@5", seatSetPatch("worker"));
			assert.equal(isPmSeatRow({ project: "/other" }), false, "增删随渲染 tick 对齐（现势判定）");
			// 无 project / 对不上账 → 保守不放行（fail-closed，无兕底）
			assert.equal(isPmSeatRow({}), false);
			assert.equal(isPmSeatRow({ project: "/nowhere" }), false);
		} finally {
			if (prev === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
			else process.env.PI_TAB_ORCHESTRA_REGISTRY = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("/seat 命令周边（口径更新）", () => {
	test("normalizeSeatWindowId：@ 前缀可省略（/seat 传统）", () => {
		assert.equal(normalizeSeatWindowId("@3"), "@3");
		assert.equal(normalizeSeatWindowId("3"), "@3");
	});
	test("system(seat-set) 事件留痕", async () => {
		const KEY = "PI_TAB_ORCHESTRA_STATE_ROOT";
		const prev = process.env[KEY];
		const dir = mkdtempSync(join(tmpdir(), "pps-seatcmd-evt-"));
		process.env[KEY] = dir;
		try {
			const { emitEvent } = await import("../core/events.ts");
			emitEvent({ type: "system", subtype: "seat-set", tab: "w7", windowId: "@7", action: "pm", by: "user:/seat" });
			let found = false;
			for (const d of readdirSync(join(dir, "events"))) {
				for (const l of readFileSync(join(dir, "events", d, "events.jsonl"), "utf8").split("\n")) {
					if (l.includes('"subtype":"seat-set"')) found = true;
				}
			}
			assert.ok(found, "system(seat-set) 事件在案");
		} finally {
			if (prev === undefined) delete process.env[KEY]; else process.env[KEY] = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("④ /seat pm 幂等（ownership-facts-reprojection 单，2026-11-29 拍板）", () => {
	/** 内存版 deps（同上方 makeDeps 形状，独立副本避免跨 describe 引用）。 */
	function makeDeps2(opts: { tabs?: TabRecord[]; selfId?: string } = {}): SeatOpDeps & { patched: Partial<TabRecord>[] } {
		const tabs = (opts.tabs ?? [rec()]).map((t) => ({ ...t }));
		const patched: Partial<TabRecord>[] = [];
		return {
			patched,
			listTabs: () => tabs,
			patch: (id, patch) => {
				patched.push(patch);
				const i = tabs.findIndex((t) => t.windowId === id);
				if (i < 0) return undefined;
				tabs[i] = { ...tabs[i]!, ...patch } as TabRecord;
				return tabs[i];
			},
			currentWindowId: async () => opts.selfId,
			excluded: () => false,
		};
	}
	test("④E 已是 PM 席执行 /seat pm → 幂等成功（不落 demote/自改禁令报错）", async () => {
		const deps = makeDeps2({ tabs: [rec({ windowId: "@1", label: "self", project: "/p", seat: "pm" })], selfId: "@1" });
		const out = await setTabSeat(deps, "@1", "pm", "agent:tab_seat");
		assert.equal(out.ok, true, "幂等成功（修复前：takeover→demote 自己命中禁令报错）");
		assert.equal(out.level, "info");
		assert.match(out.message, /已是 PM 席/);
		assert.equal(deps.patched.length, 0, "零写入（幂等 no-op）");
	});
	test("④E' worker 升 pm（本席）仍走正常写点（升格方向不受幂等影响）", async () => {
		const deps = makeDeps2({ tabs: [rec({ windowId: "@1", label: "self", project: "/p", seat: "worker" })], selfId: "@1" });
		const out = await setTabSeat(deps, "@1", "pm", "agent:tab_seat");
		assert.equal(out.ok, true, "升格放行");
		assert.doesNotMatch(out.message, /已是 PM 席/);
		assert.equal(deps.patched.length, 1, "实际写入发生");
	});
});
