/**
 * 角色单字段化重构·阶段一（语义坍缩，2026-11-25）测试重写（非迁移）：
 *
 * 单字段 role {pm, worker}，缺省 worker——三层来源（explicit/pinned/heuristic）
 * 与启发式推断已退役；显式 /role 为唯一升为管家通道。验收钉点：
 *  - 单字段缺省 worker（resolveRole 统一尺）；
 *  - 一项目第二 PM 硬拒绝（setTabRole，无 force）；
 *  - --force 接管后旧行降 worker 且事件留痕（role-set by "*--force takeover"）；
 *  - clear 别名行为与 worker 一致；
 *  - 看板身份/过滤域与 registry 行现势一致（isPmRoleRow 按 windowId 查现势）。
 */
import "./setup-guard.ts";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-rolecmd-state-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;

import {openRegistry, type TabRecord} from "../domain/registry.ts";
import {resolveRole, roleSetPatch} from "../domain/role.ts";
import { resolveRouteTarget, routeRoleEligible, routeRoleRejectError } from "../tools/route.ts";
import { setTabRole, isRoleAction, normalizeWindowRef, ROLE_ACTIONS, type RoleOpDeps } from "../domain/role.ts";
import { isPmRoleRow } from "../domain/scope.ts";

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-abc123",
	project: "/proj/a",
	createdAt: "t",
	...over,
	// tabId derived from the window token so alive identity sets can reuse the
	// same tokens (gate 2 scan 3 fixtures); explicit tabId overrides still win.
	tabId: over.tabId ?? `T${(over.windowId ?? "@1").slice(1)}`,
});

describe("阶段一①：role 单字段，缺省 worker（resolveRole 统一尺）", () => {
	test("pm 即管家；worker/缺省一律 worker（无启发式、无来源分层）", () => {
		assert.equal(resolveRole({ role: "pm" }), "pm");
		assert.equal(resolveRole({ role: "worker" }), "worker");
		assert.equal(resolveRole({}), "worker", "老记录无 role 字段 → 缺省 worker");
	});
	test("roleSetPatch：写单字段 role（last-write-wins）", () => {
		assert.deepEqual(roleSetPatch("pm"), { role: "pm" });
		assert.deepEqual(roleSetPatch("worker"), { role: "worker" });
	});
});

