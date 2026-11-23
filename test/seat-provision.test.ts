/**
 * 显式建席单（2026-11-18）：tab_spawn seat:"pm" 建席通路。
 * ① seat 参数校验（纯函数）；
 * ② 降席目标解析 pmSeatsToDemote（纯函数：显式/钉座降，启发式不动）；
 * ③ 守门认显式席：pmSeatHolder 优先级链 seatExplicit > seat；
 * ④ 同动作降席 demoteExistingPmSeats（registry patch + 事件留痕 + 消失报错）；
 * ⑤ 降席后 SEAT-SINGLE-PM 守门放行新 PM 供给（正席唯一不破）。
 */
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-seat-provision-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;
process.env.PI_PROJECT_SWITCHER_MAILBOX = mkdtempSync(join(tmpdir(), "pps-seatprov-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

import { seatSpawnError, demoteExistingPmSeats } from "../tools/spawn.ts";
import { openRegistry, pmSeatsToDemote, seatSetPatch, resolveSeat, type TabRecord } from "../domain/ownership.ts";
import { pmSeatHolder } from "../core/guards.ts";
import { dispatchToTab, type DispatchPlan } from "../dispatch/dispatch.ts";
import type { GitRunner } from "../domain/evidence.ts";

const noGit: GitRunner = async () => null;

/* ① seat 参数校验 ------------------------------------------------------- */

test("① seatSpawnError：只认 pm；pm 必须无任务书 clean；无 seat 放行", () => {
	assert.equal(seatSpawnError(undefined, "clean", "do it"), undefined);
	assert.equal(seatSpawnError(undefined, "adopt", undefined), undefined);
	assert.match(seatSpawnError("worker", "clean")!, /only accepts "pm"/);
	assert.match(seatSpawnError("PM", "clean", "brief")!, /WITHOUT a task book/);
	assert.match(seatSpawnError("pm", "clean", "brief")!, /WITHOUT a task book/);
	assert.match(seatSpawnError("pm", "adopt", undefined)!, /WITHOUT a task book/);
	assert.match(seatSpawnError("pm", "carry", undefined)!, /WITHOUT a task book/);
	assert.equal(seatSpawnError("pm", "clean", undefined), undefined);
	assert.equal(seatSpawnError("pm", "clean", "  "), undefined);
});

/* ② 降席目标解析 --------------------------------------------------------- */

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/proj/b",
	createdAt: "t",
	...over,
});

test("② pmSeatsToDemote：显式/钉座正席入选；启发式、已 released、他项目、排除窗不入", () => {
	const tabs = [
		rec({ windowId: "@1", label: "pinned-pm", seat: "pm" }),
		rec({ windowId: "@2", label: "explicit-pm", seatExplicit: "pm", seat: "worker" }),
		rec({ windowId: "@3", label: "heuristic-pm" }), // 无标记老记录：启发式=pm，不降
		rec({ windowId: "@4", label: "released", seat: "pm", releasedAt: "x" }),
		rec({ windowId: "@5", label: "other-project", seat: "pm", project: "/proj/c" }),
	];
	const hits = pmSeatsToDemote(tabs, "/proj/b/", undefined);
	assert.deepEqual(
		hits.map((h) => h.record.windowId).sort(),
		["@1", "@2"],
	);
	assert.deepEqual(hits.map((h) => h.source).sort(), ["explicit", "pinned"]);
	// 排除窗（新建席本身）
	assert.deepEqual(pmSeatsToDemote(tabs, "/proj/b", "@1").map((h) => h.record.windowId), ["@2"]);
});

/* ③ 守门认显式席 ---------------------------------------------------------- */

test("③ pmSeatHolder：seatExplicit 优先于钉座 seat（显式 worker 降正席；显式 pm 升工人钉）", () => {
	const tabs = [rec({ windowId: "@1", label: "demoted", seat: "pm", seatExplicit: "worker" })];
	assert.equal(pmSeatHolder(tabs, "/proj/b"), undefined);
	const tabs2 = [rec({ windowId: "@2", label: "explicit-pm", seat: "worker", seatExplicit: "pm" })];
	assert.equal(pmSeatHolder(tabs2, "/proj/b")?.windowId, "@2");
	// 老记录无 seatExplicit：向后兼容
	const tabs3 = [rec({ windowId: "@3", label: "old-pm", seat: "pm" })];
	assert.equal(pmSeatHolder(tabs3, "/proj/b")?.windowId, "@3");
});

/* ④ 同动作降席 ------------------------------------------------------------- */

async function tmp(name: string) {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp(`/tmp/pps-provision-${name}-`);
	return {
		dir,
		[Symbol.asyncDispose]: () => fs.rm(dir, { recursive: true, force: true }),
	};
}

