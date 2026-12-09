/**
 * budget override persistence (2026-12-08 user decision, spec docs/TASKBOOK-budget-override-persist.md):
 * `<state-root>/budget.json` is the source of truth — cross-process visibility (mtime-gated reload),
 * restart/window-switch keeps the override, init writes a default-null file when missing,
 * corrupt JSON fails safe to null with an event trace. Regression locks R1–R6.
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, unlinkSync, rmSync, utimesSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BUDGET_OVERRIDE_FILE_NAME,
	budgetOverrideFilePath,
	budgetOverrideSource,
	initBudgetOverrideFromDisk,
	getBudgetOverride,
	readBudgetOverrideState,
	refreshBudgetOverrideFromDisk,
	resetBudgetOverrideForTest,
	resetBudgetOverrideMemoryForTest,
	setBudgetOverride,
	writeBudgetOverrideState,
	effectiveCountBudget,
	DEFAULT_BASH_BUDGET,
} from "../domain/bash-budget.ts";

function freshRoot(): string {
	return mkdtempSync(join(tmpdir(), "pps-budget-persist-"));
}

/** Read event traces (state root events dir, grep budget-set). */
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
					if (line.includes("budget-set")) out.push(line);
				}
			}
		}
	};
	walk(p);
	return out;
}

describe("budget-override-persist 回归锁", () => {
	test("R1: set → 盘文件写入 → 新实例 init 读盘同值（重启/切窗模拟）", () => {
		const root = freshRoot();
		try {
			resetBudgetOverrideMemoryForTest();
			setBudgetOverride({ count: "off", timeMs: "off" }, "user:/budget", root);
			const disk = readBudgetOverrideState(root);
			assert.ok(disk, "disk file exists");
			assert.deepEqual(disk.override, { count: "off", timeMs: "off" });
			// simulate a new process: memory zeroed, disk kept, then init
			resetBudgetOverrideMemoryForTest();
			initBudgetOverrideFromDisk(root);
			assert.deepEqual(getBudgetOverride(), { count: "off", timeMs: "off" }, "disk is truth after restart");
			// gate behavior follows the override
			assert.equal(effectiveCountBudget(getBudgetOverride(), DEFAULT_BASH_BUDGET), "off");
		} finally {
			resetBudgetOverrideForTest(root);
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("R2: 损坏 JSON → fail-safe null + read-error 事件留痕", () => {
		const root = freshRoot();
		try {
			resetBudgetOverrideMemoryForTest();
			writeFileSync(budgetOverrideFilePath(root), "{not-json");
			initBudgetOverrideFromDisk(root);
			assert.equal(getBudgetOverride(), null, "corrupt file fails safe to null");
			assert.ok(traces(root).some((l) => l.includes("read-error")), "read-error traced");
		} finally {
			resetBudgetOverrideForTest(root);
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("R3: off 持久化且豁免行为不变（off 维度 exempt 直接放行）", () => {
		const root = freshRoot();
		try {
			resetBudgetOverrideMemoryForTest();
			setBudgetOverride({ count: "off" }, "user:/budget", root);
			assert.equal(existsSync(budgetOverrideFilePath(root)), true, "file written");
			resetBudgetOverrideMemoryForTest();
			initBudgetOverrideFromDisk(root);
			assert.deepEqual(getBudgetOverride(), { count: "off" });
			assert.equal(effectiveCountBudget(getBudgetOverride(), DEFAULT_BASH_BUDGET), "off");
		} finally {
			resetBudgetOverrideForTest(root);
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("R4: /budget on（null）也持久化——盘文件在场且存 null，不被删除（锁：null 也落盘）", () => {
		const root = freshRoot();
		try {
			resetBudgetOverrideMemoryForTest();
			setBudgetOverride({ count: "off" }, "user:/budget", root);
			setBudgetOverride(null, "user:/budget", root); // /budget on
			const disk = readBudgetOverrideState(root);
			assert.ok(disk, "file still present (disk is truth either way)");
			assert.equal(disk.override, null, "stored as null");
			resetBudgetOverrideMemoryForTest();
			initBudgetOverrideFromDisk(root);
			assert.equal(getBudgetOverride(), null, "restart keeps default(null) from disk");
			// storage normalization lock: {} and null are the same, stored as null
			writeBudgetOverrideState({ override: {}, updatedAt: new Date().toISOString(), by: "test" }, root);
			initBudgetOverrideFromDisk(root);
			assert.equal(getBudgetOverride(), null, "{} read back as null (semantic equivalence)");
		} finally {
			resetBudgetOverrideForTest(root);
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("R5: 跨进程可见——mtime+size 复合戳，同毫秒双写也可区分（快机加固锁）", () => {
		const root = freshRoot();
		try {
			resetBudgetOverrideMemoryForTest();
			initBudgetOverrideFromDisk(root);
			assert.equal(getBudgetOverride(), null);
			// no change: refresh is a no-op (stamp unchanged)
			refreshBudgetOverrideFromDisk(root);
			assert.equal(getBudgetOverride(), null);
			// another process writes the disk; force same-millisecond as the init write
			// (fast-machine race: mtimeMs alone cannot distinguish, size must break the tie)
			const p = budgetOverrideFilePath(root);
			// pin both file versions to the same mtime to simulate same-ms double write;
			// second same-pinned write cycle establishes lastStamp on the pinned mtime
			writeBudgetOverrideState({ override: null, updatedAt: new Date().toISOString(), by: "default" }, root);
			utimesSync(p, 1700000000000 / 1000, 1700000000000 / 1000);
			refreshBudgetOverrideFromDisk(root);
			assert.equal(getBudgetOverride(), null, "default(null) loaded, stamp = pinned mtime");
			// cross-process write with same pinned mtime but different size (longer by/bodies)
			writeBudgetOverrideState({ override: { count: 10 }, updatedAt: new Date().toISOString(), by: "user:/budget-other-process" }, root);
			utimesSync(p, 1700000000000 / 1000, 1700000000000 / 1000);
			refreshBudgetOverrideFromDisk(root);
			assert.deepEqual(getBudgetOverride(), { count: 10 }, "same-ms write with different size is visible (size breaks mtime tie)");
			assert.equal(budgetOverrideSource(), "user:/budget-other-process");
			// file disappears: fail-closed to null, traced
			unlinkSync(p);
			refreshBudgetOverrideFromDisk(root);
			assert.equal(getBudgetOverride(), null, "missing file fails closed to null");
			assert.ok(traces(root).some((l) => l.includes("missing-file")), "missing-file traced");
		} finally {
			resetBudgetOverrideForTest(root);
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("R6: init 无文件 → 落盘缺省 null（文件永久在场，null 也是真值）+ set 落盘失败内存不回摆", () => {
		const root = freshRoot();
		try {
			resetBudgetOverrideMemoryForTest();
			initBudgetOverrideFromDisk(root);
			assert.equal(existsSync(budgetOverrideFilePath(root)), true, "default file written");
			assert.equal(readBudgetOverrideState(root)?.override, null);
			// write failure path: make the target dir unwritable via a file blocking the path
			resetBudgetOverrideMemoryForTest();
			const blocked = join(freshRoot());
			writeFileSync(join(blocked, "x"), "x");
			// budget.json path parent exists; simulate write failure by pointing root at a file path
			const fileRoot = join(blocked, "x");
			setBudgetOverride({ count: 5 }, "user:/budget", fileRoot as unknown as string);
			assert.deepEqual(getBudgetOverride(), { count: 5 }, "in-memory value still applies on persist failure");
		} finally {
			resetBudgetOverrideForTest(root);
			rmSync(root, { recursive: true, force: true });
		}
	});
});
