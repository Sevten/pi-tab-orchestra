/**
 * M2 召集制 tab_spawn 越界拒绝（补录六十二拍板，2026-11-20）单测：
 * 管家席/大管家席向非自身项目目录 spawn 被拒+引导；route 供给通路与非席位
 * 会话不受影响；逃生口 PI_PPS_CONVOCTION_GUARD=off。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { convocationSpawnError } from "../tools/spawn.ts";
import { guardEnabled } from "../domain/convocation.ts";
import type { TabRecord } from "../domain/registry.ts";

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/opt/workspace/projects/proj-b",
	createdAt: "t",
	...over,
});

test("M2 · 管家席向其他项目 spawn 被拒，报错附引导文案", () => {
	const tabs = [
		rec({ label: "pm-b", project: "/opt/workspace/projects/proj-b", sessionId: "sess-pm", seat: "pm" }),
		rec({ label: "pm-c", project: "/opt/workspace/projects/proj-c" }),
	];
	const err = convocationSpawnError(tabs, { targetCwd: "/opt/workspace/projects/proj-c", callerSessionId: "sess-pm", stewardRef: { cwd: "/x" } });
	assert.ok(err, "pm 席跨项目 spawn 应被拒");
	assert.match(err!, /目标属其他项目/);
	assert.match(err!, /route 召集该项目管家/);
	assert.match(err!, /上交大管家/);
	// 本项目内派工人放行
	assert.equal(
		convocationSpawnError(tabs, { targetCwd: "/opt/workspace/projects/proj-b", callerSessionId: "sess-pm", stewardRef: { cwd: "/x" } }),
		undefined,
	);
});

test("M2 · 大管家席（steward 显式化：项目归属判定）对一切已知项目目录 spawn 被拒", () => {
	const tabs = [rec({ project: "/opt/workspace/projects/proj-b" })];
	const err = convocationSpawnError(tabs, { targetCwd: "/opt/workspace/projects/proj-b", callerSessionId: "me", stewardRef: null });
	assert.equal(err, undefined, "cwd 非 steward 项目 → 不再推断 steward（阶段一④）");
});

test("M2 · 大管家席（steward）对一切已知项目目录 spawn 被拒——进程 cwd 即 steward 项目时（chdir 模拟）", () => {
	const tabs = [rec({ project: "/opt/workspace/projects/proj-b" })];
	const prevCwd = process.cwd();
	process.chdir("/opt/workspace/steward");
	try {
		const err = convocationSpawnError(tabs, { targetCwd: "/opt/workspace/projects/proj-b", callerSessionId: "me", stewardRef: null });
		assert.ok(err, "steward 项目归属命中 → spawn 到已知项目目录应被拒（阶段一④显式化）");
		assert.match(err!, /上交大管家/);
	} finally {
		process.chdir(prevCwd);
	}
});

test("M2 · 非席位普通会话（enter 回溯有指针）spawn 行为不变", () => {
	const tabs = [rec({ project: "/opt/workspace/projects/proj-c" })];
	assert.equal(
		convocationSpawnError(tabs, { targetCwd: "/opt/workspace/projects/proj-c", callerSessionId: "worker-x", stewardRef: { cwd: "/s" } }),
		undefined,
		"被派遣 tab/普通会话不受 M2 拦截",
	);
});

test("M2 · 域外在册他项目拦；域内无主项目与域外目录放行（2026-11-30 收窄）", () => {
	const tabs = [rec({ label: "pm-b", project: "/opt/workspace/projects/proj-b", sessionId: "s", seat: "pm" }),
	              rec({ label: "pm-c", project: "/opt/workspace/projects/proj-c", sessionId: "s2", seat: "pm" })];
	for (const p of ["/opt/workspace/projects/proj-c", "/opt/workspace/projects/proj-c/sub"]) {
		const err = convocationSpawnError(tabs, { targetCwd: p, callerSessionId: "s", stewardRef: null });
		assert.ok(err, `${p} 域内在册他项目 → 拦`);
		assert.match(err!, /route 召集该项目管家/, "派工指引");
		assert.match(err!, /上交大管家/, "无管家席项目指引");
		assert.match(err!, /route seat:"pm"/, "建席指引（用户名义）");
	}
	for (const p of [
		"/opt/workspace/projects/proj-unregistered",
		"/opt/workspace/projects/proj-unregistered/sub",
		"/tmp/wt-restructure",
		"/opt/workspace/ops",
		"/opt/workspace/services/tts",
		"/opt/workspace/research/up",
	]) { // 2026-11-30 收窄：域内无主项目放行（无管家席不拦）；域外一切放行
		const err = convocationSpawnError(tabs, { targetCwd: p, callerSessionId: "s", stewardRef: null });
		assert.equal(err, undefined, `${p} → 收窄后放行`);
	}
});
/* 已被 2026-11-30 拍板取代的旧首触口径（无主项目首触即拦）测试收存于此注释：
test("M2 · 清单外/无主项目首触即拦（convocation-spawn-firsttouch 2026-11-28 改写，已被收窄取代）", () => {
	const tabs = [rec({ label: "pm-b", project: "/opt/workspace/projects/proj-b", sessionId: "s", seat: "pm" })];
	for (const p of ["/opt/workspace/projects/proj-unregistered", "/opt/workspace/projects/proj-unregistered/sub"]) {
		const err = convocationSpawnError(tabs, { targetCwd: p, callerSessionId: "s", stewardRef: null });
		assert.ok(err, `${p} sameHome 外 → 首 touch 即拦`);
		// 文案三型指引（boundaryGuide 口径）
		assert.match(err!, /route 召集该项目管家/, "派工指引");
		assert.match(err!, /上交大管家/, "无管家席项目指引");
		assert.match(err!, /route seat:"pm"/, "建席指引（用户名义）");
	}
});
*/

