/**
 * watchdog 调度器（watchdog.ts）集成单测：临时 STATE_ROOT 上跑 runWatchdogTick
 * 全链（扫台账/快照 → 判定 → 冷却 → 投递 [watchdog] 邮件 → events 落盘），
 * 以及 resolveWatchdogConfig 的文件/env/默认三级解析。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	annotateEventOnDisk,
	loadEvents,
	resolveWatchdogConfig,
	runWatchdogTick,
	WD_ENABLED_ENV_VAR,
} from "../watchdog.ts";
import { listMailFor } from "../mailbox.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-wd-"));
}

/** 空闲判据造数（2026-11-11 异常推送纪律）：origin 会话文件 mtime = NOW - 1h。 */
function seedOriginIdle(sessionsRoot: string, originSessionId: string): void {
	const sub = join(sessionsRoot, "2026-11-01");
	mkdirSync(sub, { recursive: true });
	const f = join(sub, `2026-11-01T00-00-00Z_${originSessionId}.jsonl`);
	writeFileSync(f, "");
	utimesSync(f, new Date(NOW - 3600 * 1000), new Date(NOW - 3600 * 1000));
}

const NOW = Date.parse("2026-11-08T12:00:00Z");
const min = (n: number) => new Date(NOW - n * 60000).toISOString();

function seedLedger(root: string, origin: string, tabs: unknown): void {
	const dir = join(root, "board");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, `${origin}.json`),
		JSON.stringify({ v: 1, updatedAt: min(1), tabs }),
	);
}

function seedSnapshot(root: string, sessionId: string, over: Record<string, unknown>): void {
	const dir = join(root, "ctl");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, `${sessionId}.status.json`),
		JSON.stringify({
			sessionId,
			label: `tab-${sessionId}`,
			project: "demo",
			dispatched: true,
			phase: "idle",
			lastEventAt: min(60),
			failStreak: 0,
			...over,
		}),
	);
}

/** registry 种子：身份过滤后只有「registry 内派遣中」tab 进扫描集。 */
function seedRegistry(root: string, tabs: unknown[]): void {
	writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs }));
}

/** 假 sessions 根：给快照信号补 origin 面包屑（旧路径；registry 供地址后仅考古）。 */
function seedSessionsRoot(root: string, tabSessionId: string, originSessionId: string): string {
	const sr = join(root, "sessions", "proj--demo");
	mkdirSync(sr, { recursive: true });
	const entries = [
		JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
		JSON.stringify({
			type: "custom",
			customType: "project-switch-enter",
			data: { from: { sessionId: originSessionId }, at: min(120) },
		}),
	];
	writeFileSync(join(sr, `proj--demo_${tabSessionId}.jsonl`), entries.join("\n") + "\n");
	return join(root, "sessions");
}

