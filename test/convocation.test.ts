/**
 * 召集制机械面（补录六十二拍板，2026-11-20）共享判定层单测：
 * - 席位判定口径（registry 席位标记优先 + enter 回溯 steward 兜底）
 * - M1/M2 越界判定（registry 项目清单拦截面；ops/services/research 天然不拦）
 * - M3 传声筒计数（信息层；机械动作不计、穿插结算、一次性提示）
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	boundaryGuide,
	callerSeat,
	convocationToolError,
	guardEnabled,
	isForeignProject,
	MegaphoneCounter,
	megaphoneHint,
	MEGAPHONE_ROUND_THRESHOLD,
	sameProject,
	sameHome,
	sessionHomeProject,
	stewardBlockedTarget,
	knownProjects,
} from "../domain/convocation.ts";
import type { TabRecord } from "../domain/registry.ts";

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/opt/workspace/projects/proj-b",
	createdAt: "t",
	...over,
});

test("convocation · sameHome 同家判定（缺陷①）：root/code 互认同家，真他项目不认", () => {
	assert.equal(sameHome("/p/r", "/p/r/code"), true);
	assert.equal(sameHome("/p/r/code", "/p/r"), true);
	assert.equal(sameHome("/p/r/", "/p/r/code/"), true);
	assert.equal(sameHome("/p/r", "/p/r"), true);
	assert.equal(sameHome("/p/r", "/p/rx"), false, "前缀非目录边界不算同家");
	assert.equal(sameHome("/p/r", "/p/other/code"), false);
});

test("convocation · 缺陷①：root 席 spawn/读写 code 子目录放行，反向亦然，真他项目仍拦", () => {
	const tabs = [rec({ project: "/p/r" }), rec({ project: "/p/r/code" }), rec({ project: "/opt/workspace/projects/proj-c" })];
	const rootSeat: ReturnType<typeof callerSeat> = { kind: "pm", project: "/p/r" };
	const codeSeat: ReturnType<typeof callerSeat> = { kind: "pm", project: "/p/r/code" };
	assert.equal(isForeignProject(tabs, rootSeat, "/p/r/code"), false);
	assert.equal(isForeignProject(tabs, rootSeat, "/p/r/code/sub/file.ts"), false);
	assert.equal(isForeignProject(tabs, codeSeat, "/p/r"), false);
	assert.equal(isForeignProject(tabs, codeSeat, "/opt/workspace/projects/proj-c"), true, "真他项目仍拦");
	assert.equal(stewardBlockedTarget(tabs, "/p/r", "/p/r/code"), false);
	// M1 文件/命令子串：同家子目录放行、真外国拦
	const tabs2 = [rec({ project: "/p/r/code" }), rec({ project: "/opt/workspace/projects/proj-c" })];
	assert.equal(
		convocationToolError(tabs2, { toolName: "read", input: { path: "/p/r/x.ts" }, seatProject: "/p/r/code" }),
		undefined,
		"M1 read 同家父项目放行",
	);
	assert.ok(
		convocationToolError(tabs2, { toolName: "read", input: { path: "/opt/workspace/projects/proj-c/x.ts" }, seatProject: "/p/r/code" }),
		"M1 read 真外国拦",
	);
	assert.equal(
		convocationToolError(tabs2, { toolName: "bash", input: { command: "ls /p/r" }, seatProject: "/p/r/code" }),
		undefined,
		"M1 bash 子串同家放行",
	);
	assert.ok(
		convocationToolError(tabs2, { toolName: "bash", input: { command: "ls /opt/workspace/projects/proj-c" }, seatProject: "/p/r/code" }),
		"M1 bash 子串真外国拦",
	);
});

test("convocation · 席位判定：registry 席位记录优先——命中活席记录即该项目席", () => {
	// 显式 pm 席
	const pm = rec({ label: "pm-b", project: "/opt/workspace/projects/proj-b", sessionId: "sess-pm", seat: "pm" });
	assert.deepEqual(callerSeat([pm], { callerSessionId: "sess-pm", stewardRef: null }), {
		kind: "pm",
		project: "/opt/workspace/projects/proj-b",
	});
	// sessionFile uuid 段匹配（callerIsProjectPm 同款）
	const worker = rec({ label: "w", project: "/opt/workspace/projects/proj-b", sessionFile: "/x/2026_abc-sess-9.jsonl", seat: "worker" });
	assert.deepEqual(callerSeat([worker], { callerSessionId: "sess-9", stewardRef: { cwd: "/steward" } }), {
		kind: "worker",
		project: "/opt/workspace/projects/proj-b",
	});
	// released 记录不算活席 → 不命中
	const released = rec({ sessionId: "sess-x", releasedAt: "t", seat: "pm" });
	assert.equal(sessionHomeProject([released], "sess-x"), undefined);
	// 钉座 pm（无显式）也是 pm 席
	const pinned = rec({ project: "/opt/workspace/projects/proj-c", sessionId: "s2", seat: "pm" });
	assert.equal(callerSeat([pinned], { callerSessionId: "s2", stewardRef: null }).kind, "pm");
});

test("convocation · 席位判定：steward 显式化（阶段一④）——无席不再推断；项目归属命中才 steward", () => {
	assert.deepEqual(callerSeat([], { callerSessionId: "me", stewardRef: null }), { kind: "none" }, "stewardRef 推断已删");
	assert.deepEqual(callerSeat([], { stewardRef: { cwd: "/steward", sessionId: "st" } }), { kind: "none" });
	assert.deepEqual(callerSeat([], { callerSessionId: "me", stewardRef: null, stewardHome: "/opt/workspace/steward", cwd: "/opt/workspace/steward" }), { kind: "steward", project: "/opt/workspace/steward" });
	assert.deepEqual(callerSeat([], { stewardRef: null, stewardHome: "/opt/workspace/steward", cwd: "/opt/workspace/steward" }), { kind: "steward", project: "/opt/workspace/steward" });
});

test("convocation · M2 越界判定：本项目放行 / registry 其他项目拦截 / 清单外（ops/services/research）不拦", () => {
	const tabs = [
		rec({ project: "/opt/workspace/projects/proj-b" }),
		rec({ project: "/opt/workspace/projects/proj-c" }),
	];
	const seat: ReturnType<typeof callerSeat> = { kind: "pm", project: "/opt/workspace/projects/proj-b" };
	// 本项目 → 不拦；registry 清单只记根目录，子目录不在清单 → 不拦（教学性口径）
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/projects/proj-b"), false);
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/projects/proj-b/sub/dir"), false);
	// 尾斜杠归一
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/projects/proj-c/"), true);
	// 2026-11-30 拍板收窄：projects 域外（ops/services/research//tmp/$HOME）一律放行，
	// 域内无主（不在册/无管家席）项目同样放行——取代 convocation-spawn-firsttouch
	// 2026-11-28「无主项目首触即拦」口径
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/ops"), false);
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/services/tts"), false);
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/research/upstream"), false);
	assert.equal(isForeignProject(tabs, seat, "/tmp/wt-restructure"), false);
	// 无席位项目（steward/none）→ 不拦（M2 只对席位 spawn 拦）
	assert.equal(isForeignProject(tabs, { kind: "none" }, "/opt/workspace/projects/proj-c"), false);
});

test("convocation · M1 大管家席：一切已知项目目录零接触，自身目录放行", () => {
	const tabs = [rec({ project: "/opt/workspace/projects/proj-b" }), rec({ project: "/steward" })];
	assert.equal(stewardBlockedTarget(tabs, "/steward", "/opt/workspace/projects/proj-b"), true);
	assert.equal(stewardBlockedTarget(tabs, "/steward/", "/steward"), false);
	assert.equal(stewardBlockedTarget(tabs, "/steward", "/opt/workspace/ops"), false); // 运维域不拦
});

test("convocation · M2 越界判定（2026-11-30 收窄四态）：同家 false / 在册跨项目 true / 无主项目 false / 域外 false / 无席位 false", () => {
	const tabs = [
		rec({ project: "/opt/workspace/projects/proj-b" }),
		rec({ project: "/opt/workspace/projects/proj-c" }),
	];
	const seat: ReturnType<typeof callerSeat> = { kind: "pm", project: "/opt/workspace/projects/proj-b" };
	// ① 同项目/同家子目录 → false
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/projects/proj-b"), false);
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/projects/proj-b/sub/dir"), false);
	// ② registry 在册跨项目 → true
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/projects/proj-c/"), true);
	// ③ 2026-11-30 收窄：域内无主项目（无管家席）→ false；域外（/tmp 等）→ false
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/projects/proj-unregistered"), false);
	assert.equal(isForeignProject([], seat, "/tmp/anywhere-else"), false, "域外放行（2026-11-30 拍板）");
	// ④ 无席位项目身份（steward/none）→ false（M2 只对 PM/worker 席拦；
	// steward 席在 convocationSpawnError 内走 stewardBlockedTarget 独立分支，
	// 不经本函数；无 seat.project 即 none 同型）
	assert.equal(isForeignProject(tabs, { kind: "none" }, "/opt/workspace/projects/proj-c"), false);
	assert.equal(isForeignProject([], { kind: "none" }, "/anywhere"), false, "无 seat.project = 不拦");
});

// 尾斜杠归一由 sameProject/sameHome 独立用例覆盖；无席位 false 态见上。

test("convocation · knownProjects 去重 + 尾斜杠归一", () => {
	assert.deepEqual(knownProjects([rec({ project: "/a" }), rec({ project: "/a/" }), rec({ project: "/b" })]), ["/a", "/b"]);
});

test("convocation · sameProject 尾斜杠无关", () => {
	assert.equal(sameProject("/a/b/", "/a/b"), true);
	assert.equal(sameProject("/a/b", "/a/c"), false);
});

test("convocation · 逃生口 PI_PPS_CONVOCTION_GUARD=off", () => {
	assert.equal(guardEnabled({}), true);
	assert.equal(guardEnabled({ PI_PPS_CONVOCTION_GUARD: "off" }), false);
	assert.equal(guardEnabled({ PI_PPS_CONVOCTION_GUARD: "OFF " }), false);
	assert.equal(guardEnabled({ PI_PPS_CONVOCTION_GUARD: "on" }), true);
});

test("convocation · 引导文案含召集/上交两路", () => {
	const g = boundaryGuide("/opt/workspace/projects/proj-c");
	assert.match(g, /route 召集该项目管家/);
	assert.match(g, /上交大管家/);
	assert.match(g, /教学性反馈/);
});

/* ---------------- M3 传声筒 ---------------- */