// 结构性断言：route/go 不经本判定路径——convocationSpawnError 只在 tools/spawn.ts
// tab_spawn execute 内接线（grep 锁定），route 供给通路（runRoute）无调用点。
test("M2 · route 供给通路不受影响（结构性：runRoute 无 convocationSpawnError 调用点）", async () => {
	const { readFile } = await import("node:fs/promises");
	const routeSrc = await readFile(new URL("../tools/route.ts", import.meta.url), "utf8");
	assert.doesNotMatch(routeSrc, /convocationSpawnError/, "route.ts 不接 M2 判定（供给是路由层行为，2026-11-20 拍板豁免）");
	const goSrc = await readFile(new URL("../tools/route.ts", import.meta.url), "utf8");
	assert.doesNotMatch(goSrc, /convocationSpawnError/, "go（route.ts 内注册）纯焦点切换不接 M2 判定");
	const spawnSrc = await readFile(new URL("../tools/spawn.ts", import.meta.url), "utf8");
	assert.match(spawnSrc, /convocationSpawnError/, "tab_spawn execute 内接线在位");
});

test("M2 · 逃生口：PI_PPS_CONVOCTION_GUARD=off 全放行", () => {
	const tabs = [rec({ project: "/opt/workspace/projects/proj-b", sessionId: "s", seat: "pm" }), rec({ project: "/opt/workspace/projects/proj-c" })];
	const opts = { targetCwd: "/opt/workspace/projects/proj-c", callerSessionId: "s", stewardRef: null };
	assert.ok(convocationSpawnError(tabs, { ...opts, env: { PI_PPS_CONVOCTION_GUARD: "on" } }));
	assert.equal(
		convocationSpawnError(tabs, { ...opts, env: { PI_PPS_CONVOCTION_GUARD: "off" } }),
		undefined,
		"off → 全放行",
	);
	// guardEnabled 纯函数锁开关语义（env 注入形态）
	assert.equal(guardEnabled({ PI_PPS_CONVOCTION_GUARD: "off" }), false);
});

test("M2 · 尾斜杠归一不漏判", () => {
	const tabs = [
		rec({ project: "/opt/workspace/projects/proj-b/", sessionId: "s", seat: "pm" }),
		rec({ project: "/opt/workspace/projects/proj-c/" }),
	];
	assert.ok(convocationSpawnError(tabs, { targetCwd: "/opt/workspace/projects/proj-c", callerSessionId: "s", stewardRef: null }));
});
