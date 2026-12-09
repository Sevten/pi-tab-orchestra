/**
 * spawn-vanished-signal 单（2026-11-28 用户拍板）：第六信号「出生即失踪」检测。
 *
 * 验收断言（任务书【断言】节）：
 *  ① spawn+60s 无快照无消费 → 触发邮件（收件人=PM）；事件落账可 watchdog_events 标注；
 *  ② spawn+20s 快照出现 → 静默（零事件零邮件零留痕）；
 *  ③ spawn+消费事件先落 → 静默；
 *  ④ 判定只做一次（观察期内无重复触发）；
 *  ⑤ 判定时机参数化（注入 sleep，不真等 60s）。
 *  另：dispatchToTab 接线冒烟（成功派遣 → 观察坐标带回；失败派遣 → 不进观察）。
 *
 * 全程 mkdtemp 隔离场地 + PI_TAB_ORCHESTRA_STATE_ROOT / PI_PPS_TEST=1（test-guard 纪律）。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	downlinkConsumedInEvents,
	judgeSpawnVanished,
	loadWdEvents,
	recordSpawnVanished,
	resolveSpawnVanishedSec,
	SPAWN_VANISHED_KIND,
	watchSpawn,
	type SpawnObservation,
} from "../watchdog/spawn-vanished.ts";
import { emitEvent, resolveEventsRoot } from "../core/events.ts";
import { snapshotPath } from "../domain/snapshot.ts";
import type { WatchRecipient } from "../domain/watchdog-core.ts";

process.env["PI_PPS_TEST"] = "1";

const obs = (over: Partial<SpawnObservation> = {}): SpawnObservation => ({
	tabSessionId: "tab-sid-1",
	tabLabel: "api-1",
	tabProject: "/tmp/api",
	originSessionId: "pm-sid-1",
	downlinkId: "dl-test01",
	spawnedAt: "2026-11-28T16:00:00.000Z",
	...over,
});

const resolvedRecipient: WatchRecipient = {
	label: "steward",
	mailbox: "pm-sid-1",
	originSessionId: "pm-sid-1",
	resolved: true,
};

test("spawn-vanished: 判定纯函数 OR 语义（任一存在事实 → 静默）", () => {
	// 无快照无消费 → vanished
	assert.deepEqual(judgeSpawnVanished({ snapshotExists: () => false, consumed: () => false, waitedMs: () => 60000 }), {
		vanished: true,
		waitedMs: 60000,
	});
	// 快照在场 → 静默
	assert.deepEqual(judgeSpawnVanished({ snapshotExists: () => true, consumed: () => false, waitedMs: () => 60000 }), {
		vanished: false,
	});
	// 消费落账 → 静默（即使快照缺）
	assert.deepEqual(judgeSpawnVanished({ snapshotExists: () => false, consumed: () => true, waitedMs: () => 0 }), {
		vanished: false,
	});
});

test("spawn-vanished: env 观察窗解析（缺省 60s / 可覆写 / 坏值回退）", () => {
	assert.equal(resolveSpawnVanishedSec({}), 60);
	assert.equal(resolveSpawnVanishedSec({ PI_PPS_WD_SPAWN_VANISHED_SEC: "90" }), 90);
	assert.equal(resolveSpawnVanishedSec({ PI_PPS_WD_SPAWN_VANISHED_SEC: "abc" }), 60);
	assert.equal(resolveSpawnVanishedSec({ PI_PPS_WD_SPAWN_VANISHED_SEC: "-5" }), 60);
});

test("spawn-vanished: ①无快照无消费 → 触发（事件落账 + 邮件收件人=PM）", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-sv-"));
	const mails: { text: string; target: string }[] = [];
	const fired = await watchSpawn({
		obs: obs(),
		stateRoot: root,
		sec: 0.01, // 参数化短窗，不真等 60s
		sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
		resolveRecipient: () => resolvedRecipient,
		mail: (text, target) => {
			mails.push({ text, target });
			return true;
		},
		mkId: "wd-spawn-test-1",
	});
	assert.equal(fired, true);
	// 事件落账：kind=spawn-vanished，detail 带 label / delivery / 已等时长
	const events = loadWdEvents(root);
	assert.equal(events.length, 1);
	const ev = events[0];
	assert.equal(ev.kind, SPAWN_VANISHED_KIND);
	assert.equal(ev.tabLabel, "api-1");
	assert.equal(ev.originSessionId, "pm-sid-1");
	assert.equal((ev as { deliveryId?: string }).deliveryId, "dl-test01");
	assert.match(ev.detail, /无 ctl 快照也无任务书消费/);
	assert.match(ev.detail, /dl-test01/);
	// 邮件直达 PM：目标地址 = 派遣方 PM origin id；正文带 event id 与收件人行
	assert.equal(mails.length, 1);
	assert.equal(mails[0].target, "pm-sid-1");
	assert.match(mails[0].text, /spawn-vanished/);
	assert.match(mails[0].text, /\{event wd-spawn-test-1\}/);
	assert.match(mails[0].text, /收件人 steward（PM解析命中）/);
	rmSync(root, { recursive: true, force: true });
});

test("spawn-vanished: ②观察期内快照出现 → 静默（零事件零邮件）", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-sv-snap-"));
	mkdirSync(join(root, "ctl"), { recursive: true });
	writeFileSync(snapshotPath("tab-sid-1", root), "{}");
	const mails: unknown[] = [];
	const fired = await watchSpawn({
		obs: obs(),
		stateRoot: root,
		sec: 0.01,
		sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
		resolveRecipient: () => resolvedRecipient,
		mail: () => {
			mails.push(1);
			return true;
		},
	});
	assert.equal(fired, false);
	assert.equal(loadWdEvents(root).length, 0); // ③：静默撤销无任何留痕
	assert.equal(mails.length, 0);
	rmSync(root, { recursive: true, force: true });
});

test("spawn-vanished: ③消费事件先落 → 静默（events.jsonl 存在性判定）", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-sv-consume-"));
	assert.equal(downlinkConsumedInEvents(root, "dl-test01"), false);
	// tab 侧 consume 落账（messageId 配对）
	emitEvent(
		{ type: "consume", sessionId: "tab-sid-1", tab: "api-1", messageId: "dl-test01", by: "tab" },
		{ stateRoot: root, project: "/tmp/api" },
	);
	assert.equal(downlinkConsumedInEvents(root, "dl-test01"), true);
	assert.equal(downlinkConsumedInEvents(root, "dl-other"), false);
	const mails: unknown[] = [];
	const fired = await watchSpawn({
		obs: obs(),
		stateRoot: root,
		sec: 0.01,
		sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
		resolveRecipient: () => resolvedRecipient,
		mail: () => {
			mails.push(1);
			return true;
		},
	});
	assert.equal(fired, false);
	assert.equal(loadWdEvents(root).length, 0);
	rmSync(root, { recursive: true, force: true });
});

test("spawn-vanished: ④判定只做一次 + 观察窗参数化（注入假钟，无真等待）", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-sv-once-"));
	let mailCalls = 0;
	let now = 1_000_000;
	const fired = await watchSpawn({
		obs: obs(),
		stateRoot: root,
		sec: 60,
		sleep: async () => {
			now += 60_000; // 假钟：一次跳到观察窗末端
		},
		now: () => now,
		resolveRecipient: () => resolvedRecipient,
		mail: () => {
			mailCalls += 1;
			return true;
		},
		mkId: "wd-spawn-test-once",
	});
	assert.equal(fired, true);
	assert.equal(mailCalls, 1); // 判定只做一次：单封邮件
	assert.equal(loadWdEvents(root).length, 1);
	const ev = loadWdEvents(root)[0];
	// 已等时长 = 60s（假钟机械事实进 detail；60000ms 边界归 1m 文案）
	assert.match(ev.detail, /(60s|1m)/);
	rmSync(root, { recursive: true, force: true });
});

test("spawn-vanished: 事件可被 watchdog_events 既有标注机制标注（形态同源）", () => {
	const root = mkdtempSync(join(tmpdir(), "pps-sv-annotate-"));
	const ev = recordSpawnVanished(root, obs(), 60000, resolvedRecipient, "wd-spawn-ann-1", "2026-11-28T16:01:00.000Z");
	assert.equal(ev.verdict, undefined);
	const events = loadWdEvents(root);
	assert.equal(events.length, 1);
	assert.equal(events[0].id, "wd-spawn-ann-1");
	// 既有 annotate 语义直接可用（结构兼容 WatchdogEvent）
	events[0].verdict = "real";
	events[0].verdictAt = "2026-11-28T16:02:00.000Z";
	writeFileSync(join(root, "watchdog", "events.json"), JSON.stringify(events, null, "\t"));
	const reread = JSON.parse(readFileSync(join(root, "watchdog", "events.json"), "utf8")) as { verdict?: string }[];
	assert.equal(reread[0].verdict, "real");
	rmSync(root, { recursive: true, force: true });
});

test("spawn-vanished: 未解析收件人 → 保守回退派方本址 + 如实标注（不猜地址）", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-sv-unres-"));
	const mails: { text: string; target: string }[] = [];
	const unresolved: WatchRecipient = {
		label: "收件人未解析",
		mailbox: "pm-sid-1",
		originSessionId: "pm-sid-1",
		resolved: false,
	};
	const fired = await watchSpawn({
		obs: obs(),
		stateRoot: root,
		sec: 0.01,
		sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
		resolveRecipient: () => unresolved,
		mail: (text, target) => {
			mails.push({ text, target });
			return true;
		},
		mkId: "wd-spawn-unres-1",
	});
	assert.equal(fired, true);
	assert.equal(mails[0].target, "pm-sid-1"); // 回退 = 派遣方本址
	assert.match(mails[0].text, /收件人未解析/);
	rmSync(root, { recursive: true, force: true });
});

test("spawn-vanished: dispatchToTab 接线——成功派遣带回观察坐标，失败派遣不进观察（边界③）", async () => {
	const { dispatchToTab } = await import("../dispatch/dispatch.ts");
	const { openRegistry } = await import("../domain/registry.ts");
	const box = mkdtempSync(join(tmpdir(), "pps-sv-wire-"));
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = box; // 事件写路径隔离（test-guard 纪律）
	const registry = openRegistry(join(box, "tabs.json"));
	const observations: SpawnObservation[] = [];
	const fakeTmux = {
		spawnTab: async (o: { envJson?: Record<string, string> }) => {
			if ((fakeTmux as { failNext?: boolean }).failNext) return { ok: false, message: "tmux refused" };
			return { ok: true, windowId: "@9", paneId: "%9", message: "" };
		},
		listWindows: async () => [],
		windowAlive: async () => true,
	} as never;
	const deps = {
		tmux: fakeTmux,
		registry,
		tabs: [],
		mailboxDir: box,
		origin: { cwd: "/origin", sessionId: "origin-wire-1" },
		maxTabs: 5,
		git: async () => null,
		onSpawnVanishedWatch: (o: SpawnObservation) => observations.push(o),
	};
	const res = await dispatchToTab(deps as never, { mode: "clean", targetCwd: "/tmp/sv-target", briefing: "do it" });
	assert.equal(res.ok, true);
	assert.equal(observations.length, 1);
	assert.equal(observations[0].originSessionId, "origin-wire-1");
	assert.equal(observations[0].tabProject, "/tmp/sv-target");
	assert.ok(observations[0].downlinkId); // 任务书下行 id = consume 配对键
	assert.ok(observations[0].tabSessionId);
	assert.ok(observations[0].spawnedAt);
	// 失败派遣：不进观察（没 spawn 成功就没有 vanished 可言）
	(deps.tmux as { failNext?: boolean }).failNext = true;
	const res2 = await dispatchToTab(deps as never, { mode: "clean", targetCwd: "/tmp/sv-target-2", briefing: "do it 2" });
	assert.equal(res2.ok, false);
	assert.equal(observations.length, 1); // 无新增
	rmSync(box, { recursive: true, force: true });
});
