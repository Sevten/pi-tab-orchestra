/**
 * P1 1.1（DESIGN-STEWARDS §12/§13）：origin 侧落笔修复。
 *
 * 核心不变量：模拟 tab 侧扩展缺失（无人写快照/事件/面包屑）时，origin 在 spawn
 * 时刻的首录仍持久可查——registry 有此单、tab 会话文件有 enter 面包屑、事件日志
 * fold 出的投影（台账）能查到该单；tab 侧后续写入降级为去重更新。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import { dispatchToTab, flushSessionFile, writeOriginEnterBreadcrumb, writeTabEnterBreadcrumb } from "../dispatch/dispatch.ts";
import { BREADCRUMB_ENTER, findLastEnter, type EntryLike } from "../core/breadcrumbs.ts";
import { openRegistry } from "../domain/registry.ts";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { emitEvent } from "../core/events.ts";
import { readProjection, projectionRowFor } from "../domain/projection.ts";
import type { GitRunner } from "../domain/evidence.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-origin-firstwrite-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-originfw-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const noGit: GitRunner = async () => null;

function entriesOfFile(file: string): EntryLike[] {
	return SessionManager.open(file).getEntries() as EntryLike[];
}

test("writeOriginEnterBreadcrumb: 持久写入且二次调用去重（tab 侧降级为更新）", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-ofw-session-"));
	try {
		const sm = SessionManager.create(dir);
		sm.appendSessionInfo("t");
		const file = flushSessionFile(sm);
		const from = { cwd: "/origin/a", sessionId: "origin-1" };

		assert.equal(writeOriginEnterBreadcrumb(file, from), true, "first write succeeds");
		// 持久性：直接重读文件（不靠内存态）能看到 custom enter 条目
		const entries = entriesOfFile(file);
		const marker = findLastEnter(entries);
		assert.ok(marker, "enter breadcrumb persisted");
		assert.equal(marker?.from.cwd, "/origin/a");
		assert.equal(marker?.from.sessionId, "origin-1");
		const raw = readFileSync(file, "utf8");
		assert.ok(raw.includes(BREADCRUMB_ENTER), "raw jsonl contains the marker");

		// 幂等：origin 重复落笔不覆盖既有指针；tab 侧同名写入降级为 no-op
		assert.equal(writeOriginEnterBreadcrumb(file, from), false);
		const sink = { appendEntry: (_t: string, _d?: unknown) => {}, appendCustomEntry: () => {} };
		assert.equal(writeTabEnterBreadcrumb(sink, { v: 1, origin: { ...from }, label: "t", mailbox: "/m" }, () => entriesOfFile(file)), false);
		assert.equal(entriesOfFile(file).filter((e) => e.customType === BREADCRUMB_ENTER).length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("核心不变量：tab 侧扩展缺失时，origin 台账仍能查到该单", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-ofw-e2e-"));
	const cwd = join(dir, "proj");
	try {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(cwd, { recursive: true });
		const registry = openRegistry(join(dir, "tabs.json"));
		// fake tmux：只建窗，tab 进程永远不会跑起来（扩展缺失的极限模拟）
		const tmux = {
			spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%3", message: "" }),
		};
		const outcome = await dispatchToTab(
			{
				tmux: tmux as never,
				registry,
				tabs: [],
				origin: { cwd: "/origin/a", sessionId: "origin-9", file: "/origin/a/f.jsonl" },
				maxTabs: 5,
				git: noGit,
				mailboxDir: dir,
			},
			{ mode: "clean", targetCwd: cwd, briefing: "do the thing" },
		);
		assert.equal(outcome.ok, true);
		const label = outcome.label!;

		// 1) registry（持久 tabs.json）有此单
		const record = registry.load().find((t) => t.label === label);
		assert.ok(record, "registry persisted the tab");
		assert.equal(record?.dispatched, true);

		// 2) tab 会话文件（origin 侧首录）有 enter 面包屑——tab 侧一行未写
		const file = record!.sessionFile!;
		assert.ok(existsSync(file), "session file persisted");
		const marker = findLastEnter(entriesOfFile(file));
		assert.equal(marker?.from.sessionId, "origin-9");
		const sessionId = sessionIdFromSessionFile(file);

		// 3) 事件日志（origin 侧 spawn 双写，同 tools/spawn.ts runDispatch 口径）
		//    → 投影（台账）能查到该单：存在性、归属、派遣契约（goal/mode）
		emitEvent(
			{
				type: "spawn",
				tab: label,
				project: cwd,
				sessionId,
				mode: "clean",
				goal: "do the thing",
				by: "agent",
			},
			{ text: "do the thing" },
		);
		const proj = readProjection(STATE_ROOT);
		assert.equal(proj.degraded, false, "projection readable");
		const view = proj.degraded ? undefined : projectionRowFor(proj, { label });
		assert.ok(view, "ledger projection knows this tab without any tab-side write");
		assert.equal(view?.sessionId, sessionId);
		assert.ok(view?.startedAt, "startedAt from origin-side spawn event");
		assert.equal(view?.goal, "do the thing");

	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
