/**
 * unattended 状态持久化（2026-12-03 拍板，规格 docs/TASKBOOK-unattended-persist.md §改动要求 7）：
 * 落盘 `<state-root>/unattended.json` 为真值源——跨进程可见（mtime 低频重读）、
 * 重启/版本漂移不静默重置、env 降级为首次缺省、读盘失败 fail-safe off 留痕。
 * 5 项回归锁（R1–R5）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, unlinkSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	UNATTENDED_ENV_VAR,
	initUnattendedFromEnv,
	isUnattended,
	setUnattended,
	resetUnattendedForTest,
	resetUnattendedMemoryForTest,
	readUnattendedState,
	unattendedFilePath,
	refreshUnattendedFromDisk,
} from "../domain/unattended.ts";

function freshRoot(): string {
	return mkdtempSync(join(tmpdir(), "pps-unat-persist-"));
}

/** 读事件留痕（state root events/events.jsonl 或直接 grep）。 */
function traces(root: string): string[] {
	const p = join(root, "events");
	if (!existsSync(p)) return [];
	const out: string[] = [];
	const walk = (d: string): void => {
		for (const e of readdirSync(d, { withFileTypes: true }) as Dirent[]) {
			const full = join(d, e.name);
			if (e.isDirectory()) walk(full);
			else if (e.name.endsWith(".jsonl")) {
				for (const line of readFileSync(full, "utf8").split("\n")) {
					if (line.includes("unattended-set")) out.push(line);
				}
			}
		}
	};
	walk(p);
	return out;
}

describe("unattended-persist 回归锁", () => {
	test("R1: 设 on → 盘文件 true → 新实例 init 读盘为 on（重启/版本漂移不静默重置）", () => {
		const root = freshRoot();
		try {
			resetUnattendedMemoryForTest();
			delete process.env[UNATTENDED_ENV_VAR];
			setUnattended(true, "user:/unattended", root);
			const disk = readUnattendedState(root);
			assert.ok(disk, "盘文件存在");
			assert.equal(disk.unattended, true, "盘文件 true");
			// 模拟新进程：仅内存回零（盘保留）后 init
			resetUnattendedMemoryForTest();
			initUnattendedFromEnv({}, root);
			assert.equal(isUnattended(), true, "新实例读盘为 on");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R2: 设 off → env=1 再 init → 仍 off（文件优先于 env，用户显式优先）", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			setUnattended(false, "user:/unattended", root);
			initUnattendedFromEnv({ [UNATTENDED_ENV_VAR]: "1" }, root);
			assert.equal(isUnattended(), false, "文件 off 压过 env=1");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R3: 无文件 + env=1 → init 得 on 且文件落盘 by=env-init", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			initUnattendedFromEnv({ [UNATTENDED_ENV_VAR]: "1" }, root);
			assert.equal(isUnattended(), true, "env=1 首次缺省 on");
			const disk = readUnattendedState(root);
			assert.ok(disk, "文件已落盘");
			assert.equal(disk.unattended, true);
			assert.equal(disk.by, "env-init", "署名 env-init");
			assert.ok(disk.updatedAt, "updatedAt 存在");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R4: 盘文件损坏 JSON → fail-safe off + 留痕", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			setUnattended(true, "user:/unattended", root); // 先 on
			writeFileSync(unattendedFilePath(root), "{broken json");
			initUnattendedFromEnv({}, root);
			assert.equal(isUnattended(), false, "损坏文件 fail-safe off");
			assert.ok(traces(root).some((l) => l.includes("fail-safe")), "留痕含 fail-safe");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R5: setUnattended 后第二实例（同盘）低频重读 1 tick 内拿到新值", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			delete process.env[UNATTENDED_ENV_VAR];
			// 进程 A：init（无文件 → 缺省 off 落盘）并 refresh 一次
			initUnattendedFromEnv({}, root);
			refreshUnattendedFromDisk(root);
			assert.equal(isUnattended(), false);
			// 进程 B（同盘）：set on
			setUnattended(true, "user:/unattended", root);
			// 进程 A 下一 tick：mtime 变 → 重载
			refreshUnattendedFromDisk(root);
			assert.equal(isUnattended(), true, "1 tick 内跨进程可见");
			// 反向：B 设 off，A 下一 tick 同样可见
			setUnattended(false, "user:/unattended", root);
			refreshUnattendedFromDisk(root);
			assert.equal(isUnattended(), false, "off 同样跨进程可见");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("文件消失 → fail-closed off（防手删后残留 on）", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			setUnattended(true, "user:/unattended", root);
			// 模拟外部删除
			unlinkSync(unattendedFilePath(root));
			refreshUnattendedFromDisk(root);
			assert.equal(isUnattended(), false, "文件消失 fail-closed off");
		} finally {
			resetUnattendedForTest(root);
		}
	});
});
