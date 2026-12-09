/**
 * 单 4（P1）回归：watchdog 与扩展代码版本对齐。
 *
 * 现场：用户 18:31 重载 pi，18:33 仍收到已退役的 `[silent-idle]` 旧格式告警——
 * watchdog 跑在**每个 origin pi 进程内**，重载不会触碰其它还活着的旧进程。
 *
 * 覆盖：
 *  1. 退役信号不再产生告警（信号面快照只有五信号；冷静数据也不评）；
 *  2. 版本不一致 → 拒绝发告警（并回调通知），一致 → 照常告警；
 *  3. 告警信封带产生它的版本；debug tick 行带版本戳与信号面清单。
 */

import "./setup-guard.ts";
import { fakeProcRoot } from "./u1-fixture.ts";
import { selfStartTicks, writeProcDeclare } from "../domain/proc-liveness.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWatchdogTick } from "../watchdog/watchdog.ts";
import { evaluateSignals, resolveThresholds } from "../domain/watchdog-core.ts";
import { listMailFor } from "../delivery/mailbox.ts";
import { WATCHDOG_SIGNAL_KINDS, computeCodeVersion, versionsDiffer } from "../core/version.ts";

const NOW = Date.parse("2026-11-08T12:00:00Z");
const min = (n: number): string => new Date(NOW - n * 60000).toISOString();

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-wdver-"));
}

function seedOriginIdle(sessionsRoot: string, originSessionId: string): void {
	const sub = join(sessionsRoot, "2026-11-01");
	mkdirSync(sub, { recursive: true });
	const f = join(sub, `2026-11-01T00-00-00Z_${originSessionId}.jsonl`);
	writeFileSync(f, "");
	utimesSync(f, new Date(NOW - 3600 * 1000), new Date(NOW - 3600 * 1000));
}

function seedSnapshot(root: string, sessionId: string, over: Record<string, unknown>): void {
	const dir = join(root, "ctl");
	mkdirSync(dir, { recursive: true });
	// U1: liveness = pid check. The seeded tab runs on THIS process's pid
	// (real /proc table) so its signals pass the four-step verification.

	writeFileSync(
		join(dir, `${sessionId}.status.json`),
		JSON.stringify({
			sessionId,
			label: `tab-${sessionId}`,
			project: "demo",
			dispatched: true,
			phase: "idle",
			pid: process.pid,
			startedTicks: selfStartTicks(),
			lastEventAt: min(60),
			failStreak: 0,
			...over,
		}),
	);
	writeProcDeclare({ pid: process.pid, startedAt: "t0", startedTicks: selfStartTicks()!, currentSession: sessionId }, root);
}

function seedRegistry(root: string, tabs: unknown[]): void {
	writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs }));
}

test("信号面快照：八个异常 kind（五信号 + 矩阵 A6/A7 + abn-turn-end；已退役信号不得复活）", () => {
	const kinds = new Set<string>(WATCHDOG_SIGNAL_KINDS);
	// 退化模式矩阵单（2026-12-02）：tool-loop / output-repetition 为矩阵批准的新 A 类信号
	// watchdog-abn-turn-end 单（2026-12-08）：abn-turn-end 为 turn-hung 孪生（截断类收尾→idle 盲窗）
	assert.deepEqual([...kinds].sort(), ["abn-turn-end", "err-burst", "out-stuck", "output-repetition", "provider-error", "tool-loop", "tool-void-burst", "turn-hung"]);
	for (const retired of ["silent-idle", "age-overlong", "turns-overmany", "ctx-near-compact", "long-command", "overdue"]) {
		assert.ok(!kinds.has(retired), `退役信号不得出现在信号面：${retired}`);
	}
});

test("退役状态类数据不产生任何信号：idle 静默 60min、999 轮、ctx 99%、单命令 40min、回执超时", () => {
	const signals = evaluateSignals(
		[
			{
				originSessionId: "origin-1",
				updatedAt: min(1),
				tabs: {
					"tab-old": { label: "tab-old", project: "demo", status: "running", lastAt: min(1800), pendingQuestions: 3 },
				},
			},
		],
		[
			{
				sessionId: "tab-old",
				label: "tab-old",
				project: "demo",
				dispatched: true,
				phase: "idle", // idle 静默 = silent-idle（已退役）：绝不报
				lastEventAt: min(60),
				turnCount: 999,
				ctxPercent: 0.99,
				currentTool: { name: "bash", startedAt: min(40) }, // long-command（已退役）
				failStreak: 0,
				voidStreak: 0,
				errorStreak: 0,
			},
		] as never,
		resolveThresholds({}),
		NOW,
	);
	assert.deepEqual(signals, [], "退役状态提醒类必须零输出（它们只在看板上呈现）");
});