test("convocation · M3：跨项目协作线往返 ≥3 次且窗口内有用户消息穿插触发；穿插回合不计但标记在场", () => {
	const c = new MegaphoneCounter("/opt/workspace/projects/proj-b");
	// 穿插回合：窗口重开 + 标记在场（不计回合）
	c.onTurnEnd({ userMessageInTurn: true });
	assert.equal(c.snapshot().rounds, 0);
	assert.equal(c.snapshot().sawUser, true);
	// 跨项目协作线：开线 + 此后自主协作
	c.noteDelivery("/opt/workspace/projects/proj-c", "llm-pm"); // 替用户送话 +1（开线）
	c.onTurnEnd({ userMessageInTurn: false });
	assert.equal(c.snapshot().rounds, 2);
	assert.equal(c.shouldHint(), false);
	c.onTurnEnd({ userMessageInTurn: false });
	assert.equal(c.snapshot().rounds, 3);
	assert.equal(c.shouldHint(), true, "≥3 且穿插在场 → 提示");
	// 一次性：已提示不再提示
	c.markHinted();
	assert.equal(c.shouldHint(), false);
	c.rehint();
	assert.equal(c.shouldHint(), true);
	// 换线 → 计数归 1，不在新线达阈值
	c.noteDelivery("/proj/d", "ops-pm");
	assert.equal(c.snapshot().project, "/proj/d");
	assert.equal(c.shouldHint(), false);
});

