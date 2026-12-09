import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_IDLE_MINUTES,
	IDLE_CONFIG_FILE,
	IDLE_ENV_VAR,
	IdleWatchdog,
	resolveIdleConfig,
	tombstoneEventText,
} from "../infra/idle-exit.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-idle-"));
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

test("idle timeout defaults to 30 minutes", () => {
	assert.deepEqual(resolveIdleConfig({}), { minutes: DEFAULT_IDLE_MINUTES, warnings: [] });
	assert.equal(DEFAULT_IDLE_MINUTES, 1440); // 2026-11-11 晨会拍板：默认放宽 24h（env/文件可调语义保留）
});

test("env overrides the file; 0 disables", () => {
	assert.equal(resolveIdleConfig({ envRaw: "5", fileRaw: '{"idleTimeoutMinutes":20}' }).minutes, 5);
	assert.equal(resolveIdleConfig({ envRaw: "0" }).minutes, 0);
	assert.equal(resolveIdleConfig({ fileRaw: '{"idleTimeoutMinutes":0}' }).minutes, 0);
});

test("file config is honoured", () => {
	assert.equal(resolveIdleConfig({ fileRaw: '{"idleTimeoutMinutes":20}' }).minutes, 20);
	// unrelated keys in the file are not an error
	assert.equal(resolveIdleConfig({ fileRaw: '{"other":1}' }).minutes, DEFAULT_IDLE_MINUTES);
});

test("bad config warns instead of silently changing the user's setting", () => {
	const bad = resolveIdleConfig({ envRaw: "soon" });
	assert.equal(bad.minutes, DEFAULT_IDLE_MINUTES);
	assert.equal(bad.warnings.length, 1);
	assert.match(bad.warnings[0], new RegExp(IDLE_ENV_VAR));

	const neg = resolveIdleConfig({ envRaw: "-5" });
	assert.equal(neg.minutes, DEFAULT_IDLE_MINUTES);
	assert.equal(neg.warnings.length, 1);

	const junk = resolveIdleConfig({ fileRaw: "not json" });
	assert.equal(junk.minutes, DEFAULT_IDLE_MINUTES);
	assert.match(junk.warnings[0], new RegExp(IDLE_CONFIG_FILE));

	const wrongType = resolveIdleConfig({ fileRaw: '{"idleTimeoutMinutes":"20"}' });
	assert.equal(wrongType.minutes, DEFAULT_IDLE_MINUTES);
	assert.equal(wrongType.warnings.length, 1);
});

/* ------------------------------------------------------------------ */
/* Watchdog                                                            */
/* ------------------------------------------------------------------ */

function makeWatchdog(minutes = 30, start = 0) {
	let now = start;
	const exits: number[] = [];
	const wd = new IdleWatchdog({ minutes, now: () => now, onExpire: () => exits.push(now) });
	return { wd, exits, advance: (ms: number) => (now += ms), now: () => now };
}

const MIN = 60_000;

test("an unarmed watchdog never fires (a tab that never returned stays)", () => {
	const { wd, exits, advance } = makeWatchdog(30);
	advance(24 * 60 * MIN);
	assert.equal(wd.check(true), false);
	assert.equal(exits.length, 0);
	assert.equal(wd.isArmed, false);
	assert.equal(wd.remainingMinutes, null);
});

test("armed watchdog fires once after the timeout", () => {
	const { wd, exits, advance } = makeWatchdog(30);
	wd.arm();
	assert.equal(wd.isArmed, true);
	assert.equal(wd.remainingMinutes, 30);
	advance(29 * MIN);
	assert.equal(wd.check(true), false);
	assert.equal(wd.remainingMinutes, 1);
	advance(2 * MIN);
	assert.equal(wd.check(true), true);
	assert.equal(exits.length, 1);
	// one-shot: a failing onExit must not loop the suicide
	assert.equal(wd.check(true), false);
	assert.equal(exits.length, 1);
});

test("any message resets the timer", () => {
	const { wd, exits, advance } = makeWatchdog(30);
	wd.arm();
	advance(29 * MIN);
	wd.touch();
	assert.equal(wd.remainingMinutes, 30);
	advance(29 * MIN);
	assert.equal(wd.check(true), false);
	assert.equal(exits.length, 0);
});

test("a busy tab is never killed; being busy counts as activity", () => {
	const { wd, exits, advance } = makeWatchdog(30);
	wd.arm();
	advance(100 * MIN);
	assert.equal(wd.check(false), false); // still working
	assert.equal(exits.length, 0);
	// the busy spell reset the clock: idle time now starts from here
	advance(29 * MIN);
	assert.equal(wd.check(true), false);
	advance(2 * MIN);
	assert.equal(wd.check(true), true);
	assert.equal(exits.length, 1);
});

test("minutes=0 disables the watchdog entirely", () => {
	const { wd, exits, advance } = makeWatchdog(0);
	assert.equal(wd.enabled, false);
	wd.arm();
	assert.equal(wd.isArmed, false);
	advance(60 * MIN);
	assert.equal(wd.check(true), false);
	assert.equal(exits.length, 0);
});

test("re-arming (a second return) restarts the countdown; stop disarms", () => {
	const { wd, advance } = makeWatchdog(30);
	wd.arm();
	advance(20 * MIN);
	wd.arm();
	assert.equal(wd.remainingMinutes, 30);
	wd.stop();
	assert.equal(wd.isArmed, false);
	advance(60 * MIN);
	assert.equal(wd.check(true), false);
});

test("touch before arming does nothing (no phantom arming)", () => {
	const { wd } = makeWatchdog(30);
	wd.touch();
	assert.equal(wd.isArmed, false);
});

/* ------------------------------------------------------------------ */
/* Tombstone → 看板事件（§8 §15 定稿：不寄信封）                        */
/* ------------------------------------------------------------------ */

test("tombstoneEventText：机械事实一行（不寄信封，由调用方落 system 事件）", () => {
	const text = tombstoneEventText({ tabLabel: "api-abc", idleMinutes: 5, exitedAt: "2026-11-05T12:00:00.000Z" });
	assert.match(text, /\[tab 自退 api-abc\]/);
	assert.match(text, /空闲 5 分钟/);
	assert.match(text, /2026-11-05T12:00:00.000Z/);
});