test("版本不一致 → 拒绝发告警 + 回调通知（自退由 startWatchdog 停 ticker）", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		// 造一个「本该告警」的场景：turn-hung（非空闲相位 45min 无事件）
		seedSnapshot(root, "slow-1", { phase: "streaming", lastEventAt: min(45) });
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-slow-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_slow-1.jsonl", dispatched: true },
			{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_origin-1.jsonl", role: "pm" },
		]);
		seedOriginIdle(join(root, "sessions"), "origin-1");
		const logs: string[] = [];
		const drifts: Array<{ loaded: string; onDisk: string }> = [];
		runWatchdogTick({
			stateRoot: root,
			mailboxDir: mailbox,
			sessionsRoot: join(root, "sessions"),
			now: () => NOW,
			log: (m) => logs.push(m),
			version: "aaaaaaa", // 本进程加载的旧版
			versionNow: () => "bbbbbbb", // 磁盘已升级
			onVersionDrift: (loaded, onDisk) => drifts.push({ loaded, onDisk }),
		});
		assert.equal(listMailFor(mailbox, "origin-1").length, 0, "版本不一致时绝不发告警（不发电噪音）");
		assert.equal(drifts.length, 1, "回调通知一次（用户据此重载 pi）");
		assert.deepEqual(drifts[0], { loaded: "aaaaaaa", onDisk: "bbbbbbb" });
		assert.ok(logs.some((l) => l.includes("version drift") && l.includes("aaaaaaa") && l.includes("bbbbbbb")), logs.join("|"));
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("P1 同 SHA 仅磁盘 dirty（另一 tab 正在改代码）→ 不自停、照常告警、无漂移回调", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedSnapshot(root, "slow-2", { phase: "streaming", lastEventAt: min(45) });
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-slow-2", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_slow-2.jsonl", dispatched: true },
			{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_origin-1.jsonl", role: "pm" },
		]);
		seedOriginIdle(join(root, "sessions"), "origin-1");
		const drifts: { loaded: string; onDisk: string }[] = [];
		runWatchdogTick({
			stateRoot: root,
			mailboxDir: mailbox,
			sessionsRoot: join(root, "sessions"),
			now: () => NOW,
			version: "bdf40da",
			versionNow: () => "bdf40da+dirty", // 另一 tab 正在写代码
			onVersionDrift: (loaded, onDisk) => drifts.push({ loaded, onDisk }),
		});
		assert.equal(drifts.length, 0, "dirty 不触发漂移回调");
		assert.equal(listMailFor(mailbox, "origin-1").length, 1, "监督不瞎：异常照常告警");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("版本一致 → 照常告警；信封带版本、tick 行带版本戳与信号面清单", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedSnapshot(root, "slow-2", { phase: "streaming", lastEventAt: min(45) });
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-slow-2", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_slow-2.jsonl", dispatched: true },
			{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_origin-1.jsonl", role: "pm" },
		]);
		seedOriginIdle(join(root, "sessions"), "origin-1");
		const logs: string[] = [];
		runWatchdogTick({
			stateRoot: root,
			mailboxDir: mailbox,
			sessionsRoot: join(root, "sessions"),
			now: () => NOW,
			log: (m) => logs.push(m),
			version: "v-test-1",
			versionNow: () => "v-test-1",
		});
		const mails = listMailFor(mailbox, "origin-1");
		assert.equal(mails.length, 1, "版本一致时正常告警");
		const sys = mails[0]!.delivery?.system as { type?: string; version?: string } | undefined;
		assert.equal(sys?.type, "watchdog");
		assert.equal(sys?.version, "v-test-1", "信封带产生它的版本（旧格式一眼可辨）");
		const tickLog = logs.find((l) => l.includes("tick @"));
		assert.ok(tickLog, logs.join("|"));
		assert.match(tickLog!, /version=v-test-1/);
		assert.match(tickLog!, /signals=\[err-burst,provider-error,tool-void-burst,out-stuck,turn-hung,tool-loop,output-repetition,abn-turn-end\]/);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("versionsDiffer：unknown 不参与对账（测不出来 ≠ 版本不一致）", () => {
	assert.equal(versionsDiffer("aaaaaaa", "aaaaaaa"), false);
	assert.equal(versionsDiffer("aaaaaaa", "bbbbbbb"), true);
	assert.equal(versionsDiffer("unknown", "bbbbbbb"), false);
	assert.equal(versionsDiffer("aaaaaaa", "unknown"), false);
	assert.equal(versionsDiffer("aaaaaaa+dirty", "aaaaaaa"), false, "P1：同 SHA 仅工作树脏 ≠ 漂移（别的 tab 在改代码不该让 watchdog 失明）");
	assert.equal(versionsDiffer("aaaaaaa", "aaaaaaa+dirty"), false, "P1：磁盘 dirty 同理不算漂移");
	assert.equal(versionsDiffer("aaaaaaa+dirty", "aaaaaaa+dirty"), false);
	assert.equal(versionsDiffer("aaaaaaa+dirty", "bbbbbbb+dirty"), true, "SHA 真不同仍算漂移");
	const v = computeCodeVersion();
	assert.ok(typeof v === "string" && v.length > 0);
});
