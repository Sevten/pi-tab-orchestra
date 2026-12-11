/**
 * unattended per-project persistence (user decision 2026-12-11, taskbook
 * TASKBOOK-unattended-per-project.md): the per-project map file
 * `<state-root>/unattended-projects.json` is the source of truth — per-project
 * isolation, cross-process visibility (mtime low-frequency reread), no silent
 * reset on restart, env as first-run default only, fail-safe off on read error.
 * Regression locks R1–R7.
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
	isUnattendedForProject,
	setUnattendedForProject,
	resetUnattendedForTest,
	resetUnattendedMemoryForTest,
	readUnattendedMap,
	unattendedMapFilePath,
	refreshUnattendedFromDisk,
} from "../domain/unattended.ts";

const PA = "/tmp/proj-a";
const PB = "/tmp/proj-b";

function freshRoot(): string {
	return mkdtempSync(join(tmpdir(), "pps-unat-persist-"));
}

/** Read trace events (state root events/ dir; grep unattended-set lines). */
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

describe("unattended-per-project 回归锁", () => {
	test("R1: 设 A on → 盘文件 A=true → 新实例 init 读盘为 on（重启/版本漂移不静默重置）", () => {
		const root = freshRoot();
		try {
			resetUnattendedMemoryForTest();
			delete process.env[UNATTENDED_ENV_VAR];
			setUnattendedForProject(true, PA, "user:/unattended", root);
			const map = readUnattendedMap(root);
			assert.ok(map, "盘文件存在");
			assert.equal(map.projects[PA].unattended, true, "盘文件 A true");
			assert.equal(map.projects[PA].project, PA, "条目带 project 字段");
			// Simulate a fresh process: memory zeroed (disk kept), then init
			resetUnattendedMemoryForTest();
			initUnattendedFromEnv(PA, {}, root);
			assert.equal(isUnattendedForProject(PA), true, "新实例读盘为 on");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R2: A 设 off → env=1 再 init → 仍 off（文件优先于 env，用户显式优先）", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			setUnattendedForProject(false, PA, "user:/unattended", root);
			initUnattendedFromEnv(PA, { [UNATTENDED_ENV_VAR]: "1" }, root);
			assert.equal(isUnattendedForProject(PA), false, "文件 off 压过 env=1");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R3: 无文件 + env=1 → init 得 on 且落盘 by=env-init；无 env → off by=default", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			initUnattendedFromEnv(PA, { [UNATTENDED_ENV_VAR]: "1" }, root);
			assert.equal(isUnattendedForProject(PA), true, "env=1 首次缺省 on");
			const disk = readUnattendedMap(root);
			assert.ok(disk, "文件已落盘");
			assert.equal(disk.projects[PA].unattended, true);
			assert.equal(disk.projects[PA].by, "env-init", "署名 env-init");
			assert.ok(disk.projects[PA].updatedAt, "updatedAt 存在");
		} finally {
			resetUnattendedForTest(root);
		}
		const root2 = freshRoot();
		try {
			resetUnattendedForTest(root2);
			delete process.env[UNATTENDED_ENV_VAR];
			initUnattendedFromEnv(PA, {}, root2);
			assert.equal(isUnattendedForProject(PA), false, "无 env 缺省 off");
			assert.equal(readUnattendedMap(root2)?.projects[PA].by, "default");
		} finally {
			resetUnattendedForTest(root2);
		}
	});

	test("R4: 盘文件损坏 JSON → fail-safe off + 留痕", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			setUnattendedForProject(true, PA, "user:/unattended", root); // first on
			writeFileSync(unattendedMapFilePath(root), "{broken json");
			resetUnattendedMemoryForTest();
			initUnattendedFromEnv(PA, {}, root);
			assert.equal(isUnattendedForProject(PA), false, "损坏文件 fail-safe off");
			assert.ok(traces(root).some((l) => l.includes("fail-safe")), "留痕含 fail-safe");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R5: 跨进程可见——B 进程 set 后 A 进程 1 tick refresh 拿到新值（on 与 off 双向）", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			delete process.env[UNATTENDED_ENV_VAR];
			// Process A: init (no file -> default off seeded) + refresh
			initUnattendedFromEnv(PA, {}, root);
			refreshUnattendedFromDisk(root);
			assert.equal(isUnattendedForProject(PA), false);
			// Process B (same disk): set on
			setUnattendedForProject(true, PA, "user:/unattended", root);
			// Process A next tick: mtime changed -> reload
			refreshUnattendedFromDisk(root);
			assert.equal(isUnattendedForProject(PA), true, "1 tick 内跨进程可见");
			// Reverse: B sets off, A sees it too
			setUnattendedForProject(false, PA, "user:/unattended", root);
			refreshUnattendedFromDisk(root);
			assert.equal(isUnattendedForProject(PA), false, "off 同样跨进程可见");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R6: 项目隔离——A on、B off，同根文件互不影响，读取各取各值", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			setUnattendedForProject(true, PA, "user:/unattended", root);
			setUnattendedForProject(false, PB, "user:/unattended", root);
			assert.equal(isUnattendedForProject(PA), true, "A on");
			assert.equal(isUnattendedForProject(PB), false, "B off");
			const map = readUnattendedMap(root);
			assert.equal(Object.keys(map!.projects).length, 2, "两个条目同文件");
			assert.equal(map!.projects[PA].unattended, true);
			assert.equal(map!.projects[PB].unattended, false);
			// A refresh does not touch B's value
			refreshUnattendedFromDisk(root);
			assert.equal(isUnattendedForProject(PA), true);
			assert.equal(isUnattendedForProject(PB), false);
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R7: 无条目项目读值 off；文件消失 fail-closed off（防手删后残留 on）", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			setUnattendedForProject(true, PA, "user:/unattended", root);
			assert.equal(isUnattendedForProject(PB), false, "无条目项目 off");
			// Simulate external deletion
			unlinkSync(unattendedMapFilePath(root));
			refreshUnattendedFromDisk(root);
			assert.equal(isUnattendedForProject(PA), false, "文件消失 fail-closed off");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("R8: 零兼容——旧的单文件 unattended.json 不再被读", () => {
		const root = freshRoot();
		try {
			resetUnattendedForTest(root);
			// Write the retired global file with on; the new module must ignore it.
			writeFileSync(join(root, "unattended.json"), JSON.stringify({ unattended: true, updatedAt: "", by: "user:/unattended" }));
			delete process.env[UNATTENDED_ENV_VAR];
			initUnattendedFromEnv(PA, {}, root);
			assert.equal(isUnattendedForProject(PA), false, "旧文件不生效（缺省 off）");
			const map = readUnattendedMap(root);
			assert.ok(map, "新 map 文件已建（无条目项目缺省落盘）");
			assert.equal(map.projects[PA]?.unattended, false, "PA 条目来自缺省 off，非旧文件迁移");
			assert.equal(map.projects[PA]?.by, "default", "署名 default（非旧文件内容）");
		} finally {
			resetUnattendedForTest(root);
		}
	});
});
