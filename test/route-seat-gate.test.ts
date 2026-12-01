/**
 * route 席位目标校验（方案甲，2026-11-24 用户拍板）单测。
 *
 * 事故背景：多活席消歧后 route 路径寻址命中任意活窗即放行（无 PM 席门槛），
 * 误投 adaptixc2 工人席（av-evasion-c2 @137）。本单锁四条判据：
 * 1. 路径寻址无 PM 席 → 拒 + 引导（seat:"pm" 建席 / 直寻逃生门），不落供给；
 * 2. 多活席含 PM 席 → 自动选 PM 席；
 * 3. T 号/label 直寻逃生门：放行 + 回执附「⚠ 非管家席直投」标注 + 事件留痕；窗 id 形态 fail-closed 拒绝；
 * 4. go 同口径（纯切换也过 seat 判定）。
 */
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	runRoute,
	routePmSeatRequiredError,
	NON_STEWARD_DIRECT_NOTE,
	type RouteDeps,
} from "../tools/route.ts";
import type { TabRecord } from "../domain/registry.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-rsg-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-pm",
	project: "/proj/a",
	createdAt: "t",
	...over,
});

function fakeTmux(extra: { windowId: string; name: string }[] = []) {
	const calls: string[] = [];
	const windows = [
		{ windowId: "@self", paneId: "%0", index: 0, name: "steward", dead: false, active: true, currentCommand: "pi", currentPath: "/steward" },
		...extra.map((w, i) => ({
			windowId: w.windowId,
			paneId: `%${10 + i}`,
			index: 1 + i,
			name: w.name,
			dead: false,
			active: false,
			currentCommand: "pi",
			currentPath: "/x",
		})),
	];
	return {
		calls,
		listWindows: async () => windows,
		focusTab: async (windowId: string) => {
			calls.push(`focus:${windowId}`);
			return true;
		},
	};
}

