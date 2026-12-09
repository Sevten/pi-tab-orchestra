/**
 * handoff — Phase 8 前台切换与交接纯逻辑单测。
 * （注入/swap 接线靠手动 e2e；此处只测可纯测的部分。）
 */

import "./setup-guard.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	candidateLines,
	handoffPath,
	readHandoff,
	resolveHandoffTarget,
	writeHandoff,
	type HandoffCandidate,
	type HandoffRecord,
} from "../infra/handoff.ts";
import { buildHandoffBrief, buildReceiptHeader, handoffMarker } from "../dispatch/templates.ts";
import { formatAlert } from "../domain/watchdog-core.ts";

const mk = (over: Partial<HandoffCandidate> = {}): HandoffCandidate => ({
	windowId: "@1",
	label: "web-1a2b3c4d",
	project: "web",
	...over,
});

test("resolveHandoffTarget：windowId 精确 > label 精确/前缀 > 项目名", () => {
	const tabs = [mk(), mk({ windowId: "@2", label: "api-9f8e7d6c", project: "api" })];
	const r1 = resolveHandoffTarget(tabs, "@2");
	assert.ok(r1.ok && r1.tab.windowId === "@2");
	const r1b = resolveHandoffTarget(tabs, "@1");
	assert.ok(r1b.ok && r1b.tab.windowId === "@1");
	const byLabel = resolveHandoffTarget(tabs, "web-1a2b3c4d");
	assert.ok(byLabel.ok && byLabel.tab.windowId === "@1");
	const byPrefix = resolveHandoffTarget(tabs, "web-");
	assert.ok(byPrefix.ok && byPrefix.tab.windowId === "@1");
	const byProject = resolveHandoffTarget(tabs, "api");
	assert.ok(byProject.ok && byProject.tab.windowId === "@2");
});

test("resolveHandoffTarget：歧义 → 候选列表；无命中 → 错误", () => {
	const tabs = [mk(), mk({ windowId: "@2", label: "web-55667788", project: "web2" })];
	const amb = resolveHandoffTarget(tabs, "web");
	assert.ok(!amb.ok);
	assert.equal(amb.error.includes("ambiguous"), true);
	assert.equal(amb.candidates.length, 2); // label 前缀歧义优先于项目名
	const none = resolveHandoffTarget([], "whatever");
	assert.ok(!none.ok);
	assert.equal(none.candidates.length, 0);
	const empty = resolveHandoffTarget([mk()], "");
	assert.ok(!empty.ok);
});

test("candidateLines：manual 标注", () => {
	const lines = candidateLines([mk({ manual: true })]);
	// winid-residue 单：候选行 = T 号/label + project（窗 id 不示人）。
	assert.match(lines[0], /web-1a2b3c4d  web  \(manual\)/);
	assert.ok(!lines[0].includes("@1"));
});

test("buildHandoffBrief：机械骨架 + userNotes 分节；缺项自降级", () => {
	const full = buildHandoffBrief({
		originProject: "steward",
		label: "web-1a2b3c4d",
		project: "web",
		branch: "feat/x",
		board: { status: "running", openItems: "none", lastAt: "2026-11-08T12:00:00Z" },
		lastReply: "已修复登录页样式",
		userNotes: "用户偏好最小 diff，别重构",
	});
	assert.match(full, /Handoff from steward/);
	assert.match(full, /branch\/worktree: feat\/x/);
	assert.match(full, /status running/);
	assert.match(full, /open items: none/);
	assert.match(full, /已修复登录页样式/);
	assert.match(full, /User notes for this task:\n用户偏好最小 diff，别重构/);
	assert.match(full, /settle 自动投递/);

	const bare = buildHandoffBrief({ originProject: "steward", label: "t", project: "p" });
	assert.match(bare, /no board record/);
	assert.match(bare, /User notes: none given/);
});

test("handoffMarker：区别于 steer 前缀", () => {
	assert.equal(handoffMarker("steward"), "[handoff from dispatcher steward]");
	assert.notEqual(handoffMarker("steward"), "[steer from dispatcher steward]");
});

test("buildReceiptHeader：含 sinceStep 与增量步数", () => {
	const h = buildReceiptHeader({ label: "web", project: "p", sinceStep: 5, at: "2026-11-08T12:00:00Z", turns: 3 });
	assert.match(h, /\[handoff receipt\] web \(p\)/);
	assert.match(h, /sinceStep 5/);
	assert.match(h, /3 step\(s\) since then:/);
});

test("handoff 记录：写入/读回/坏文件护栏", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-handoff-"));
	try {
		assert.equal(readHandoff(dir, "o1"), null);
		const rec: HandoffRecord = {
			windowId: "@3",
			label: "web-1a2b3c4d",
			project: "web",
			sinceStep: 7,
			at: "2026-11-08T12:00:00Z",
		};
		writeHandoff(dir, "o1", rec);
		assert.deepEqual(readHandoff(dir, "o1"), rec);
		// 覆写（每 origin 单条）
		writeHandoff(dir, "o1", { ...rec, receiptAt: "2026-11-08T13:00:00Z" });
		assert.equal(readHandoff(dir, "o1")?.receiptAt, "2026-11-08T13:00:00Z");
		// 其它 origin 不串
		assert.equal(readHandoff(dir, "o2"), null);
		assert.ok(handoffPath(dir, "o1").includes(join("handoff", "o1.json")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("formatAlert：逐信号成行、合并计数、不带已退役信号的 /handoff 建议", () => {
	const text = formatAlert("proj", [
		{ kind: "turn-hung", originSessionId: "o", tabSessionId: "t", tabLabel: "web-1a2b3c4d", tabProject: "p", detail: "回合内 50 分钟无事件", at: "" },
		{ kind: "err-burst", originSessionId: "o", tabSessionId: "t2", tabLabel: "a", tabProject: "p", detail: "连续 3 个错误回合", at: "" },
	]);
	assert.match(text, /2 个异常信号/);
	assert.match(text, /\[turn-hung\] 回合内 50 分钟无事件/);
	assert.match(text, /\[err-burst\] 连续 3 个错误回合/);
	assert.doesNotMatch(text, /→ 可 \/handoff/);
});