test("convocation · M3：纯自主协作（窗口内无用户消息）永不触发", () => {
	const c = new MegaphoneCounter("/opt/workspace/projects/proj-b");
	c.noteDelivery("/opt/workspace/projects/proj-c", "t");
	c.onTurnEnd({ userMessageInTurn: false });
	c.onTurnEnd({ userMessageInTurn: false });
	assert.equal(c.snapshot().rounds, 3);
	assert.equal(c.shouldHint(), false, "无穿插 → 不提示（拍板口径）");
});

test("convocation · M3：用户消息穿插重开窗口（rounds 归零）", () => {
	const c = new MegaphoneCounter("/opt/workspace/projects/proj-b");
	c.noteDelivery("/opt/workspace/projects/proj-c", "t");
	c.onTurnEnd({ userMessageInTurn: false });
	c.onTurnEnd({ userMessageInTurn: false });
	assert.equal(c.snapshot().rounds, 3);
	c.onTurnEnd({ userMessageInTurn: true });
	assert.equal(c.snapshot().rounds, 0);
	assert.equal(c.snapshot().sawUser, true);
});

test("convocation · M3：无协作线时回合结束不计数（自指线开不出来，D 修复核心）", () => {
	const c = new MegaphoneCounter("/opt/workspace/projects/proj-b");
	// 旧接线 turn_end 恒以 cwd 项目开线 → 自指线累积 → 真机首例即误报。
	// 现在线只能由跨项目 noteDelivery 开出；无线的回合一律不计。
	for (let i = 0; i < 5; i++) c.onTurnEnd({ userMessageInTurn: false });
	assert.equal(c.snapshot().rounds, 0);
	assert.equal(c.shouldHint(), false);
});

test("convocation · M3：回执消化/机械台账动作不计入（consumeMechanical no-op 显式口径）", () => {
	const c = new MegaphoneCounter();
	c.consumeMechanical();
	c.consumeMechanical();
	assert.equal(c.snapshot().rounds, 0);
});

test("convocation · M3：阈值常量 = 3（拍板口径），提示文案信息层措辞", () => {
	assert.equal(MEGAPHONE_ROUND_THRESHOLD, 3);
	const h = megaphoneHint("/opt/workspace/projects/proj-c", "llm-pm", 3);
	assert.match(h, /信息层提示，非告警/);
	assert.match(h, /route 召集/);
	assert.match(h, /软判断档/);
});
