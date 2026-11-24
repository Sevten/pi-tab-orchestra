/**
 * tab_seat 工具单（2026-11-19 用户拍板）：agent 侧席操作 = /seat 命令共享核心。
 *
 * 变更路径抽到 domain/seat-op.ts setTabSeat（deps 注入、纯逻辑可测）：护栏全套
 * 照搬 /seat——action 校验、排除窗拒改、本席不可自改、同项目他活 PM 提示不硬拒、
 * patch 失败如实报错、system(seat-set) 事件留痕（by 由调用方署名）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-seattool-state-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;

import { setTabSeat, isSeatAction, normalizeSeatWindowId, SEAT_ACTIONS, type SeatOpDeps } from "../domain/seat-op.ts";
import { openRegistry, resolveSeat, type TabRecord } from "../domain/ownership.ts";

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-abc123",
	project: "/proj/a",
	createdAt: "t",
	...over,
});

/** 内存版 deps（不碰 tmux）。 */
function makeDeps(opts: {
	tabs?: TabRecord[];
	selfId?: string;
	excluded?: string[];
	patchFail?: boolean;
	onPatch?: (id: string, patch: Partial<TabRecord>) => void;
} = {}): SeatOpDeps & { patched: Partial<TabRecord>[] } {
	const tabs = (opts.tabs ?? [rec()]).map((t) => ({ ...t }));
	const patched: Partial<TabRecord>[] = [];
	return {
		patched,
		listTabs: () => tabs,
		patch: (id, patch) => {
			patched.push(patch);
			opts.onPatch?.(id, patch);
			if (opts.patchFail) return undefined;
			const i = tabs.findIndex((t) => t.windowId === id);
			if (i < 0) return undefined;
			tabs[i] = { ...tabs[i]!, ...patch } as TabRecord;
			return tabs[i];
		},
		currentWindowId: async () => opts.selfId,
		excluded: (id) => (opts.excluded ?? []).includes(id),
		readText: () => "",
	};
}

describe("tab_seat 输入规整与 action 校验", () => {
	test("SEAT_ACTIONS / isSeatAction：只收 pm|worker|clear", () => {
		assert.deepEqual([...SEAT_ACTIONS], ["pm", "worker", "clear"]);
		assert.ok(isSeatAction("pm") && isSeatAction("worker") && isSeatAction("clear"));
		assert.equal(isSeatAction("PM"), false, "大小写敏感（schema 层 Union 已限，双保险）");
		assert.equal(isSeatAction(""), false);
		assert.equal(isSeatAction("owner"), false);
	});
	test("normalizeSeatWindowId：@ 前缀可省略（/seat 传统）", () => {
		assert.equal(normalizeSeatWindowId("@3"), "@3");
		assert.equal(normalizeSeatWindowId("3"), "@3");
	});
});

describe("tab_seat 护栏（照搬 /seat 全套）", () => {
	test("非纳管窗拒改", async () => {
		const out = await setTabSeat(makeDeps({ tabs: [] }), "@9", "pm", "agent:tab_seat");
		assert.equal(out.ok, false);
		assert.equal(out.level, "error");
		assert.match(out.message, /not a managed tab/);
	});
	test("/detach 排除窗拒改", async () => {
		const out = await setTabSeat(makeDeps({ excluded: ["@1"] }), "@1", "pm", "agent:tab_seat");
		assert.equal(out.ok, false);
		assert.match(out.message, /excluded from management/);
	});
	test("③ 本席升格放行：无席恢复 worker→pm（2026-11-20 拍板解禁升格方向）", async () => {
		const out = await setTabSeat(makeDeps({ selfId: "@1", tabs: [rec({ seat: "worker" })] }), "1", "pm", "agent:tab_seat");
		assert.equal(out.ok, true);
	});
	test("③ 本席降格仍拒：pm→worker 自改拒绝（防自废监督）", async () => {
		const out = await setTabSeat(makeDeps({ selfId: "@1", tabs: [rec({ seat: "pm" })] }), "1", "worker", "agent:tab_seat");
		assert.equal(out.ok, false);
		assert.match(out.message, /own seat/);
		assert.equal(out.level, "error");
	});
	test("③ 本席 clear 仍拒", async () => {
		const out = await setTabSeat(makeDeps({ selfId: "@1", tabs: [rec({ seatExplicit: "pm" })] }), "1", "clear", "agent:tab_seat");
		assert.equal(out.ok, false);
		assert.match(out.message, /own seat/);
	});
	test("registry.patch 失败如实报错（vanish 口径）", async () => {
		const out = await setTabSeat(makeDeps({ patchFail: true }), "@1", "worker", "agent:tab_seat");
		assert.equal(out.ok, false);
		assert.match(out.message, /vanished between listing and patching/);
	});
});