describe("阶段一②：一项目一管家（setTabRole 硬拒 + --force 接管）", () => {
	/** 内存版 deps（不碰 tmux）。 */
	function makeDeps(opts: {
		tabs?: TabRecord[];
		selfId?: string;
		excluded?: string[];
		patchFail?: boolean;
		ownSessionId?: string;
	} = {}): RoleOpDeps & { patched: Partial<TabRecord>[] } {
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
			mutateByTabId: (tabId, patch) => {
				const i = tabs.findIndex((t) => t.tabId === tabId);
				if (i < 0) return undefined;
				tabs[i] = { ...tabs[i]!, ...patch } as TabRecord;
				return tabs[i];
			},
			currentWindowId: async () => opts.selfId,
			ownSessionId: opts.ownSessionId,
			excludedByRow: (row) => (opts.excluded ?? []).includes((row as { windowId?: string }).windowId ?? ""), // fixture-only windowId read
		};
	}
	test("第二 PM 硬拒绝（无 force）：提示 --force，不改任何行", async () => {
		const deps = makeDeps({
			tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/p/", role: "pm" })],
		});
		const out = await setTabRole(deps, "T1", "pm", "agent:tab_role");
		assert.equal(out.ok, false, "硬拒绝（不再 last-write-wins 提示放行）");
		assert.equal(out.level, "error");
		assert.match(out.message, /--force/);
		assert.deepEqual(deps.patched, [], "拒绝时不落任何 patch");
	});
	test("--force 接管：旧 PM降 worker + 回执点名", async () => {
		const deps = makeDeps({
			tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/p/", role: "pm" })],
		});
		const out = await setTabRole(deps, "T1", "pm", "agent:tab_role", { force: true });
		assert.ok(out.ok);
		assert.equal(out.level, "warning");
		assert.match(out.message, /force takeover: old PM role b \(T2\) demoted to worker/);
		assert.ok(deps.patched.some((p) => p.role === "worker"), "旧行降 worker patch 在案");
	});
	test("--force 接管留痕：system(role-set) 事件含 --force takeover 署名", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-rolecmd-force-"));
		const prev = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
		try {
			const deps = makeDeps({
				tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/p/", role: "pm" })],
			});
			const out = await setTabRole(deps, "T1", "pm", "user:/role", { force: true });
			assert.ok(out.ok);
			let forceEvt = false;
			for (const d of readdirSync(join(dir, "events"))) {
				for (const l of readFileSync(join(dir, "events", d, "events.jsonl"), "utf8").split("\n")) {
					if (l.includes('"subtype":"role-set"') && l.includes("--force takeover") && l.includes('"role":"worker"')) forceEvt = true;
				}
			}
			assert.ok(forceEvt, "旧行降 worker 的 role-set 事件在案（by 含 --force takeover）");
		} finally {
			if (prev === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("他项目 PM 不构成同项目冲突；released 行不算活窗", async () => {
		const deps = makeDeps({
			tabs: [rec({ windowId: "@1", label: "a", project: "/p" }), rec({ windowId: "@2", label: "b", project: "/q", role: "pm" }), rec({ windowId: "@3", label: "c", project: "/p", role: "pm", releasedAt: "t" })],
		});
		const out = await setTabRole(deps, "T1", "pm", "agent:tab_role");
		assert.ok(out.ok);
		assert.equal(out.level, "info");
	});
	test("护栏：非纳管窗 / 排除窗 / 本会话自降 / patch 失败照旧", async () => {
		assert.equal((await setTabRole(makeDeps({ tabs: [] }), "@9", "pm", "x")).ok, false);
		assert.match((await setTabRole(makeDeps({ excluded: ["@1"] }), "T1", "pm", "x")).message, /excluded from management/);
		assert.match((await setTabRole({ ...makeDeps({ tabs: [rec({ role: "pm", sessionId: "sess-self" })] }), ownSessionId: "sess-self" } as never, "self", "worker", "x")).message, /own role/);
		assert.match((await setTabRole({ ...makeDeps({ patchFail: true }), mutateByTabId: () => undefined } as never, "T1", "worker", "x")).message, /vanished between listing and patching/);
	});
	test("本会话升格放行：worker→pm（2026-11-20 拍板解禁升格方向）", async () => {
		const out = await setTabRole({ ...makeDeps({ tabs: [rec({ role: "worker", sessionId: "sess-self" })] }), ownSessionId: "sess-self" }, "self", "pm", "agent:tab_role");
		assert.equal(out.ok, true);
	});
});

describe("阶段一③：clear 退役为 worker 别名", () => {
	test("ROLE_ACTIONS / isRoleAction：clear 接受但归一 worker", () => {
		assert.deepEqual([...ROLE_ACTIONS], ["pm", "worker"]);
		assert.ok(isRoleAction("pm") && isRoleAction("worker") && isRoleAction("clear"), "clear 仍被接受（别名）");
		assert.equal(isRoleAction("PM"), false);
		assert.equal(isRoleAction("owner"), false);
	});
	test("setTabRole clear = worker：写 {role:worker}，文案按 worker 呈现", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-rolecmd-clear-"));
		try {
			const reg = openRegistry(join(dir, "tabs.json"));
			reg.upsert(rec({ windowId: "@7", label: "w7", role: "pm" }));
			const deps: RoleOpDeps = {
				listTabs: () => reg.load().filter((t) => t.windowId === "@7"),
				patch: (id, patch) => reg.patch(id, patch),
				mutateByTabId: (tabId, fields) => reg.mutateByTabId(tabId, fields),
				currentWindowId: async () => undefined,
				excludedByRow: () => false,
			};
			const out = await setTabRole(deps, "T7", "clear", "user:/role");
			assert.ok(out.ok);
			const after = reg.load().find((t) => t.windowId === "@7") as TabRecord;
			assert.equal(after.role, "worker", "clear 别名 = worker（单字段覆盖写）");
			assert.equal(resolveRole(after), "worker");
			assert.match(out.message, /set to worker/, "文案按 worker 呈现（无 cleared 措辞）");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("阶段一④：route 落点判定走单字段（配套）", () => {
	test("worker 钉定角色 /role pm 修复后可路由；反向降 worker 后 route 拒", () => {
		const live = new Set(["T1"]);
		const before = resolveRouteTarget([rec({ role: "worker" })], "/proj/a", live);
		assert.equal(before.ok, false);
		const fixed = rec({ ...roleSetPatch("pm") });
		assert.ok(resolveRouteTarget([fixed], "/proj/a", live).ok);
		assert.ok(routeRoleEligible(fixed), "统一尺判 pm");
		const demoted = rec({ ...roleSetPatch("worker") });
		assert.equal(resolveRouteTarget([demoted], "/proj/a", live).ok, false);
		assert.match(routeRoleRejectError(demoted), /worker role/);
	});
	test("registry 写点 roundtrip：patch role → 读回", () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-rolecmd-reg-"));
		try {
			const reg = openRegistry(join(dir, "tabs.json"));
			reg.upsert(rec({ windowId: "@7", label: "w7", role: "worker" }));
			const patched = reg.patch("@7", roleSetPatch("pm"));
			assert.equal(patched?.role, "pm");
			assert.equal(resolveRole(patched!), "pm");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("阶段一⑤：看板身份/过滤域与 registry 行现势一致（isPmRoleRow 按 sessionId 主键查现势；guard-unify 腿 B：label 回落已删）", () => {
	test("行 sessionId 命中 registry role=pm → 放行；改角色后判定随现势翻转（不再读行内残留字段）", () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-rolecmd-scope-"));
		const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
		const regFile = join(dir, "tabs.json");
		process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
		try {
			const reg = openRegistry(regFile);
			reg.upsert(rec({ windowId: "@5", label: "p5", project: "/other", role: "pm", sessionId: "sid-p5" }));
			// identity-key-unify / guard-unify 腿 B：行身份对账主键 = sessionId
			assert.equal(isPmRoleRow({ project: "/other", label: "p5", sessionId: "sid-p5" }), true, "sessionId 命中 PM 记录 → 放行");
			assert.equal(isPmRoleRow({ project: "/other", label: "p5" }), false, "行无 sessionId → fail-closed（label 回落已删）");
			assert.equal(isPmRoleRow({ project: "/other", sessionId: "sid-other" }), false, "sessionId 对不上 → 不放行");
			assert.equal(isPmRoleRow({ project: "/other" }), false, "行无 sessionId → fail-closed");
			// 现势改 worker → 同一行不再放行
			reg.patch("@5", roleSetPatch("worker"));
			assert.equal(isPmRoleRow({ project: "/other", sessionId: "sid-p5" }), false, "增删随渲染 tick 对齐（现势判定）");
			// 无 project / 对不上账 → 保守不放行（fail-closed，无兜底）
			assert.equal(isPmRoleRow({}), false);
			assert.equal(isPmRoleRow({ project: "/nowhere", sessionId: "sid-zzz" }), false);
		} finally {
			if (prev === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
			else process.env.PI_TAB_ORCHESTRA_REGISTRY = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("/role 命令周边（口径更新）", () => {
	test("normalizeWindowRef：@ 前缀可省略（/role 传统）", () => {
		assert.equal(normalizeWindowRef("@3"), "@3");
		assert.equal(normalizeWindowRef("3"), "@3");
	});
	test("system(role-set) 事件留痕", async () => {
		const KEY = "PI_TAB_ORCHESTRA_STATE_ROOT";
		const prev = process.env[KEY];
		const dir = mkdtempSync(join(tmpdir(), "pps-rolecmd-evt-"));
		process.env[KEY] = dir;
		try {
			const { emitEvent } = await import("../core/events.ts");
			emitEvent({ type: "system", subtype: "role-set", tab: "w7", windowId: "@7", action: "pm", by: "user:/role" });
			let found = false;
			for (const d of readdirSync(join(dir, "events"))) {
				for (const l of readFileSync(join(dir, "events", d, "events.jsonl"), "utf8").split("\n")) {
					if (l.includes('"subtype":"role-set"')) found = true;
				}
			}
			assert.ok(found, "system(role-set) 事件在案");
		} finally {
			if (prev === undefined) delete process.env[KEY]; else process.env[KEY] = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("④ /role pm 幂等（ownership-facts-reprojection 单，2026-11-29 拍板）", () => {
	/** 内存版 deps（同上方 makeDeps 形状，独立副本避免跨 describe 引用）。 */
	function makeDeps2(opts: { tabs?: TabRecord[]; selfId?: string; ownSessionId?: string } = {}): RoleOpDeps & { patched: Partial<TabRecord>[] } {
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
			mutateByTabId: (tabId, patch) => {
				patched.push(patch);
				const i = tabs.findIndex((t) => t.tabId === tabId);
				if (i < 0) return undefined;
				tabs[i] = { ...tabs[i]!, ...patch } as TabRecord;
				return tabs[i];
			},
			currentWindowId: async () => opts.selfId,
			ownSessionId: opts.ownSessionId,
			excludedByRow: () => false,
		};
	}
	test("④E 已是 PM执行 /role pm → 幂等成功（不落 demote/自改禁令报错）", async () => {
		const deps = makeDeps2({ tabs: [rec({ windowId: "@1", label: "self", project: "/p", role: "pm", sessionId: "sess-pm-idem" })], selfId: "@1", ownSessionId: "sess-pm-idem" });
		const out = await setTabRole(deps, "T1", "pm", "agent:tab_role");
		assert.equal(out.ok, true, "幂等成功（修复前：takeover→demote 自己命中禁令报错）");
		assert.equal(out.level, "info");
		assert.match(out.message, /已是 PM/);
		assert.equal(deps.patched.length, 0, "零写入（幂等 no-op）");
	});
	test("④E' worker 升 pm（本会话）仍走正常写点（升格方向不受幂等影响）", async () => {
		const deps = makeDeps2({ tabs: [rec({ windowId: "@1", label: "self", project: "/p", role: "worker", sessionId: "sess-pm-up" })], selfId: "@1", ownSessionId: "sess-pm-up" });
		const out = await setTabRole(deps, "T1", "pm", "agent:tab_role");
		assert.equal(out.ok, true, "升格放行");
		assert.doesNotMatch(out.message, /已是 PM/);
		assert.equal(deps.patched.length, 1, "实际写入发生");
	});
});