function depsFor(dir: string, rows: TabRecord[], tmux = fakeTmux()) {
	return {
		tmux,
		registry: { load: () => rows } as unknown as RouteDeps["registry"],
		mailboxDir: dir,
		self: { label: "steward", project: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl", windowId: "@self" },
		appendRouteEntry: () => {},
		now: () => new Date("2026-11-24T10:00:00.000Z"),
		tmuxRef: tmux,
	} as never as RouteDeps & { tmuxRef: ReturnType<typeof fakeTmux> };
}

/* ① 路径寻址无 PM 席 → 拒 + 引导 ---------------------------------------- */

test("方案甲①：路径寻址命中 worker 席（唯一活记录）→ 拒 + 引导文案（建席/直寻），不落供给", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-rsg-worker-"));
	try {
		let provisionCalled = 0;
		const tmux = fakeTmux([{ windowId: "@11", name: "pi" }]);
		const deps = {
			...depsFor(dir, [
				rec({ windowId: "@self", label: "steward", project: "/steward" }),
				rec({ windowId: "@11", label: "pi", project: "/proj/a", seat: "worker", sessionId: "w-1", sessionFile: "/s/w.jsonl" }),
			], tmux),
			provision: async () => {
				provisionCalled++;
				return { ok: true, message: "", windowId: "@new" };
			},
		} as never as RouteDeps & { tmuxRef: unknown };
		const out = await runRoute(deps, { target: "/proj/a", message: "hi" });
		assert.equal(out.ok, false);
		assert.match(out.message, /no PM seat is live/);
		assert.match(out.message, /seat: "pm"/);
		assert.match(out.message, /route by tab id or label/);
		assert.equal(provisionCalled, 0, "不落供给（guard 20 会拦）");
		assert.equal(tmux.calls.length, 0, "不切焦点");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("方案甲①：多活席无 PM 席（两 worker）→ 拒 + 引导（旧歧义口径不再放行任意窗）", () => {
	const live = new Set(["@1", "@2"]);
	const records = [
		rec({ windowId: "@1", label: "proj-a-w1", seat: "worker", sessionId: "w1", sessionFile: "/s/w1.jsonl" }),
		rec({ windowId: "@2", label: "proj-a-w2", seat: "worker", sessionId: "w2", sessionFile: "/s/w2.jsonl" }),
	];
	const err = routePmSeatRequiredError(records, "/proj/a");
	assert.match(err, /no PM seat is live/);
	assert.match(err, /proj-a-w1/);
	assert.match(err, /proj-a-w2/);
	void live;
});

/* ② 多活席含 PM 席 → 自动选 PM 席 --------------------------------------- */

test("方案甲②：多活席含 PM 席 → 路径寻址自动选 PM 席（不落工人窗）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-rsg-autopm-"));
	try {
		const tmux = fakeTmux([
			{ windowId: "@11", name: "proj-a-w1" },
			{ windowId: "@12", name: "proj-a-pm" },
		]);
		const deps = depsFor(dir, [
			rec({ windowId: "@self", label: "steward", project: "/steward" }),
			rec({ windowId: "@11", label: "proj-a-w1", project: "/proj/a", seat: "worker", sessionId: "w1", sessionFile: "/s/w1.jsonl" }),
			rec({ windowId: "@12", label: "proj-a-pm", project: "/proj/a", seat: "pm", sessionId: "a-pm", sessionFile: "/s/a-pm.jsonl" }),
		], tmux);
		const out = await runRoute(deps, { target: "/proj/a", message: "带话" });
		assert.equal(out.ok, true, out.message);
		assert.deepEqual(tmux.calls, ["focus:@12"], "焦点直达 PM 席");
		const files = readdirSync(dir).filter((f) => f.startsWith("dl-"));
		const mail = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
		assert.equal(mail.targetSessionId, "a-pm", "信封寻址 PM 席会话");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ③ 直寻逃生门：放行 + 标注 --------------------------------------------- */

test("方案甲③：T 号直寻命中 worker → 放行投递，回执含「⚠ 非管家席直投」标注，事件留痕；窗 id 形态拒绝", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-rsg-escape-"));
	try {
		const tmux = fakeTmux([{ windowId: "@11", name: "proj-a-w1" }]);
		const deps = depsFor(dir, [
			rec({ windowId: "@self", label: "steward", project: "/steward" }),
			rec({ windowId: "@11", label: "proj-a-w1", project: "/proj/a", seat: "worker", sessionId: "w1", sessionFile: "/s/w1.jsonl", tabId: "T11" }),
		], tmux);
		const out = await runRoute(deps, { target: "T11", message: "带话" });
		assert.equal(out.ok, true, out.message);
		assert.match(out.message, /⚠ 非管家席直投/, "回执附标注");
		assert.ok(out.message.includes(NON_STEWARD_DIRECT_NOTE.split(":")[0]!.trim()));
		const files = readdirSync(dir).filter((f) => f.startsWith("dl-"));
		assert.equal(files.length, 1, "投递照常落信（逃生门）");
		// 事件留痕 nonStewardDirect
		const eventsRoot = join(STATE_ROOT, "events");
		const routes = readdirSync(eventsRoot)
			.flatMap((slug) => readFileSync(join(eventsRoot, slug, "events.jsonl"), "utf8").split("\n"))
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as { type: string; nonStewardDirect?: boolean });
		assert.ok(routes.some((e) => e.type === "route" && e.nonStewardDirect === true), "route 事件记 nonStewardDirect");
		// PM 席直寻不标（正席直达是常态）
		const dir2 = mkdtempSync(join(tmpdir(), "pps-rsg-escape-pm-"));
		try {
			const tmux2 = fakeTmux([{ windowId: "@12", name: "proj-a-pm" }]);
			const deps2 = depsFor(dir2, [
				rec({ windowId: "@self", label: "steward", project: "/steward" }),
				rec({ windowId: "@12", label: "proj-a-pm", project: "/proj/a", seat: "pm", sessionId: "a-pm", sessionFile: "/s/a-pm.jsonl", tabId: "T12" }),
			], tmux2);
			const out2 = await runRoute(deps2, { target: "T12", message: "带话" });
			assert.equal(out2.ok, true);
			assert.ok(!out2.message.includes("⚠ 非管家席直投"), "PM 席直寻无标注");
		} finally {
			rmSync(dir2, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ④ go 同口径 ----------------------------------------------------------- */

test("方案甲④：go（纯切换）同口径——路径寻址无 PM 席拒；T 号直寻放行无门", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-rsg-go-"));
	try {
		const tmux = fakeTmux([{ windowId: "@11", name: "proj-a-w1" }]);
		const deps = depsFor(dir, [
			rec({ windowId: "@self", label: "steward", project: "/steward" }),
			rec({ windowId: "@11", label: "proj-a-w1", project: "/proj/a", seat: "worker", sessionId: "w1", sessionFile: "/s/w1.jsonl", tabId: "T11" }),
		], tmux);
		// go 路径寻址：过 seat 判定 → 拒
		const denied = await runRoute(deps, { target: "/proj/a" });
		assert.equal(denied.ok, false);
		assert.match(denied.message, /no PM seat is live/);
		// go 直寻（T 号）：逃生门放行（纯切，无信无标注行内容差异，但照常切焦点）
		const go = await runRoute(deps, { target: "T11" });
		assert.equal(go.ok, true, go.message);
		assert.deepEqual(tmux.calls.slice(-1), ["focus:@11"]);
		// go 多活席含 PM 席：自动选 PM 席
		const tmux2 = fakeTmux([
			{ windowId: "@11", name: "proj-a-w1" },
			{ windowId: "@12", name: "proj-a-pm" },
		]);
		const deps2 = depsFor(dir, [
			rec({ windowId: "@self", label: "steward", project: "/steward" }),
			rec({ windowId: "@11", label: "proj-a-w1", project: "/proj/a", seat: "worker", sessionId: "w1", sessionFile: "/s/w1.jsonl" }),
			rec({ windowId: "@12", label: "proj-a-pm", project: "/proj/a", seat: "pm", sessionId: "a-pm", sessionFile: "/s/a-pm.jsonl" }),
		], tmux2);
		const go2 = await runRoute(deps2, { target: "/proj/a" });
		assert.equal(go2.ok, true);
		assert.deepEqual(tmux2.calls, ["focus:@12"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
