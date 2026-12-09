/**
 * 护栏 20 收窄 × 角色唯一交叉盲区修复（2026-11-17 拍板，软层先行）三测：
 * ① 同仓活工人（role=worker）存在 → PM auto-provision（无任务书）放行；
 * ② 同仓活 PM 存在 → 再供给被拒（角色唯一不放松）；
 * ③ 两个工人同仓 → 维持护栏 20 现行为（无 branch 照拒；带 branch 声明路径不变）。
 * 附：pmWorkerCoexistAllowed 纯函数向后兼容口径（无 role = 普通窗，拒）+ 章程软层条款。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-guard20-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-g20-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

// CI 密封（2026-12-02）：本文件含章程注入形态断言（软层）——正本路径走 PI_PPS_CHARTER_DOC
// env 缝（lazy 读，import 顺序无关）。fixture = 仓内最小全文（含被断言的节标题）。
process.env.PI_PPS_CHARTER_DOC = (() => {
	const p = join(tmpdir(), "pps-g20-charter.md");
	writeFileSync(p, [
		"# CHARTER-PM — 项目管家章程",
		"",
		"## 一、角色定位",
		"",
		"你是**项目管家**：本项目 pi 会话的协调者角色。具体干活的只有 tab。",
		"",
		"## 四、派人纪律",
		"",
		"实施型任务一律转派不亲做。",
		"",
	].join("\n"));
	return p;
})();

after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

import { dispatchToTab, type DispatchPlan } from "../dispatch/dispatch.ts";
import { openRegistry } from "../domain/registry.ts";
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

// CI 密封修复（2026-12-02）：原 `const t = await tmp(...)`（Symbol.asyncDispose）
// 是 TC39 explicit resource management 语法，本地 Node 24 支持而 CI Node 22 不支持
//（SyntaxError: Unexpected identifier 't'，整文件 0 例可跑）。改普通 helper：
// 临时目录集中登记、after 钩子统一删除，语义等价，Node 版本无关。
const tmpDirs: string[] = [];
async function tmp(name: string) {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp(join(tmpdir(), "pps-tmp-" + name + "-"));
	tmpDirs.push(dir);
	return { dir };
}
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

test("① 同仓活工人在场 → PM 供给放行（无 branch 也过）", async () => {
	const t = await tmp("worker");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert({ windowId: "@1", label: "proj-b-w1", project: "/proj/b", role: "worker", createdAt: "t" });
	const out = await dispatchToTab(deps(t.dir, registry) as never, plan({ targetCwd: "/proj/b", briefing: undefined }));
	assert.equal(out.ok, true, `PM 供给应放行，实际拒：${out.message}`);
	// 新供给落 registry，role=pm，与工人共存
	const recs = registry.load();
	assert.equal(recs.find((r) => r.windowId === "@9")?.role, "pm");
	assert.equal(recs.filter((r) => r.project === "/proj/b" || r.project === "b").length, 2, "PM 与工人应同时在场（看板可同显；供给行 project = 声明解析 ?? basename 回落）");
});

test("② 同仓活 PM 在场 → 再供给被拒（角色唯一不放松；护栏 20 收窄不越过它）", async () => {
	const t = await tmp("pm");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert({ windowId: "@1", label: "proj-b-pm1", project: "/proj/b", role: "pm", createdAt: "t" });
	const out = await dispatchToTab(deps(t.dir, registry) as never, plan({ targetCwd: "/proj/b", briefing: undefined }));
	assert.equal(out.ok, false);
	assert.match(out.message, /project-manager role/);
	assert.equal(registry.load().length, 1);
});

test("③ 工人×工人同仓 → 护栏 20 现行为不变（无 branch 拒；有 branch 过）", async () => {
	const t = await tmp("ww");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert({ windowId: "@1", label: "proj-b-w1", project: "/proj/b", role: "worker", createdAt: "t" });
	const d = deps(t.dir, registry) as never;
	const out = await dispatchToTab(d, plan({ targetCwd: "/proj/b" }));
	assert.equal(out.ok, false);
	assert.match(out.message, /already held by live tab/);
	const out2 = await dispatchToTab(d, plan({ targetCwd: "/proj/b", branch: "worktree /tmp/wt" }));
	assert.equal(out2.ok, true, "branch 声明路径不变");
});

test("向后兼容：持有者无 role 字段 = 普通窗，PM 供给照拒（现行为）", async () => {
	const t = await tmp("legacy");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert({ windowId: "@1", label: "proj-b-old", project: "/proj/b", createdAt: "t" });
	const out = await dispatchToTab(deps(t.dir, registry) as never, plan({ targetCwd: "/proj/b", briefing: undefined }));
	assert.equal(out.ok, false);
	assert.match(out.message, /already held by live tab/);
	// 纯函数口径
	assert.equal(pmWorkerCoexistAllowed({ role: "worker" }, "pm"), true);
	assert.equal(pmWorkerCoexistAllowed({}, "pm"), false, "无 role 拒");
	assert.equal(pmWorkerCoexistAllowed({ role: "pm" }, "pm"), false);
	assert.equal(pmWorkerCoexistAllowed({ role: "worker" }, "worker"), false, "工人×工人不共存");
});

test("软层：PM 章程常驻块全文注入形态（2026-11-22）——全文在场，含关键节标题", () => {
	assert.match(buildPmCharterBlock(), /## 四、派人纪律/, "注入全文而非指针");
});