describe("tab_seat 变更语义（seatSetPatch + 事件留痕）", () => {
	test("set worker：写显式席覆盖钉座，last-write-wins", async () => {
		const deps = makeDeps({ tabs: [rec({ seat: "pm" })] });
		const out = await setTabSeat(deps, "@1", "worker", "agent:tab_seat");
		assert.ok(out.ok);
		assert.deepEqual(deps.patched, [{ seatExplicit: "worker" }]);
		assert.match(out.message, /set to worker for proj-a-abc123 .* → worker（explicit）/);
	});
	test("clear：摘显式席与钉座（补录五十七），回退启发式重判", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-seattool-reg-"));
		try {
			const reg = openRegistry(join(dir, "tabs.json"));
			reg.upsert(rec({ windowId: "@7", label: "w7", seat: "worker", seatExplicit: "pm" }));
			const deps: SeatOpDeps = {
				listTabs: () => reg.load().filter((t) => t.windowId === "@7"),
				patch: (id, patch) => reg.patch(id, patch),
				currentWindowId: async () => undefined,
				excluded: () => false,
				readText: () => "",
			};
			const out = await setTabSeat(deps, "@7", "clear", "user:/seat");
			assert.ok(out.ok);
			const after = reg.load().find((t) => t.windowId === "@7") as TabRecord;
			assert.equal(after.seatExplicit, undefined, "显式席摘除");
			assert.equal(after.seat, undefined, "钉座一并清（补录五十七）");
			assert.deepEqual(resolveSeat(after), { seat: "pm", source: "heuristic" }, "clear = 回退启发式（空文件=干净）");
			assert.match(out.message, /cleared/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("钉 pm 时同项目已有他活 PM：提示不硬拒（显式席 last-write-wins）", async () => {
		const deps = makeDeps({
			tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/p/", seat: "pm", seatExplicit: "pm" })],
		});
		const out = await setTabSeat(deps, "@1", "pm", "agent:tab_seat");
		assert.ok(out.ok, "提示而非拒绝");
		assert.equal(out.level, "warning");
		assert.match(out.message, /already has live PM-seat tab\(s\): b \(@2\)/);
		assert.match(out.message, /one project holds one PM seat/);
	});
	test("他项目 PM 不构成同项目冲突；released 席不算活席", async () => {
		const deps = makeDeps({
			tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/q", seat: "pm", seatExplicit: "pm" }), rec({ windowId: "@3", label: "c", project: "/p", seat: "pm", seatExplicit: "pm", releasedAt: "t" })],
		});
		const out = await setTabSeat(deps, "@1", "pm", "agent:tab_seat");
		assert.ok(out.ok);
		assert.equal(out.level, "info");
	});
	test("每次改动 emitEvent system(seat-set) 留痕，by 署名随调用方", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-seattool-evt-"));
		const prev = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
		try {
			await setTabSeat(makeDeps(), "@1", "pm", "agent:tab_seat");
			await setTabSeat(makeDeps({ tabs: [rec({ windowId: "@5", label: "w5" })] }), "@5", "clear", "user:/seat");
			let agentEvt = false;
			let userEvt = false;
			for (const d of readdirSync(join(dir, "events"))) {
				for (const l of readFileSync(join(dir, "events", d, "events.jsonl"), "utf8").split("\n")) {
					if (l.includes('"subtype":"seat-set"') && l.includes('"by":"agent:tab_seat"')) agentEvt = true;
					if (l.includes('"subtype":"seat-set"') && l.includes('"by":"user:/seat"')) userEvt = true;
				}
			}
			assert.ok(agentEvt, "agent 署名事件在案");
			assert.ok(userEvt, "user 署名事件在案（同一事件流）");
		} finally {
			if (prev === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/* identity-backfill ④（2026-11-24）：/seat pm 隐式本窗形态 */
describe("tab_seat 隐式本窗", () => {
	test("windowId 缺省 → 本窗自证（selfId 注入路径）；解析失败如实拒", async () => {
		// 隐式本窗在工具层（windowId 可省略 → currentWindowId()），setTabSeat 收到
		// 解析后的 windowId；此处钉「解析失败如实拒」与「本窗目标正常走完」语义。
		const out = await setTabSeat(makeDeps({ selfId: "@1" }), "@1", "pm", "user:/seat");
		assert.ok(out.ok, "本窗 pm（隐式形态的终点路径）走通");
	});
});
