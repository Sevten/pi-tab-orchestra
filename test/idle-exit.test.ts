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
	writeTombstoneMail,
} from "../idle-exit.ts";
import { listMailFor } from "../mailbox.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-idle-"));
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

test("idle timeout defaults to 30 minutes", () => {
	assert.deepEqual(resolveIdleConfig({}), { minutes: DEFAULT_IDLE_MINUTES, warnings: [] });
	assert.equal(DEFAULT_IDLE_MINUTES, 30);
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
/* Tombstone mail                                                      */
/* ------------------------------------------------------------------ */

test("self-exit mails a tombstone the origin can read", () => {
	const dir = tempDir();
	try {
		const ok = writeTombstoneMail({
			originSessionId: "sess-origin",
			tabSessionId: "sess-tab-1",
			tabLabel: "api-abc",
			tabProject: "api",
			idleMinutes: 30,
			mailboxDir: dir,
			exitedAt: "2026-11-05T12:00:00.000Z",
		});
		assert.equal(ok, true);
		const mine = listMailFor(dir, "sess-origin");
		assert.equal(mine.length, 1);
		// 补录十七（§8-4）：tombstone 迁入统一队列——delivery 信封（系统通知）
		assert.equal(mine[0].kind, "delivery");
		assert.equal(mine[0].delivery?.kind, "系统通知");
		assert.equal(mine[0].delivery?.system?.type, "tombstone");
		assert.equal(mine[0].delivery?.system?.sessionId, "sess-tab-1");
		assert.equal(mine[0].delivery?.system?.exitedAt, "2026-11-05T12:00:00.000Z");
		assert.equal(mine[0].delivery?.system?.idleMinutes, 30);
		assert.equal(mine[0].from.label, "api-abc");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("no origin means no tombstone (returns false, writes nothing)", () => {
	const dir = tempDir();
	try {
		assert.equal(
			writeTombstoneMail({
				originSessionId: "",
				tabSessionId: "s",
				tabLabel: "l",
				tabProject: "p",
				idleMinutes: 30,
				mailboxDir: dir,
			}),
			false,
		);
		assert.equal(listMailFor(dir, "sess-origin").length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
