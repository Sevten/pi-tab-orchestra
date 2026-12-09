/**
 * delivery-details — 投递卡片结构化字段装配单测（watchdog 邮件卡字段填充单，
 * 2026-11-24 追加任务 B）。
 *
 * 现象回归：拉模式唤起的 [tab 邮件 #N · watchdog] 卡窗口/会话/commit/ctx 全是
 * 「—」——旧行为按 from.label（watchdog 通知恒为 "watchdog"）找 registry/快照
 * 自然全空。修法：装配抽纯函数，按收方 sessionId 精确配对。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

import { assembleEnvelopeFacts, collectExitedSessionIds } from "../domain/delivery-details.ts";
import { emitEvent, readEvents, resolveEventsRoot } from "../core/events.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-dlv-details-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
process.env.PI_PPS_EVENTS_PROJECT = process.env.PI_PPS_EVENTS_PROJECT ?? "test-junk";
after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const ROWS = [
	{ windowId: "@3", label: "api-1a2b", sessionFile: "/s/2026-01-01T00-00-00-000Z_sess-tab1.jsonl", sessionId: "sess-tab1" },
	{ windowId: "@5", label: "watchdog", sessionFile: "/s/2026-01-01T00-00-00-000Z_sess-wd.jsonl" },
];
const SNAPS: Record<string, { phase: string; model?: string; turnCount?: number; usage?: { contextLevel?: number | null } }> = {
	"sess-tab1": { phase: "idle", model: "pi/gem", turnCount: 12, usage: { contextLevel: 0.42 } },
	"sess-dead": { phase: "streaming" }, // 已退 tab 的残留快照（退场不清快照）
};

const deps = () => ({
	registryRows: ROWS,
	readSnapshot: (sid: string) => SNAPS[sid] ?? null,
});

test("watchdog 通知信封：按收方 sessionId 精确配对，字段全填充（不再全「—」）", () => {
	const f = assembleEnvelopeFacts({ tabSessionId: "sess-tab1", tabLabel: "watchdog", sessionIdOf: (file) => /_(.+)\.jsonl$/.exec(file)?.[1] }, deps());
	assert.equal(f.tmuxWindowId, "@3", "windowId matched by sessionId (label=watchdog no longer mismatches/misses)");
	assert.equal(f.phase, "idle");
	assert.equal(f.model, "pi/gem");
	assert.equal(f.turn, 12);
	assert.equal(f.ctxPercent, 0.42);
});

test("sessionIdOf 缺失时 registry 退 label 兜底 + sessionId 直配", () => {
	const f = assembleEnvelopeFacts({ tabSessionId: "sess-tab1", tabLabel: "api-1a2b" }, deps());
	assert.equal(f.tmuxWindowId, "@3", "direct sessionId field match");
	const g = assembleEnvelopeFacts({ tabSessionId: "sess-none", tabLabel: "api-1a2b" }, deps());
	assert.equal(g.tmuxWindowId, "@3", "sessionId miss falls back to label");
});

test("已退 tab：残留快照相位照取；快照也无但投影判退 → 相位如实标「已退」", () => {
	const f = assembleEnvelopeFacts({ tabSessionId: "sess-dead", tabLabel: "watchdog" }, deps());
	assert.equal(f.phase, "streaming", "残留快照的机械相位比「—」信息量大");
	const exited = new Set(["sess-gone"]);
	const g = assembleEnvelopeFacts(
		{ tabSessionId: "sess-gone", tabLabel: "watchdog" },
		{ registryRows: ROWS, readSnapshot: () => null, exitedSessionIds: exited },
	);
	assert.equal(g.phase, "已退", "收方不存在是可判定事实，不渲染成「不可得」");
	const h = assembleEnvelopeFacts(
		{ tabSessionId: "sess-unknown", tabLabel: "watchdog" },
		{ registryRows: ROWS, readSnapshot: () => null, exitedSessionIds: new Set() },
	);
	assert.equal(h.phase, undefined, "无快照又无退场证据 = 真不可得，缺字段留 —");
});

test("collectExitedSessionIds：事件日志 exit 晚于 spawn 判退；重开（spawn 晚于 exit）不误判", async () => {
	emitEvent({ type: "spawn", sessionId: "sess-cycle", tab: "w" }, { stateRoot: STATE_ROOT });
	emitEvent({ type: "exit", sessionId: "sess-cycle", tab: "w", at: new Date().toISOString() }, { stateRoot: STATE_ROOT });
	const exited = collectExitedSessionIds(STATE_ROOT);
	assert.ok(exited.has("sess-cycle"));
	// 重开：spawn（隐含 at=now）晚于先前 exit → 不再判退
	emitEvent({ type: "spawn", sessionId: "sess-cycle", tab: "w", at: new Date(Date.now() + 2000).toISOString() }, { stateRoot: STATE_ROOT });
	assert.ok(!collectExitedSessionIds(STATE_ROOT).has("sess-cycle"), "重开后不误判已退");
	// 日志确实落了（读侧往返）
	assert.ok(readEvents(resolveEventsRoot(undefined, STATE_ROOT)).length >= 3);
});
