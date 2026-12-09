/**
 * 召集制机械面（补录六十二拍板，2026-11-20）共享判定层单测：
 * - 角色判定口径（registry 角色标记优先 + enter 回溯 steward 兜底）
 * - M1/M2 越界判定（registry 项目清单拦截面；ops/services/research 天然不拦）
 * - M3 传声筒计数（信息层；机械动作不计、穿插结算、一次性提示）
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	boundaryGuide,
	callerRole,
	convocationToolError,
	guardEnabled,
	isForeignProject,
	MegaphoneCounter,
	megaphoneHint,
	MEGAPHONE_ROUND_THRESHOLD,
	sessionHomeProject,
} from "../domain/convocation.ts";
import type { TabRecord } from "../domain/registry.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";

// Declared hub fixtures (manifest leg 2): judgment resolves identity by
// declaration; undeclared fake paths (/p/r, /proj/x) would be FOREIGN by design.
const B = makeHubFixture("manifest-conv-b-");
const C = makeHubFixture("manifest-conv-c-");
const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: B.root,
	createdAt: "t",
	...over,
});

test("convocation · 同家判定（缺陷①）已并入 relation（guard-unify 腿 B）：sameHome/sameProject 物理删除，嵌套归一唯一出处 = sameRepo → 门表 OWN_PROJECT", () => {
	// 原语层回归锁（repo-identity.ts nestedPrefix）：目录边界前缀，任一方向。
	assert.equal(isForeignProject([], { kind: "pm", project: "/p/r" }, "/p/r/code"), false);
	assert.equal(isForeignProject([], { kind: "pm", project: B.root + "x" }, B.root + "/code/sub"), false, "域外不拦（与同家无关）");
});

test("convocation · 缺陷①：root 会话 spawn/读写 code 子目录放行，反向亦然，真他项目仍拦", () => {
	const tabs = [rec({ project: B.root }), rec({ project: B.root + "/code" }), rec({ project: C.root })];
	const rootRole: ReturnType<typeof callerRole> = { kind: "pm", project: B.root };
	const codeRole: ReturnType<typeof callerRole> = { kind: "pm", project: B.root + "/code" };
	assert.equal(isForeignProject(tabs, rootRole, B.root + "/code"), false);
	assert.equal(isForeignProject(tabs, rootRole, B.root + "/code/sub/file.ts"), false);
	assert.equal(isForeignProject(tabs, codeRole, B.root), false);
	assert.equal(isForeignProject(tabs, codeRole, C.root), true, "真他项目仍拦");
	assert.equal(isForeignProject(tabs, { kind: "steward", project: B.root }, B.root + "/code"), false, "steward 自家子目录放行（腿 B：steward 与 pm/worker 同走门表）");
	// M1 文件面（guard leg C：read 永不拦；write 走 file-write 门）：同家子目录写放行、真外国写拦
	const tabs2 = [rec({ project: B.root + "/code" }), rec({ project: C.root })];
	assert.equal(
		convocationToolError(tabs2, { toolName: "read", input: { path: B.root + "/x.ts" }, roleProject: B.root + "/code" }),
		undefined,
		"M1 read 永不拦（guard leg C）",
	);
	assert.ok(
		convocationToolError(tabs2, { toolName: "write", input: { path: C.root + "/code" }, roleProject: B.root + "/code" }),
		"真外国 write 拦（file-write 门）",
	);
	assert.equal(
		convocationToolError(tabs2, { toolName: "bash", input: { command: `ls ${B.root}` }, roleProject: B.root + "/code" }),
		undefined,
		"bash 命令文本不拦（bash-text 门删除）",
	);
	assert.equal(
		convocationToolError(tabs2, { toolName: "bash", input: { command: `ls ${C.root}` }, roleProject: B.root + "/code" }),
		undefined,
		"bash 命令文本含他项目路径也不拦",
	);
});

test("convocation · 角色判定：registry 角色记录优先——命中活窗记录即该项目角色", () => {
	// 显式 pm 角色
	const pm = rec({ label: "pm-b", project: B.root, sessionId: "sess-pm", role: "pm" });
	assert.deepEqual(callerRole([pm], { callerSessionId: "sess-pm", stewardRef: null }), {
		kind: "pm",
		project: B.root,
	});
	// sessionFile uuid 段匹配（callerIsProjectPm 同款）
	const worker = rec({ label: "w", project: B.root, sessionFile: "/x/2026_abc-sess-9.jsonl", role: "worker" });
	assert.deepEqual(callerRole([worker], { callerSessionId: "sess-9", stewardRef: { cwd: "/steward" } }), {
		kind: "worker",
		project: B.root,
	});
	// released 记录不算活窗 → 不命中
	const released = rec({ sessionId: "sess-x", releasedAt: "t", role: "pm" });
	assert.equal(sessionHomeProject([released], "sess-x"), undefined);
	// 钉定角色 pm（无显式）也是 pm 角色
	const pinned = rec({ project: C.root, sessionId: "s2", role: "pm" });
	assert.equal(callerRole([pinned], { callerSessionId: "s2", stewardRef: null }).kind, "pm");
});

test("convocation · 角色判定：steward 显式化（阶段一④）——无行不再推断；项目归属命中才 steward", () => {
	assert.deepEqual(callerRole([], { callerSessionId: "me", stewardRef: null }), { kind: "none" }, "stewardRef 推断已删");
	assert.deepEqual(callerRole([], { stewardRef: { cwd: "/steward", sessionId: "st" } }), { kind: "none" });
	assert.deepEqual(callerRole([], { callerSessionId: "me", stewardRef: null, stewardHome: "/opt/workspace/steward", cwd: "/opt/workspace/steward" }), { kind: "steward", project: "/opt/workspace/steward" });
	assert.deepEqual(callerRole([], { stewardRef: null, stewardHome: "/opt/workspace/steward", cwd: "/opt/workspace/steward" }), { kind: "steward", project: "/opt/workspace/steward" });
});

test("convocation · M2 越界判定：本项目放行 / registry 其他项目拦截 / 清单外（ops/services/research）不拦", () => {
	const tabs = [
		rec({ project: B.root }),
		rec({ project: C.root }),
	];
	const role: ReturnType<typeof callerRole> = { kind: "pm", project: B.root };
	// 本项目 → 不拦；registry 清单只记根目录，子目录不在清单 → 不拦（教学性口径）
	assert.equal(isForeignProject(tabs, role, B.root), false);
	assert.equal(isForeignProject(tabs, role, B.root + "/sub/dir"), false);
	// 尾斜杠归一
	assert.equal(isForeignProject(tabs, role, C.root + "/"), true);
	// 2026-11-30 拍板收窄：projects 域外（ops/services/research//tmp/$HOME）一律放行，
	// 无声明路径放行（declarative-guard 腿 A 单规则取代 convocation-spawn-firsttouch
	// 2026-11-28「无主项目首触即拦」口径）
	assert.equal(isForeignProject(tabs, role, "/opt/workspace/ops"), false);
	assert.equal(isForeignProject(tabs, role, "/opt/workspace/services/tts"), false);
	assert.equal(isForeignProject(tabs, role, "/opt/workspace/research/upstream"), false);
	assert.equal(isForeignProject(tabs, role, "/tmp/wt-restructure"), false);
	// 无角色项目（steward/none）→ 不拦（M2 只对角色 spawn 拦）
	assert.equal(isForeignProject(tabs, { kind: "none" }, C.root), false);
});

test("convocation · M1 大管家：声明枢纽目录零接触，自身目录放行（guard-unify 腿 B + declarative-guard 腿 A）", () => {
	// steward 家须为声明枢纽（无声明 steward 家 → UNDECLARED 放行，单规则）。
	const stewardHome = makeHubFixture("manifest-conv-steward-");
	try {
		process.env.PI_PPS_STEWARD_HOME = stewardHome.root;
		const tabs = [rec({ project: B.root }), rec({ project: stewardHome.root })];
		const steward = { kind: "steward" as const, project: stewardHome.root };
		assert.equal(isForeignProject(tabs, steward, B.root), true, "steward 对他声明枢纽拦（STEWARD_SCOPE 对 M1/M2 不生效）");
		assert.equal(isForeignProject(tabs, steward, stewardHome.root + "/"), false, "自身目录放行");
		assert.equal(isForeignProject(tabs, steward, "/opt/workspace/ops"), false, "无声明路径放行（UNDECLARED）");
	} finally {
		delete process.env.PI_PPS_STEWARD_HOME;
		stewardHome.cleanup();
	}
});

test("convocation · M2 越界判定（declarative-guard 腿 A）：同枢纽 false / 他声明枢纽 true / 无声明 false / 无角色 false", () => {
	const tabs = [
		rec({ project: B.root }),
		rec({ project: C.root }),
	];
	const role: ReturnType<typeof callerRole> = { kind: "pm", project: B.root };
	// ① 同项目/同家子目录 → false
	assert.equal(isForeignProject(tabs, role, B.root), false);
	assert.equal(isForeignProject(tabs, role, B.root + "/sub/dir"), false);
	// ② 他声明枢纽 → true
	assert.equal(isForeignProject(tabs, role, C.root + "/"), true);
	// ③ 2026-11-30 收窄：域内无主项目（无管家）→ false；域外（/tmp 等）→ false
	assert.equal(isForeignProject(tabs, role, "/opt/workspace/projects/proj-unregistered"), false);
	assert.equal(isForeignProject([], role, "/tmp/anywhere-else"), false, "域外放行（2026-11-30 拍板）");
	// ④ 无角色项目身份（none）→ false（steward 自腿 B 起携 project 同走本函数；
	assert.equal(isForeignProject(tabs, { kind: "none" }, C.root), false);
	assert.equal(isForeignProject([], { kind: "none" }, "/anywhere"), false, "无 role.project = 不拦");
});

// 尾斜杠归一由 relation 层（sameRepo / isStewardHomeProject）承担；无角色 false 态见上。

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
