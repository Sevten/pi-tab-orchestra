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
	guardEnabled,
	isForeignProject,
	MegaphoneCounter,
	megaphoneHint,
	MEGAPHONE_ROUND_THRESHOLD,
	sameProject,
	sessionHomeProject,
	stewardBlockedTarget,
	knownProjects,
} from "../domain/convocation.ts";
import type { TabRecord } from "../domain/ownership.ts";

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/proj/b",
	createdAt: "t",
	...over,
});

test("convocation · 席位判定：registry 席位记录优先——命中活席记录即该项目席", () => {
	// 显式 pm 席
	const pm = rec({ label: "pm-b", project: "/proj/b", sessionId: "sess-pm", seatExplicit: "pm" });
	assert.deepEqual(callerSeat([pm], { callerSessionId: "sess-pm", stewardRef: null }), {
		kind: "pm",
		project: "/proj/b",
	});
	// sessionFile uuid 段匹配（callerIsProjectPm 同款）
	const worker = rec({ label: "w", project: "/proj/b", sessionFile: "/x/2026_abc-sess-9.jsonl", seat: "worker" });
	assert.deepEqual(callerSeat([worker], { callerSessionId: "sess-9", stewardRef: { cwd: "/steward" } }), {
		kind: "worker",
		project: "/proj/b",
	});
	// released 记录不算活席 → 不命中
	const released = rec({ sessionId: "sess-x", releasedAt: "t", seatExplicit: "pm" });
	assert.equal(sessionHomeProject([released], "sess-x"), undefined);
	// 钉座 pm（无显式）也是 pm 席
	const pinned = rec({ project: "/proj/c", sessionId: "s2", seat: "pm" });
	assert.equal(callerSeat([pinned], { callerSessionId: "s2", stewardRef: null }).kind, "pm");
});

test("convocation · 席位判定：无席记录 + 无 enter + 无派遣标记 = steward；有 enter = none", () => {
	assert.deepEqual(callerSeat([], { callerSessionId: "me", stewardRef: null }), { kind: "steward" });
	assert.deepEqual(callerSeat([], { stewardRef: { cwd: "/steward", sessionId: "st" } }), { kind: "none" });
	// 无 sessionId 的裸 steward 环境同样判 steward（手工窗等）
	assert.deepEqual(callerSeat([], { stewardRef: null }), { kind: "steward" });
});

test("convocation · M2 越界判定：本项目放行 / registry 其他项目拦截 / 清单外（ops/services/research）不拦", () => {
	const tabs = [
		rec({ project: "/proj/b" }),
		rec({ project: "/proj/c" }),
	];
	const seat: ReturnType<typeof callerSeat> = { kind: "pm", project: "/proj/b" };
	// 本项目 → 不拦；registry 清单只记根目录，子目录不在清单 → 不拦（教学性口径）
	assert.equal(isForeignProject(tabs, seat, "/proj/b"), false);
	assert.equal(isForeignProject(tabs, seat, "/proj/b/sub/dir"), false);
	// 尾斜杠归一
	assert.equal(isForeignProject(tabs, seat, "/proj/c/"), true);
	// 清单外路径（机器运维域）→ 不拦
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/ops"), false);
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/services/tts"), false);
	assert.equal(isForeignProject(tabs, seat, "/opt/workspace/research/upstream"), false);
	// 无席位项目（steward/none）→ 不拦（M2 只对席位 spawn 拦）
	assert.equal(isForeignProject(tabs, { kind: "none" }, "/proj/c"), false);
});

test("convocation · M1 大管家席：一切已知项目目录零接触，自身目录放行", () => {
	const tabs = [rec({ project: "/proj/b" }), rec({ project: "/steward" })];
	assert.equal(stewardBlockedTarget(tabs, "/steward", "/proj/b"), true);
	assert.equal(stewardBlockedTarget(tabs, "/steward/", "/steward"), false);
	assert.equal(stewardBlockedTarget(tabs, "/steward", "/opt/workspace/ops"), false); // 运维域不拦
});

