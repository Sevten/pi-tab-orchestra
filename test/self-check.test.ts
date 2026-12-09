import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync, realpathSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	ownExtensionDir,
	selfCheckExtension,
	userLevelExtensionLink,
} from "../core/self-check.ts";

function fakeHome(): { home: string; cleanup: () => void } {
	const home = mkdtempSync("/tmp/pps-selfcheck-home-");
	mkdirSync(join(home, ".pi", "agent", "extensions"), { recursive: true });
	return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/** 造一个「可加载的扩展目录」（index.ts 存在）。 */
function fakeExt(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync("/tmp/pps-selfcheck-ext-");
	writeFileSync(join(dir, "index.ts"), "export {};\n");
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("self-check: healthy install (loaded dir + user-level link both loadable) → ok", () => {
	const { home, cleanup } = fakeHome();
	const { dir, cleanup: c2 } = fakeExt();
	try {
		const link = join(home, ".pi", "agent", "extensions", "pi-tab-orchestra");
		symlinkSync(dir, link);
		const r = selfCheckExtension({
			env: { ...process.env, HOME: home },
			// ownExtensionDir 走真实 import.meta.url（本仓 code/），必然可加载——
			// 只需用户级链健康即全绿。
		});
		assert.equal(r.ok, true, r.problem);
		assert.equal(r.userLevelLink, link);
	} finally {
		cleanup();
		c2();
	}
});

test("self-check: user-level link missing → not ok, problem mentions restore command", () => {
	const { home, cleanup } = fakeHome();
	try {
		const r = selfCheckExtension({ env: { ...process.env, HOME: home } });
		assert.equal(r.ok, false);
		assert.match(r.problem, /user-level install link missing/);
		assert.match(r.problem, /ln -sfn/);
		assert.equal(r.userLevelLink, userLevelExtensionLink({ ...process.env, HOME: home }));
	} finally {
		cleanup();
	}
});

test("self-check: user-level link dangling (target deleted) → not ok", () => {
	const { home, cleanup } = fakeHome();
	const { dir, cleanup: c2 } = fakeExt();
	try {
		const link = join(home, ".pi", "agent", "extensions", "pi-tab-orchestra");
		symlinkSync(dir, link);
		rmSync(dir, { recursive: true, force: true }); // target gone → dangling
		const r = selfCheckExtension({ env: { ...process.env, HOME: home } });
		assert.equal(r.ok, false);
		assert.match(r.problem, /missing\/dangling/);
	} finally {
		cleanup();
		c2();
	}
});

test("self-check: link resolves to dir without index.ts → not ok (non-loadable)", () => {
	const { home, cleanup } = fakeHome();
	const empty = mkdtempSync("/tmp/pps-selfcheck-empty-");
	try {
		const link = join(home, ".pi", "agent", "extensions", "pi-tab-orchestra");
		symlinkSync(empty, link);
		const r = selfCheckExtension({ env: { ...process.env, HOME: home } });
		assert.equal(r.ok, false);
		assert.match(r.problem, /non-loadable/);
	} finally {
		cleanup();
		rmSync(empty, { recursive: true, force: true });
	}
});

test("self-check: ownExtensionDir is this repo code/ and is loadable", () => {
	const dir = ownExtensionDir();
	assert.ok(existsSync(join(dir, "index.ts")), `own dir should contain index.ts: ${dir}`);
	// worktree 隔离（guard 20）：worktree 路径无 /code 后缀——真实 import.meta.url
	// 语义 =「本仓工作副本目录」，正本仓 code/ 与 worktree 路径均合法（不硬编码
	// 本 worktree 名，按目录含 index.ts + 仓 basename 判）。
	const real = realpathSync(dir);
	assert.ok(
		real.endsWith("/code") || existsSync(join(real, ".git")) || readFileSync(join(real, "package.json"), "utf8").includes("pi-tab-orchestra"),
		`own dir should be this repo working copy: ${dir}`,
	);
});
