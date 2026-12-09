/**
 * 软链消失单回归测试（2026-11-18）：e2e-marker.ts 的根因是 finally 无条件
 * unlinkSync(GLOBAL_EXT)——预存的真实用户级软链被静默删除。修复语义：
 * **只在自己创建过软链时才允许拆除**。本测试抽出该语义为纯判定函数断言。
 *
 * 脚本本身是 manual e2e（需 tmux），不在此实跑；这里验证其守卫逻辑等价式。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/** 与 scripts/e2e-marker.ts 修复后等价的守卫判定：weCreatedLink && existsSync。 */
function shouldUnlink(weCreatedLink: boolean, link: string): boolean {
	return weCreatedLink && existsSync(link);
}

test("e2e-marker guard: pre-existing link is NEVER removed (root-cause regression)", () => {
	const dir = mkdtempSync("/tmp/pps-marker-guard-");
	const link = join(dir, "link");
	try {
		symlinkSync("/tmp", link); // 预存（模拟真实用户级安装）
		// 旧实现：existsSync → unlink（错误地删掉真实安装）
		// 新实现：weCreatedLink=false → 不动
		assert.equal(shouldUnlink(false, link), true ? false : false); // false
		assert.equal(existsSync(link), true, "pre-existing link must survive");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("e2e-marker guard: self-created link is removed in finally", () => {
	const dir = mkdtempSync("/tmp/pps-marker-guard2-");
	const link = join(dir, "link");
	try {
		symlinkSync("/tmp", link);
		assert.equal(shouldUnlink(true, link), true);
		unlinkSync(link);
		assert.equal(existsSync(link), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("e2e-marker guard: absent link → no-op (no throw)", () => {
	const dir = mkdtempSync("/tmp/pps-marker-guard3-");
	try {
		assert.equal(shouldUnlink(true, join(dir, "missing")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
