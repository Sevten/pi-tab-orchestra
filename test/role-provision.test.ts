/**
 * 显式建管家单（2026-11-18）：tab_spawn role:"pm" 建管家通路。
 * ① role 参数校验（纯函数）；
 * ② 降为工人目标解析 pmRolesToDemote（纯函数：单字段 role=pm 降）；
 * ③ 守门认显式角色：pmRoleHolder 单字段 role；
 * ④ 同动作降为工人 demoteExistingPmRoles（registry patch + 事件留痕 + 消失报错）；
 * ⑤ 降为工人后 ROLE-SINGLE-PM 守门放行新 PM 供给（管家唯一不破）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-role-provision-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-roleprov-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

import { roleSpawnError, demoteExistingPmRoles } from "../tools/spawn.ts";
import {openRegistry, type TabRecord} from "../domain/registry.ts";
import {pmRolesToDemote, roleSetPatch, resolveRole} from "../domain/role.ts";
import { pmRoleHolder } from "../core/guards.ts";
import { dispatchToTab, type DispatchPlan } from "../dispatch/dispatch.ts";
import type { GitRunner } from "../domain/evidence.ts";

const noGit: GitRunner = async () => null;

/* ① role 参数校验 ------------------------------------------------------- */

test("① roleSpawnError：只认 pm；pm 必须无任务书 clean；无 role 放行", () => {
	assert.equal(roleSpawnError(undefined, "clean", "do it"), undefined);
	assert.equal(roleSpawnError(undefined, "adopt", undefined), undefined);
	assert.match(roleSpawnError("worker", "clean")!, /only accepts "pm"/);
	assert.match(roleSpawnError("PM", "clean", "brief")!, /WITHOUT a task book/);
	assert.match(roleSpawnError("pm", "clean", "brief")!, /WITHOUT a task book/);
	assert.match(roleSpawnError("pm", "adopt", undefined)!, /WITHOUT a task book/);
	assert.match(roleSpawnError("pm", "carry", undefined)!, /WITHOUT a task book/);
	assert.equal(roleSpawnError("pm", "clean", undefined), undefined);
	assert.equal(roleSpawnError("pm", "clean", "  "), undefined);
});

/* ② 降为工人目标解析 --------------------------------------------------------- */

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/proj/b",
	createdAt: "t",
	...over,
});

test("② pmRolesToDemote（阶段一）：role=pm 管家入选；缺省/worker、已 released、他项目、排除窗不入", () => {
	const tabs = [
		rec({ windowId: "@1", tabId: "T1", label: "pinned-pm", role: "pm" }),
		rec({ windowId: "@3", label: "no-field" }), // 无字段缺省 worker，不降
		rec({ windowId: "@4", label: "released", role: "pm", releasedAt: "x" }),
		rec({ windowId: "@5", label: "other-project", role: "pm", project: "/proj/c" }),
	];
	const hits = pmRolesToDemote(tabs, "/proj/b/", undefined);
	assert.deepEqual(hits.map((h) => h.windowId), ["@1"]);
	// 排除窗（新建管家本身）
	// Exclude by row identity (tabId) — gate 2 scan 3: physical key joins retired.
	assert.deepEqual(pmRolesToDemote(tabs, "/proj/b", "T1").map((h) => h.windowId), []);
});

/* ③ 守门认显式角色 ---------------------------------------------------------- */

test("③ pmRoleHolder（阶段一）：单字段 role（pm=管家；worker/缺省=非管家）", () => {
	const tabs = [rec({ windowId: "@1", label: "demoted", role: "worker" })];
	assert.equal(pmRoleHolder(tabs, "/proj/b"), undefined);
	const tabs2 = [rec({ windowId: "@2", label: "explicit-pm", role: "pm" })];
	assert.equal(pmRoleHolder(tabs2, "/proj/b")?.label, "explicit-pm");
	// 老记录无 role 字段：向后兼容（缺省 worker，非管家）
	const tabs3 = [rec({ windowId: "@3", label: "old-no-field" })];
	assert.equal(pmRoleHolder(tabs3, "/proj/b"), undefined);
});

/* ④ 同动作降为工人 ------------------------------------------------------------- */

// CI 密封修复（2026-12-02）：原 `const t = await tmp(...)`（Symbol.asyncDispose）
// 是 TC39 explicit resource management 语法，本地 Node 24 支持而 CI Node 22 不支持
//（SyntaxError: Unexpected identifier 't'，整文件 0 例可跑）。改普通 helper：
// 临时目录集中登记、after 钩子统一删除，语义等价，Node 版本无关。
const tmpDirs: string[] = [];
async function tmp(name: string) {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp(join(tmpdir(), "pps-provision-" + name + "-"));
	tmpDirs.push(dir);
	return { dir };
}
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

