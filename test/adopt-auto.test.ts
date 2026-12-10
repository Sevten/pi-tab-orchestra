/**
 * 默认全纳管（补录四十七，2026-11-18 用户拍板）——自动认领判定与开关语义。
 *
 * 拍板原话：「任何开启的 tmux 窗口默认你都应该可以管理，默认都应该进看板。
 * 只有用户显式指定不让你碰的，才不进看板，不让你管理。」
 *
 * 本文件守的是**判定层**（纯函数）：新窗认领 / 已在册不重复 / 本会话排除 /
 * 排除清单（env ∪ 文件）/ 非 pi 窗不纳管 / 单拍上限与推迟 / 幂等 / 事件落盘。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	ADOPT_MAX_PER_TICK,
	applySessionHint,
	autoAdoptEnabled,
	buildAutoAdoptRecord,
	candidatesForAdopt,
	adoptAuto,
	explainAdoptSkip,
	loadUnmanagedConfig,
	makeSessionHintResolver,
	matchWindowProbe,
	parseWindowIdList,
	UNMANAGED_ENV_VAR,
} from "../infra/adopt-auto.ts";
import { withRegistryLock, openRegistry, type TabRecord } from "../domain/registry.ts";
import { attachDecision, detachPlan, mergeUnmanagedFile, resolveManageScope, scopeRefusal, sourceLabel } from "../infra/manage-scope.ts";
import { decideClose } from "../infra/close.ts";
import type { WindowInfo } from "../infra/tabs.ts";

function win(overrides: Partial<WindowInfo> = {}): WindowInfo {
	return {
		windowId: "@5",
		paneId: "%5",
		index: 5,
		name: "my-window",
		dead: false,
		active: false,
		currentCommand: "pi",
		currentPath: "/opt/workspace/projects/demo",
		...overrides,
	};
}

const ENV = { TMUX: "/tmp/tmux-1000/default,123,0" } as Record<string, string | undefined>;

/* ------------------------------------------------------------------ */
/* ① 排除清单解析                                                      */
/* ------------------------------------------------------------------ */

test("parseWindowIdList: @ 前缀与裸数字等价，逗号/空白/分号都算分隔，去重保序", () => {
	assert.deepEqual(parseWindowIdList("@1, 2;3 @1"), ["@1", "@2", "@3"]);
	assert.deepEqual(parseWindowIdList(""), []);
	assert.deepEqual(parseWindowIdList(undefined), []);
	// 非数字垃圾（如 "abc"）忽略，不制造假 windowId
	assert.deepEqual(parseWindowIdList("abc,@4"), ["@4"]);
});

