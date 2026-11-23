/**
 * 护栏 20 收窄 × 席位唯一交叉盲区修复（2026-11-17 拍板，软层先行）三测：
 * ① 同仓活工人（seat=worker）存在 → PM auto-provision（无任务书）放行；
 * ② 同仓活 PM 存在 → 再供给被拒（席位唯一不放松）；
 * ③ 两个工人同仓 → 维持护栏 20 现行为（无 branch 照拒；带 branch 声明路径不变）。
 * 附：pmWorkerCoexistAllowed 纯函数向后兼容口径（无 seat = 普通窗，拒）+ 章程软层条款。
 */
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-guard20-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;
process.env.PI_PROJECT_SWITCHER_MAILBOX = mkdtempSync(join(tmpdir(), "pps-g20-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

import { dispatchToTab, type DispatchPlan } from "../dispatch/dispatch.ts";
import { openRegistry } from "../domain/ownership.ts";
import { pmWorkerCoexistAllowed } from "../core/guards.ts";
import { buildPmCharterBlock } from "../board/pm-charter.ts";
import type { GitRunner } from "../domain/evidence.ts";

const noGit: GitRunner = async () => null;

const plan = (over: Partial<DispatchPlan> = {}): DispatchPlan => ({
	mode: "clean",
	targetCwd: "/proj/b",
	briefing: "fix the bug",
	...over,
});

function deps(dir: string, registry: ReturnType<typeof openRegistry>) {
	return {
		tmux: {
			spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }),
			sendText: async () => true,
		} as never,
		registry,
		tabs: registry.load() as never,
		origin: { cwd: "/a", sessionId: "origin-s1" },
		maxTabs: 5,
		git: noGit,
		mailboxDir: dir,
	};
}

async function tmp(name: string) {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp(`/tmp/pps-g20-${name}-`);
	return {
		dir,
		[Symbol.asyncDispose]: () => fs.rm(dir, { recursive: true, force: true }),
	};
}

test("① 同仓活工人在场 → PM 供给放行（无 branch 也过）", async () => {
	await using t = await tmp("worker");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert({ windowId: "@1", label: "proj-b-w1", project: "/proj/b", seat: "worker", createdAt: "t" });
	const out = await dispatchToTab(deps(t.dir, registry) as never, plan({ targetCwd: "/proj/b", briefing: undefined }));
	assert.equal(out.ok, true, `PM 供给应放行，实际拒：${out.message}`);
	// 新供给落 registry，seat=pm，与工人共存
	const recs = registry.load();
	assert.equal(recs.find((r) => r.windowId === "@9")?.seat, "pm");
	assert.equal(recs.filter((r) => r.project === "/proj/b").length, 2, "PM 与工人应同时在场（看板可同显）");
});

test("② 同仓活 PM 在场 → 再供给被拒（席位唯一不放松；护栏 20 收窄不越过它）", async () => {
	await using t = await tmp("pm");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert({ windowId: "@1", label: "proj-b-pm1", project: "/proj/b", seat: "pm", createdAt: "t" });
	const out = await dispatchToTab(deps(t.dir, registry) as never, plan({ targetCwd: "/proj/b", briefing: undefined }));
	assert.equal(out.ok, false);
	assert.match(out.message, /project-manager seat/);
	assert.equal(registry.load().length, 1);
});

test("③ 工人×工人同仓 → 护栏 20 现行为不变（无 branch 拒；有 branch 过）", async () => {
	await using t = await tmp("ww");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert({ windowId: "@1", label: "proj-b-w1", project: "/proj/b", seat: "worker", createdAt: "t" });
	const d = deps(t.dir, registry) as never;
	const out = await dispatchToTab(d, plan({ targetCwd: "/proj/b" }));
	assert.equal(out.ok, false);
	assert.match(out.message, /already held by live tab/);
	const out2 = await dispatchToTab(d, plan({ targetCwd: "/proj/b", branch: "worktree /tmp/wt" }));
	assert.equal(out2.ok, true, "branch 声明路径不变");
});

test("向后兼容：持有者无 seat 字段 = 普通窗，PM 供给照拒（现行为）", async () => {
	await using t = await tmp("legacy");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert({ windowId: "@1", label: "proj-b-old", project: "/proj/b", createdAt: "t" });
	const out = await dispatchToTab(deps(t.dir, registry) as never, plan({ targetCwd: "/proj/b", briefing: undefined }));
	assert.equal(out.ok, false);
	assert.match(out.message, /already held by live tab/);
	// 纯函数口径
	assert.equal(pmWorkerCoexistAllowed({ seat: "worker" }, "pm"), true);
	assert.equal(pmWorkerCoexistAllowed({}, "pm"), false, "无 seat 拒");
	assert.equal(pmWorkerCoexistAllowed({ seat: "pm" }, "pm"), false);
	assert.equal(pmWorkerCoexistAllowed({ seat: "worker" }, "worker"), false, "工人×工人不共存");
});

test("软层：PM 章程常驻块全文注入形态（2026-11-22）——全文在场，含关键节标题", () => {
	assert.match(buildPmCharterBlock(), /## 四、派人纪律/, "注入全文而非指针");
});