test("④ demoteExistingPmSeats：patch seatExplicit=worker + seat-set 事件留痕；消失窗报错", async () => {
	await using t = await tmp("demote");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert(rec({ windowId: "@1", label: "old-pm", seat: "pm", sessionId: "s-old" }));
	const s = {
		tmux: { listWindows: async () => [{ windowId: "@1", dead: false }] },
		registry,
	} as never;
	const out = await demoteExistingPmSeats(s, "/proj/b");
	assert.equal(out.error, undefined);
	assert.deepEqual(out.demoted, [{ label: "old-pm", windowId: "@1", from: "pm(pinned)" }]);
	const patched = registry.load().find((x) => x.windowId === "@1")!;
	assert.equal(patched.seatExplicit, "worker");
	// 守门不再认它为正席
	assert.equal(pmSeatHolder(registry.load(), "/proj/b"), undefined);
	// 事件留痕（state root 已隔离）
	const fsp = await import("node:fs/promises");
	const slugs = await fsp.readdir(join(STATE_ROOT, "events")).catch(() => [] as string[]);
	assert.ok(slugs.length > 0, "event log written under project slug");
	let seatEvent = "";
	for (const slug of slugs) {
		try {
			seatEvent += await fsp.readFile(join(STATE_ROOT, "events", slug, "events.jsonl"), "utf8");
		} catch {
			/* 无日志 slug */
		}
	}
	assert.ok(seatEvent.includes("seat-set"), `seat-set event logged (slugs=${slugs.join(",")} raw=${seatEvent.slice(0, 300)})`);
	assert.ok(seatEvent.includes("agent:tab_spawn seat=pm"), "demotion audited with explicit-seat builder identity");

	// 窗已死：reconcile 先落账清理 → 无降席目标、无报错（陈旧行不阻碍建席）
	await using t2 = await tmp("stale");
	const registry2 = openRegistry(`${t2.dir}/tabs.json`);
	registry2.upsert(rec({ windowId: "@9", label: "ghost-pm", seat: "pm" }));
	const sGhost = {
		tmux: { listWindows: async () => [{ windowId: "@7", dead: false }] }, // @9 已不在
		registry: registry2,
	} as never;
	const out2 = await demoteExistingPmSeats(sGhost, "/proj/b");
	assert.equal(out2.error, undefined);
	assert.deepEqual(out2.demoted, []);
});

/* ⑤ 降席后守门放行：正席唯一不破 ------------------------------------------- */

const plan = (over: Partial<DispatchPlan> = {}): DispatchPlan => ({
	mode: "clean",
	targetCwd: "/proj/b",
	briefing: undefined,
	...over,
});

test("⑤ 降席写入后，同项目新 PM 供给过席位唯一守门（换岗成功）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-provision-guard-"));
	try {
		const registry = openRegistry(`${dir}/tabs.json`);
		registry.upsert(rec({ windowId: "@1", label: "old-pm", seat: "pm" }));
		const deps = {
			tmux: { spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }), sendText: async () => true },
			registry,
			tabs: registry.load(),
			origin: { cwd: "/a", sessionId: "origin-s1" },
			maxTabs: 5,
			git: noGit,
			mailboxDir: dir,
		} as never;
		// 先降席（建席通路同动作内），再派遣
		const demoteTargets = pmSeatsToDemote(registry.load(), "/proj/b", undefined);
		for (const x of demoteTargets) registry.patch(x.record.windowId, seatSetPatch("worker"));
		// 派遣快照取降席后的 registry（工具层时序：先降席、后派遣）
		(deps as { tabs: unknown }).tabs = registry.load();
		const out = await dispatchToTab(deps, plan({ targetCwd: "/proj/b", name: "new-pm" }));
		assert.equal(out.ok, true, out.message);
		// 新席钉座 pm；老席显式 worker——resolveSeat 全局唯一正席 = 新席
		const newRec = registry.load().find((x) => x.windowId === "@9")!;
		assert.equal(resolveSeat(newRec).seat, "pm");
		const oldRec = registry.load().find((x) => x.windowId === "@1")!;
		assert.equal(resolveSeat(oldRec).seat, "worker");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("⑦ 建席矛盾修复（2026-11-19）：seatSpawnError 语义不变——pm+clean 无任务书放行，pm 带任务书/adopt 拒", () => {
	assert.equal(seatSpawnError("pm", "clean", undefined), undefined);
	assert.equal(seatSpawnError("pm", "clean", "  "), undefined);
	assert.match(seatSpawnError("pm", "clean", "brief")!, /WITHOUT a task book/);
	assert.match(seatSpawnError("pm", "adopt", undefined)!, /WITHOUT a task book/);
});