test("runWatchdogTick：台账 overdue → [watchdog] 邮件 + events 落盘 + 冷却去重", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedLedger(root, "origin-1", {
			"slow-1": { label: "slow-1", project: "demo", status: "running", lastAt: min(90) },
		});
		seedRegistry(root, [
			{ windowId: "@1", label: "slow-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_slow-1.jsonl", originSessionId: "origin-1" },
		]);
		const tick = () => {
			seedOriginIdle(join(root, "sessions"), "origin-1");
			runWatchdogTick({
				stateRoot: root,
				mailboxDir: mailbox,
				sessionsRoot: join(root, "sessions"),
				now: () => NOW,
			});
		};
		tick();
		const mail = listMailFor(mailbox, "origin-1");
		assert.equal(mail.length, 1);
		// 补录十七（§8-4）：watchdog 迁入统一队列——delivery 信封（系统通知），
		// 正文保留 [watchdog] 抬头与 event id。
		assert.equal(mail[0].kind, "delivery");
		assert.equal(mail[0].delivery?.kind, "系统通知");
		assert.equal(mail[0].delivery?.system?.type, "watchdog");
		assert.match(mail[0].delivery?.text ?? "", /\[watchdog\]/);
		assert.match(mail[0].delivery?.text ?? "", /\{event wd-/);
		const events = loadEvents(root);
		assert.equal(events.length, 1);
		assert.equal(events[0].kind, "overdue");
		assert.ok(readdirSync(join(root, "watchdog")).includes("state.json"));
		// 同刻再 tick：per-signal 冷却 + 全局闸 → 零新邮件
		tick();
		assert.equal(listMailFor(mailbox, "origin-1").length, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("runWatchdogTick：快照信号 origin 由 registry 供；不在 registry（自发/已退）根本不进扫描集", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedSessionsRoot(root, "tab-1", "origin-9");
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-tab-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_tab-1.jsonl", originSessionId: "origin-9" },
		]);
		seedSnapshot(root, "tab-1", { phase: "streaming", lastEventAt: min(45), turnCount: 9 }); // turn-hung（§15：idle 归正常态不告警）
		seedSnapshot(root, "tab-2", { phase: "streaming", lastEventAt: min(45) }); // 不在 registry：自发/残留
		seedOriginIdle(join(root, "sessions"), "origin-9");
		runWatchdogTick({ stateRoot: root, mailboxDir: mailbox, sessionsRoot: join(root, "sessions"), now: () => NOW });
		assert.equal(listMailFor(mailbox, "origin-9").length, 1);
		assert.match(listMailFor(mailbox, "origin-9")[0].delivery?.text ?? "", /turn-hung/);
		// tab-2 不在 registry：没有别的收件人收到任何邮件（且无 skip 日志路径）
		assert.equal(readdirSync(mailbox).filter((n) => n.endsWith(".json")).length, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("runWatchdogTick：config.enabled=false 零打扰；watchdog.json 即时生效", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedLedger(root, "origin-1", {
			"slow-1": { label: "slow-1", project: "demo", status: "running", lastAt: min(90) },
		});
		writeFileSync(join(root, "watchdog.json"), JSON.stringify({ enabled: false }));
		seedOriginIdle(join(root, "s"), "origin-1");
		runWatchdogTick({ stateRoot: root, mailboxDir: mailbox, sessionsRoot: join(root, "s"), now: () => NOW });
		assert.equal(readdirSync(mailbox).length, 0);
		assert.equal(loadEvents(root).length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("runWatchdogTick：err-burst 阈值可由 watchdog.json 调高而压制", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-tab-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_tab-1.jsonl", originSessionId: "origin-9" },
		]);
		seedSnapshot(root, "tab-1", { failStreak: 3, lastEventAt: min(1) });
		writeFileSync(join(root, "watchdog.json"), JSON.stringify({ errBurst: 5 }));
		seedOriginIdle(join(root, "s"), "origin-1");
		runWatchdogTick({ stateRoot: root, mailboxDir: mailbox, sessionsRoot: join(root, "s"), now: () => NOW });
		assert.equal(readdirSync(mailbox).length, 0); // 3 < 5：压制
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("resolveWatchdogConfig：默认启用；文件阈值；env 开关压倒文件", () => {
	// 默认（无文件无 env）
	let cfg = resolveWatchdogConfig({});
	assert.equal(cfg.enabled, true);
	assert.equal(cfg.thresholds.overdueMin, 60);
	// 文件：一键关 + 阈值
	cfg = resolveWatchdogConfig({}, '{"enabled": false, "turnHungMin": 15}');
	assert.equal(cfg.enabled, false);
	assert.equal(cfg.thresholds.turnHungMin, 15);
	// env 覆盖文件
	cfg = resolveWatchdogConfig({ [WD_ENABLED_ENV_VAR]: "1" }, '{"enabled": false}');
	assert.equal(cfg.enabled, true);
	cfg = resolveWatchdogConfig({ PI_PPS_WD_TURN_HUNG_MIN: "25" }, '{"turnHungMin": 15}');
	assert.equal(cfg.thresholds.turnHungMin, 25);
	// 坏文件回退默认
	cfg = resolveWatchdogConfig({}, "{oops");
	assert.equal(cfg.enabled, true);
	assert.equal(cfg.thresholds.errBurst, 3);
});

test("runWatchdogTick：标注回路——annotateEventOnDisk 写回 events 文件", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedLedger(root, "origin-1", {
			"slow-1": { label: "slow-1", project: "demo", status: "running", lastAt: min(90) },
		});
		seedRegistry(root, [
			{ windowId: "@1", label: "slow-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_slow-1.jsonl", originSessionId: "origin-1" },
		]);
		seedOriginIdle(join(root, "s"), "origin-1");
		runWatchdogTick({ stateRoot: root, mailboxDir: mailbox, sessionsRoot: join(root, "s"), now: () => NOW });
		const [ev] = loadEvents(root);
		assert.ok(ev);
		assert.ok(annotateEventOnDisk(root, ev.id, "false-alarm"));
		const [marked] = loadEvents(root);
		assert.equal(marked.verdict, "false-alarm");
		// 幂等：重复标注不再写
		assert.ok(!annotateEventOnDisk(root, ev.id, "false-alarm"));
		// 未知 id 不写
		assert.ok(!annotateEventOnDisk(root, "wd-nope", "real"));
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});