test("④ demoteExistingPmRoles：patch role=worker + role-set 事件留痕；消失窗报错", async () => {
	const t = await tmp("demote");
	const registry = openRegistry(`${t.dir}/tabs.json`);
	registry.upsert(rec({ windowId: "@1", label: "old-pm", role: "pm", sessionId: "s-old" }));
	const s = {
		tmux: { listWindows: async () => [{ windowId: "@1", dead: false }] },
		registry,
	} as never;
	const out = await demoteExistingPmRoles(s, "/proj/b");
	assert.equal(out.error, undefined);
	assert.deepEqual(out.demoted, [{ label: "old-pm", windowId: "@1", from: "pm" }]);
	const patched = registry.load().find((x) => x.windowId === "@1")!;
	assert.equal(patched.role, "worker");
	// 守门不再认它为管家
	assert.equal(pmRoleHolder(registry.load(), "/proj/b"), undefined);
	// 事件留痕（state root 已隔离）
	const fsp = await import("node:fs/promises");
	const slugs = await fsp.readdir(join(STATE_ROOT, "events")).catch(() => [] as string[]);
	assert.ok(slugs.length > 0, "event log written under project slug");
	let roleEvent = "";
	for (const slug of slugs) {
		try {
			roleEvent += await fsp.readFile(join(STATE_ROOT, "events", slug, "events.jsonl"), "utf8");
		} catch {
			/* 无日志 slug */
		}
	}
	assert.ok(roleEvent.includes("role-set"), `role-set event logged (slugs=${slugs.join(",")} raw=${roleEvent.slice(0, 300)})`);
	assert.ok(roleEvent.includes("agent:tab_spawn role=pm"), "demotion audited with explicit-role builder identity");

	// 窗已死：reconcile 先落账清理 → 无降为工人目标、无报错（陈旧行不阻碍建管家）
	const t2 = await tmp("stale");
	const registry2 = openRegistry(`${t2.dir}/tabs.json`);
	registry2.upsert(rec({ windowId: "@9", label: "ghost-pm", role: "pm" }));
	const sGhost = {
		tmux: { listWindows: async () => [{ windowId: "@7", dead: false }] }, // @9 已不在
		registry: registry2,
	} as never;
	const out2 = await demoteExistingPmRoles(sGhost, "/proj/b");
	assert.equal(out2.error, undefined);
	assert.deepEqual(out2.demoted, []);
});

/* ⑤ 降为工人后守门放行：管家唯一不破 ------------------------------------------- */

const plan = (over: Partial<DispatchPlan> = {}): DispatchPlan => ({
	mode: "clean",
	targetCwd: "/proj/b",
	briefing: undefined,
	...over,
});

test("⑤ 降为工人写入后，同项目新 PM 供给过角色唯一守门（换岗成功）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-provision-guard-"));
	try {
		const registry = openRegistry(`${dir}/tabs.json`);
		registry.upsert(rec({ windowId: "@1", label: "old-pm", role: "pm" }));
		const deps = {
			tmux: { spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }), sendText: async () => true },
			registry,
			tabs: registry.load(),
			origin: { cwd: "/a", sessionId: "origin-s1" },
			maxTabs: 5,
			git: noGit,
			mailboxDir: dir,
		} as never;
		// 先降为工人（建管家通路同动作内），再派遣
		const demoteTargets = pmRolesToDemote(registry.load(), "/proj/b", undefined);
		for (const x of demoteTargets) registry.patch(x.windowId, roleSetPatch("worker"));
		// 派遣快照取降为工人后的 registry（工具层时序：先降为工人、后派遣）
		(deps as { tabs: unknown }).tabs = registry.load();
		const out = await dispatchToTab(deps, plan({ targetCwd: "/proj/b", name: "new-pm" }));
		assert.equal(out.ok, true, out.message);
		// 新行钉定角色 pm；老行显式 worker——resolveRole 全局唯一管家 = 新行
		const newRec = registry.load().find((x) => x.windowId === "@9")!;
		assert.equal(resolveRole(newRec), "pm");
		const oldRec = registry.load().find((x) => x.windowId === "@1")!;
		assert.equal(resolveRole(oldRec), "worker");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("⑦ 建管家矛盾修复（2026-11-19）：roleSpawnError 语义不变——pm+clean 无任务书放行，pm 带任务书/adopt 拒", () => {
	assert.equal(roleSpawnError("pm", "clean", undefined), undefined);
	assert.equal(roleSpawnError("pm", "clean", "  "), undefined);
	assert.match(roleSpawnError("pm", "clean", "brief")!, /WITHOUT a task book/);
	assert.match(roleSpawnError("pm", "adopt", undefined)!, /WITHOUT a task book/);
});