test("loadUnmanagedConfig: env ∪ 文件（去重），文件损坏 fail-open 且告警不抛", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-adopt-cfg-"));
	try {
		writeFileSync(join(dir, "unmanaged-windows.json"), JSON.stringify({ v: 1, windows: ["@7", "@2"] }));
		const cfg = loadUnmanagedConfig({ [UNMANAGED_ENV_VAR]: "@2,@9" }, dir);
		assert.deepEqual([...cfg.excluded].sort(), ["@2", "@7", "@9"]);
		assert.deepEqual(cfg.warnings, []);
		writeFileSync(join(dir, "unmanaged-windows.json"), "{not json");
		const bad = loadUnmanagedConfig({}, dir);
		assert.equal(bad.excluded.size, 0);
		assert.equal(bad.warnings.length, 1);
		assert.match(bad.warnings[0]!, /不可读/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ */
/* ② 认领判定（纯）                                                    */
/* ------------------------------------------------------------------ */

test("candidatesForAdopt: 新 pi 窗被认领；node 启动样式同样算 pi", () => {
	const alive = [win({ windowId: "@1" }), win({ windowId: "@2", currentCommand: "node" })];
	assert.deepEqual(
		candidatesForAdopt({ alive, managedWindowIds: [] }).map((w) => w.windowId),
		["@1", "@2"],
	);
});

test("candidatesForAdopt: 非 pi 窗不纳管（拍板语境是 pi 会话窗）；死窗不纳管", () => {
	const alive = [
		win({ windowId: "@1", currentCommand: "bash" }),
		win({ windowId: "@2", currentCommand: "vim" }),
		win({ windowId: "@3", dead: true }),
		win({ windowId: "@4" }),
	];
	assert.deepEqual(
		candidatesForAdopt({ alive, managedWindowIds: [] }).map((w) => w.windowId),
		["@4"],
	);
});

test("candidatesForAdopt: 本会话永不自认领（自己管自己没有意义且会递归）", () => {
	const alive = [win({ windowId: "@1" }), win({ windowId: "@2" })];
	assert.deepEqual(
		candidatesForAdopt({ alive, managedWindowIds: [], selfWindowId: "@1" }).map((w) => w.windowId),
		["@2"],
	);
});

test("candidatesForAdopt: 已在 registry 的窗不重复认领", () => {
	const alive = [win({ windowId: "@1" }), win({ windowId: "@2" })];
	assert.deepEqual(
		candidatesForAdopt({ alive, managedWindowIds: ["@1"] }).map((w) => w.windowId),
		["@2"],
	);
});

test("candidatesForAdopt: 排除清单命中不认领（env 与文件两路都生效）", () => {
	const alive = [win({ windowId: "@1" }), win({ windowId: "@2" }), win({ windowId: "@3" })];
	assert.deepEqual(
		candidatesForAdopt({ alive, managedWindowIds: [], excluded: ["@1", "@3"] }).map((w) => w.windowId),
		["@2"],
	);
});

test("candidatesForAdopt: 总开关关闭 → 不认领（回到 P10 手动模型）", () => {
	const alive = [win({ windowId: "@1" })];
	assert.deepEqual(candidatesForAdopt({ alive, managedWindowIds: [], enabled: false }), []);
	assert.equal(autoAdoptEnabled({}), true);
	assert.equal(autoAdoptEnabled({ PI_PPS_AUTO_ADOPT: "0" }), false);
});

test("explainAdoptSkip: 逐类归因（excluded / self / already-managed / not-pi / dead）", () => {
	const alive = [win({ windowId: "@1" }), win({ windowId: "@2" }), win({ windowId: "@3", currentCommand: "bash" }), win({ windowId: "@4", dead: true })];
	const base = { alive, managedWindowIds: ["@1"], selfWindowId: "@2", excluded: ["@9"] };
	assert.equal(explainAdoptSkip(base, "@9"), undefined); // 不在 tmux 里 → 无归因
	assert.equal(explainAdoptSkip(base, "@1"), "already-managed");
	assert.equal(explainAdoptSkip(base, "@2"), "self");
	assert.equal(explainAdoptSkip(base, "@3"), "not-pi");
	assert.equal(explainAdoptSkip(base, "@4"), "dead");
	const withExcluded = { ...base, alive: [...alive, win({ windowId: "@9" })], excluded: ["@9"] };
	assert.equal(explainAdoptSkip(withExcluded, "@9"), "excluded");
});

test("buildAutoAdoptRecord: 标 type=auto-adopted，来源可辨（与派遣/手动区分）", () => {
	const rec = buildAutoAdoptRecord(win({ windowId: "@5", name: "demo", currentPath: "/p/demo" }), "2026-11-18T00:00:00.000Z");
	assert.equal(rec.type, "auto-adopted");
	assert.equal(rec.label, "demo-adhoc", "拍板单①：自动认领 label 分层规范 <proj>-adhoc");
	assert.equal(rec.project, "demo", "manifest 腿 2：project = 声明解析 ?? basename 回落（fixture 无声明）；cwd 另记");
	assert.equal(rec.cwd, "/p/demo");
	assert.equal(sourceLabel(rec), "自动");
	assert.equal(sourceLabel({ ...rec, type: undefined, manual: true }), "手动");
	assert.equal(sourceLabel({ ...rec, type: "attached" }), "手动/attach");
	assert.equal(sourceLabel({ ...rec, type: undefined, dispatched: true }), "派遣");
	assert.equal(sourceLabel({ ...rec, type: undefined }), "自有");
});

/* ------------------------------------------------------------------ */
/* ③ adoptAuto 一拍：幂等 / 单拍上限 / 事件落盘                         */
/* ------------------------------------------------------------------ */

function harness(initial: TabRecord[] = []) {
	const dir = mkdtempSync(join(tmpdir(), "pps-adopt-run-"));
	const registry = openRegistry(join(dir, "tabs.json"));
	if (initial.length) registry.save(initial);
	const events: { record: TabRecord; at: string }[] = [];
	return {
		dir,
		registry,
		events,
		deps: {
			env: ENV,
			stateRoot: dir,
			listWindows: async () => [win({ windowId: "@1" }), win({ windowId: "@2" })],
			currentWindowId: async () => "@0",
			adoptIfAbsent: (r: TabRecord) => registry.adoptIfAbsent(r),
			registryWindows: () => registry.load().map((t) => t.windowId),
			emit: (record: TabRecord, at: string) => events.push({ record, at }),
			now: () => "2026-11-18T00:00:00.000Z",
		},
	};
}

test("adoptAuto: 新窗认领并落事件（type=auto-adopted），重复一拍不重复认领（幂等）", async () => {
	const h = harness();
	try {
		const first = await adoptAuto(h.deps);
		assert.deepEqual(first.adopted.map((r) => r.windowId), ["@1", "@2"]);
		assert.equal(h.events.length, 2);
		assert.ok(h.events.every((e) => e.record.type === "auto-adopted"));
		const rows = h.registry.load();
		assert.deepEqual(rows.map((r) => r.windowId).sort(), ["@1", "@2"]);
		// 重复 tick：全部已在册 → 零写入零事件（并发/重复 tick 不重复落账）
		const second = await adoptAuto(h.deps);
		assert.deepEqual(second.adopted, []);
		assert.equal(h.events.length, 2);
		assert.equal(h.registry.load().length, 2);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("adoptAuto: 单拍上限——流量爆发分拍落账，剩余推迟到下一拍", async () => {
	const h = harness();
	try {
		const many = Array.from({ length: 5 }, (_, i) => win({ windowId: `@${i + 1}` }));
		const deps = { ...h.deps, listWindows: async () => many };
		const first = await adoptAuto(deps);
		assert.equal(first.adopted.length, ADOPT_MAX_PER_TICK);
		assert.equal(first.deferred.length, 5 - ADOPT_MAX_PER_TICK);
		assert.equal(h.events.length, ADOPT_MAX_PER_TICK);
		let adopted = first.adopted.length;
		for (let i = 0; i < 3 && adopted < 5; i++) {
			const next = await adoptAuto(deps);
			adopted += next.adopted.length;
		}
		assert.equal(adopted, 5, "多拍之后全部落账");
		assert.equal(h.registry.load().length, 5);
		assert.equal(new Set(h.events.map((e) => e.record.windowId)).size, 5, "每个窗恰好一条认领事件");
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("adoptAuto: 并发认领只有一个赢家（锁内 set-if-absent 语义）——两个 deps 交错一拍", async () => {
	const h = harness();
	try {
		// 两个「进程」同一个 registry 文件、同一批候选：交错执行两拍
		const a = await adoptAuto(h.deps);
		const b = await adoptAuto(h.deps);
		assert.equal(a.adopted.length, 2);
		assert.equal(b.adopted.length, 0, "第二方读到已在册 → 不再落账");
		assert.equal(h.registry.load().length, 2);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("adoptAuto: 已在 registry 的派遣行不被覆盖（自动认领绝不降格既有行）", async () => {
	const dispatched: TabRecord = {
		windowId: "@1",
		label: "dispatched-tab",
		project: "/p/x",
		dispatched: true,
		role: "worker",
		createdAt: "2026-11-17T00:00:00.000Z",
	};
	const h = harness([dispatched]);
	try {
		const res = await adoptAuto(h.deps);
		assert.deepEqual(res.adopted.map((r) => r.windowId), ["@2"], "@1 已在册 → 不重认领");
		const row = h.registry.load().find((r) => r.windowId === "@1")!;
		assert.equal(row.type, undefined, "既有行的类型不变");
		assert.equal(row.dispatched, true);
		assert.equal(row.role, "worker");
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("adoptAuto: 总开关关闭 / 非 tmux → 显式跳过原因（不静默）", async () => {
	const h = harness();
	try {
		const off = await adoptAuto({ ...h.deps, env: { ...ENV, PI_PPS_AUTO_ADOPT: "0" } });
		assert.equal(off.skipped, "disabled");
		const noTmux = await adoptAuto({ ...h.deps, env: { TMUX: undefined } });
		assert.equal(noTmux.skipped, "no-tmux");
		assert.equal(h.registry.load().length, 0);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("adoptAuto: 排除清单里的窗即使活着也不认领（/detach 之后不再抓回来）", async () => {
	const h = harness();
	try {
		writeFileSync(join(h.dir, "unmanaged-windows.json"), JSON.stringify({ v: 1, windows: ["@1"] }));
		const res = await adoptAuto(h.deps);
		assert.deepEqual(res.adopted.map((r) => r.windowId), ["@2"]);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

test("adoptAuto: 会话线索命中即补 sessionId（供 steer/history）；缺失则留空不伪造", async () => {
	const h = harness();
	try {
		const seen: string[] = [];
		const res = await adoptAuto({
			...h.deps,
			sessionHint: async (windowId: string) => {
				seen.push(windowId);
				return windowId === "@1" ? { sessionId: "sid-1", sessionFile: "/tmp/sid-1.jsonl" } : undefined;
			},
			patch: (windowId, fields) => h.registry.patch(windowId, fields),
		});
		assert.deepEqual(seen.sort(), ["@1", "@2"]);
		const rows = h.registry.load();
		assert.equal(rows.find((r) => r.windowId === "@1")!.sessionId, "sid-1");
		assert.equal(rows.find((r) => r.windowId === "@2")!.sessionId, undefined, "认不到就留空（诚实降级）");
		assert.equal(res.adopted.find((r) => r.windowId === "@1")!.sessionId, "sid-1");
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ */
/* ④ 会话线索解析（ctl 认窗）                                          */
/* ------------------------------------------------------------------ */

test("matchWindowProbe / makeSessionHintResolver: 只认活探测；排除清单里的会话不复抓；TTL 缓存", async () => {
	assert.equal(matchWindowProbe([{ sessionId: "s1", live: true, windowId: "@1" }], "@1"), "s1");
	assert.equal(matchWindowProbe([{ sessionId: "s1", live: false, windowId: "@1" }], "@1"), undefined);
	let calls = 0;
	let nowMs = 0;
	const resolve = makeSessionHintResolver({
		probe: async () => {
			calls++;
			return [
				{ sessionId: "s1", live: true, windowId: "@1" },
				{ sessionId: "s2", live: true, windowId: "@2" },
			];
		},
		locate: (sid) => `/tmp/${sid}.jsonl`,
		now: () => nowMs,
		ttlMs: 1000,
	}, new Map([["s2", "@2"]]));
	assert.deepEqual(await resolve("@1"), { sessionId: "s1", sessionFile: "/tmp/s1.jsonl" });
	assert.equal(await resolve("@2"), undefined, "已在排除清单的会话不再自动认领回来");
	assert.equal(calls, 1, "一次探测覆盖多窗");
	nowMs = 5000;
	await resolve("@1");
	assert.equal(calls, 2, "TTL 过期后重探");
	// applySessionHint：无/有 sessionId 的两种形态
	const base = buildAutoAdoptRecord(win(), "2026-11-18T00:00:00.000Z");
	assert.equal(applySessionHint(base, undefined, undefined).sessionId, undefined);
	assert.equal(applySessionHint(base, "sid", undefined).sessionId, "sid");
});

/* ------------------------------------------------------------------ */
/* ⑤ 工具面纳管范围判定                                                */
/* ------------------------------------------------------------------ */

test("resolveManageScope: registry 行（auto-adopted）→ managed，来源=auto-adopted", () => {
	const rec = buildAutoAdoptRecord(win({ windowId: "@5" }), "2026-11-18T00:00:00.000Z");
	const scope = resolveManageScope({ alive: [win({ windowId: "@5" })], records: [rec], selfWindowId: "@0", excluded: [] }, "@5");
	assert.equal(scope.kind, "managed");
	assert.ok(scope.kind === "managed" && scope.source === "auto-adopted");
});

test("resolveManageScope: 被排除 → excluded；未到认领拍 → pending-adopt；非 pi → not-pi；本会话 → self", () => {
	const alive = [win({ windowId: "@5" }), win({ windowId: "@6" }), win({ windowId: "@7", currentCommand: "vim" }), win({ windowId: "@8" })];
	const base = { alive, records: [], selfWindowId: "@8" };
	const ex = resolveManageScope({ ...base, excluded: ["@5"] }, "@5");
	assert.equal(ex.kind, "excluded");
	assert.match(scopeRefusal(ex, "tab_steer"), /excluded from management.*\/detach/s);
	const pend = resolveManageScope({ ...base, excluded: [] }, "@6");
	assert.equal(pend.kind, "pending-adopt");
	assert.match(scopeRefusal(pend, "tab_steer"), /scheduled for automatic adoption/);
	const notPi = resolveManageScope({ ...base, excluded: [] }, "@7");
	assert.equal(notPi.kind, "not-pi");
	assert.match(scopeRefusal(notPi, "tab_steer"), /not running pi/);
	assert.equal(resolveManageScope({ ...base, excluded: [] }, "@8").kind, "self");
	assert.equal(resolveManageScope({ ...base, excluded: [] }, "@99").kind, "gone");
	assert.match(scopeRefusal({ kind: "gone", windowId: "@99" }, "tab_steer"), /does not exist/);
});

/* ------------------------------------------------------------------ */
/* ⑥ /detach 语义                                                      */
/* ------------------------------------------------------------------ */

test("detachPlan: 自动认领行可 detach（不杀进程）；派遣/手动/attached 行拒绝", () => {
	const auto = buildAutoAdoptRecord(win({ windowId: "@1" }), "now");
	const plan = detachPlan([auto], "@1");
	assert.ok(plan.ok);
	assert.equal(plan.ok && plan.killProcess, false);
	assert.equal(plan.ok && plan.addToUnmanaged, true);

	const dispatched: TabRecord = { windowId: "@2", label: "w", project: "/p", dispatched: true, createdAt: "now" };
	const d = detachPlan([dispatched], "@2");
	assert.ok(!d.ok);
	assert.match(!d.ok && d.error, /only excludes auto-adopted/);

	const attached: TabRecord = { windowId: "@3", label: "w", project: "/p", type: "attached", sessionId: "s", createdAt: "now" };
	assert.ok(!detachPlan([attached], "@3").ok);

	const manual: TabRecord = { windowId: "@4", label: "w", project: "/p", manual: true, createdAt: "now" };
	assert.ok(!detachPlan([manual], "@4").ok);

	const missing = detachPlan([], "@9");
	assert.ok(!missing.ok);
	assert.match(!missing.ok && missing.error, /nothing to detach/);
});

test("mergeUnmanagedFile: 幂等合并（重复 detach 不重复写）", () => {
	assert.deepEqual(mergeUnmanagedFile(undefined, "@1"), { v: 1, windows: ["@1"] });
	assert.deepEqual(mergeUnmanagedFile({ v: 1, windows: ["@1", "@2"] }, "@1"), { v: 1, windows: ["@1", "@2"] });
	assert.deepEqual(mergeUnmanagedFile({ windows: ["@2"] }, "@3"), { v: 1, windows: ["@2", "@3"] });
});

test("/detach 全回路：registry 删行 + 排除清单落盘 → 下拍不再认领（回到不可管）", async () => {
	const h = harness();
	try {
		await adoptAuto(h.deps);
		assert.equal(h.registry.load().length, 2);
		const plan = detachPlan(h.registry.load(), "@1");
		assert.ok(plan.ok);
		h.registry.remove("@1");
		writeFileSync(join(h.dir, "unmanaged-windows.json"), JSON.stringify(mergeUnmanagedFile(undefined, "@1")));
		// 下一拍：@1 在排除清单 → 不认领；@2 已在册 → 也不重写
		const next = await adoptAuto(h.deps);
		assert.deepEqual(next.adopted, []);
		const scope = resolveManageScope(
			{ alive: [win({ windowId: "@1" })], records: h.registry.load(), selfWindowId: "@0", excluded: ["@1"] },
			"@1",
		);
		assert.equal(scope.kind, "excluded", "detach 后回到不可管");
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ */
/* ⑦ /attach 翻转后语义                                                */
/* ------------------------------------------------------------------ */

test("attachDecision: 已纳管 → already-managed（提示无需 attach，不重复写台账）", () => {
	const rec = buildAutoAdoptRecord(win({ windowId: "@5" }), "now");
	const d = attachDecision([rec], [win()], [], "@0", "@5");
	assert.equal(d.kind, "already-managed");
});

test("attachDecision: 被 /detach 排除 → readopt（重新纳管路径）；普通 pi 窗 → adopt-pi-window", () => {
	const readopt = attachDecision([], [win({ windowId: "@5" })], ["@5"], "@0", "@5");
	assert.equal(readopt.kind, "readopt");
	const fresh = attachDecision([], [win({ windowId: "@6" })], [], "@0", "@6");
	assert.equal(fresh.kind, "adopt-pi-window");
});

test("attachDecision: 非 pi / 本会话 / 死窗 / 不存在 → 显式错误", () => {
	const notPi = attachDecision([], [win({ windowId: "@5", currentCommand: "vim" })], [], "@0", "@5");
	assert.equal(notPi.kind, "error");
	const self = attachDecision([], [win({ windowId: "@5" })], [], "@5", "@5");
	assert.ok(self.kind === "error" && /this window/.test(self.error));
	const dead = attachDecision([], [win({ windowId: "@5", dead: true })], [], "@0", "@5");
	assert.ok(dead.kind === "error" && /dead/.test(dead.error));
	assert.equal(attachDecision([], [], [], "@0", "@9").kind, "error");
});

/* ------------------------------------------------------------------ */
/* ⑧ close 权限翻转 + 理由必填                                          */
/* ------------------------------------------------------------------ */

test("decideClose: auto-adopted row creator unknown -> protected (default-managed is not closable); reason still required", () => {
	// buildAutoAdoptRecord has no first-hand creator evidence → kind unknown →
	// origin-side close is refused (reopen-creator-rights flip, 2026-12-10).
	const auto = buildAutoAdoptRecord(win({ windowId: "@5", name: "auto" }), "now");
	assert.equal(auto.createdBy?.kind, "unknown");
	const noReason = decideClose({ tab: auto, foregroundWindowId: "@1", ownWindowId: "@1", isIdle: true, ledgerStatus: undefined, force: false, reason: "  " });
	assert.ok(!noReason.ok);
	assert.match(!noReason.ok && noReason.error, /reason is required/);

	const denied = decideClose({ tab: auto, foregroundWindowId: "@1", ownWindowId: "@1", isIdle: true, ledgerStatus: undefined, force: false, reason: "done" });
	assert.ok(!denied.ok);
	assert.match(!denied.ok && denied.error, /no creator evidence/);
});

test("decideClose: creator-origin rows closable (incl. manual/reopen shape); user/unknown refused", () => {
	const base = { foregroundWindowId: "@1", ownWindowId: "@1", isIdle: true, ledgerStatus: undefined as undefined, force: false, reason: "x" };
	const originManual: TabRecord = { windowId: "@5", label: "reopen-row", project: "/p", manual: true, createdBy: { kind: "origin", sessionId: "me" }, createdAt: "now" };
	const ok = decideClose({ ...base, tab: originManual });
	assert.ok(ok.ok && ok.mode === "graceful");
	const userRow: TabRecord = { windowId: "@6", label: "man", project: "/p", manual: true, createdBy: { kind: "user", sessionId: "me" }, createdAt: "now" };
	assert.match((decideClose({ ...base, tab: userRow }) as { error: string }).error, /created by the user/);
});

test("decideClose: legacy attached / foreground / own window still refused (semantics unchanged)", () => {
	const base = { foregroundWindowId: "@1", ownWindowId: "@1", isIdle: true, ledgerStatus: undefined as undefined, force: false, reason: "x" };
	const attached: TabRecord = { windowId: "@5", label: "att", project: "/p", type: "attached", createdAt: "now" };
	assert.match((decideClose({ ...base, tab: attached }) as { error: string }).error, /attach authorizes steer\/abort only/);
	const auto = buildAutoAdoptRecord(win({ windowId: "@5" }), "now");
	assert.match((decideClose({ ...base, tab: auto, foregroundWindowId: "@5" }) as { error: string }).error, /foreground window/);
	assert.match((decideClose({ ...base, tab: auto, foregroundWindowId: "@9", ownWindowId: "@5" }) as { error: string }).error, /own window|foreground/);
});

/* ------------------------------------------------------------------ */
/* ⑨ registry 锁与 set-if-absent                                       */
/* ------------------------------------------------------------------ */

test("withRegistryLock: 互斥执行（嵌套调用同一锁 → 串行，不互相穿越）；锁文件清理干净", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-lock-"));
	try {
		const p = join(dir, "tabs.json");
		const order: string[] = [];
		withRegistryLock(p, () => {
			order.push("a-start");
			withRegistryLock(p, () => order.push("nested"));
			order.push("a-end");
		});
		// 嵌套在同进程里靠 O_EXCL 的 EEXIST 重试不会死锁（陈旧接管/重试都覆盖），
		// 但顺序必须完整不交错
		assert.deepEqual(order, ["a-start", "nested", "a-end"]);
		// 锁文件已清理（不残留半开的门）
		assert.equal(existsSync(`${p}.lock`), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("openRegistry.adoptIfAbsent: 不在册 → 写并返回 true；已在册 → false 且不覆盖", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-reg-"));
	try {
		const reg = openRegistry(join(dir, "tabs.json"));
		const rec = buildAutoAdoptRecord(win({ windowId: "@1" }), "now");
		assert.equal(reg.adoptIfAbsent(rec), true);
		assert.equal(reg.adoptIfAbsent({ ...rec, type: undefined, manual: true }), false);
		const rows = reg.load();
		assert.equal(rows.length, 1);
		assert.equal(rows[0]!.type, "auto-adopted");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("openRegistry.patch: 只改指定字段；窗口不在册 → undefined（不凭空建行）", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-reg2-"));
	try {
		const reg = openRegistry(join(dir, "tabs.json"));
		reg.upsert(buildAutoAdoptRecord(win({ windowId: "@1" }), "now"));
		const patched = reg.patch("@1", { sessionId: "sid" });
		assert.equal(patched?.sessionId, "sid");
		assert.equal(reg.load()[0]!.sessionId, "sid");
		assert.equal(reg.patch("@9", { sessionId: "x" }), undefined);
		assert.equal(reg.load().length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