test("convocation · 同一项目席的子路径不拦（registry 清单只记根，教学性口径）", () => {
	const tabs = [rec({ project: "/proj/b" })];
	const seat: ReturnType<typeof callerSeat> = { kind: "pm", project: "/proj/b" };
	assert.equal(isForeignProject(tabs, seat, "/proj/b"), false);
});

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
	const g = boundaryGuide("/proj/c");
	assert.match(g, /route 召集该项目管家/);
	assert.match(g, /上交大管家/);
	assert.match(g, /教学性反馈/);
});

/* ---------------- M3 传声筒 ---------------- */

test("convocation · M3：同项目往返 ≥3 次且窗口内有用户消息穿插触发；穿插回合不计但开窗口", () => {
	const c = new MegaphoneCounter();
	const proj = "/proj/b";
	// 穿插回合：窗口重开 + 标记在场（不计回合）
	c.onTurnEnd(proj, { userMessageInTurn: true, sameProject: true });
	assert.equal(c.snapshot().rounds, 0);
	assert.equal(c.snapshot().sawUser, true);
	// 此后自主协作 1..3
	c.noteDelivery(proj, "tts-pm"); // 替用户送话 +1
	c.onTurnEnd(proj, { userMessageInTurn: false, sameProject: true });
	assert.equal(c.snapshot().rounds, 2);
	assert.equal(c.shouldHint(proj, { sameProject: true }), false);
	c.onTurnEnd(proj, { userMessageInTurn: false, sameProject: true });
	assert.equal(c.snapshot().rounds, 3);
	assert.equal(c.shouldHint(proj, { sameProject: true }), true, "≥3 且穿插在场 → 提示");
	// 一次性：已提示不再提示
	c.markHinted();
	assert.equal(c.shouldHint(proj, { sameProject: true }), false);
	c.rehint();
	assert.equal(c.shouldHint(proj, { sameProject: true }), true);
	// 跨项目 → 换线（计数归 1，不在新线达阈值）
	c.noteDelivery("/proj/c", "llm-pm");
	assert.equal(c.snapshot().project, "/proj/c");
	assert.equal(c.shouldHint("/proj/b", { sameProject: true }), false);
});

test("convocation · M3：纯自主协作（窗口内无用户消息）永不触发", () => {
	const c = new MegaphoneCounter();
	const proj = "/proj/b";
	c.noteDelivery(proj, "t");
	c.onTurnEnd(proj, { userMessageInTurn: false, sameProject: true });
	c.onTurnEnd(proj, { userMessageInTurn: false, sameProject: true });
	assert.equal(c.snapshot().rounds, 3);
	assert.equal(c.shouldHint(proj, { sameProject: true }), false, "无穿插 → 不提示（拍板口径）");
});

test("convocation · M3：用户消息穿插重开窗口（rounds 归零）", () => {
	const c = new MegaphoneCounter();
	c.noteDelivery("/proj/b", "tts-pm");
	c.onTurnEnd("/proj/b", { userMessageInTurn: false, sameProject: true });
	c.onTurnEnd("/proj/b", { userMessageInTurn: false, sameProject: true });
	assert.equal(c.snapshot().rounds, 3);
	c.onTurnEnd("/proj/b", { userMessageInTurn: true, sameProject: true });
	assert.equal(c.snapshot().rounds, 0);
	assert.equal(c.snapshot().sawUser, true);
});

test("convocation · M3：回执消化/机械台账动作不计入（consumeMechanical no-op 显式口径）", () => {
	const c = new MegaphoneCounter();
	c.consumeMechanical();
	c.consumeMechanical();
	assert.equal(c.snapshot().rounds, 0);
});

test("convocation · M3：阈值常量 = 3（拍板口径），提示文案信息层措辞", () => {
	assert.equal(MEGAPHONE_ROUND_THRESHOLD, 3);
	const h = megaphoneHint("/proj/b", "tts-pm", 3);
	assert.match(h, /信息层提示，非告警/);
	assert.match(h, /route 召集/);
	assert.match(h, /软判断档/);
});
