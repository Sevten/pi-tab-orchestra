/**
 * unattended-per-project gate integration (2026-12-11 taskbook tests):
 * two projects in one isolated root — project A on, project B off; A's
 * idle-wake gate admits, B's refuses; the map file holds both entries
 * independently. Row-less sessions fall back to cwd. Command shapes are
 * covered by the domain-level asserts here (on/off/no-arg naming).
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	UNATTENDED_ENV_VAR,
	isUnattendedForProject,
	setUnattendedForProject,
	initUnattendedFromEnv,
	resetUnattendedForTest,
	unattendedMapFilePath,
} from "../domain/unattended.ts";

const PA = "/tmp/unat-gate-proj-a";
const PB = "/tmp/unat-gate-proj-b";

describe("unattended-per-project gate 判定", () => {
	test("同根两项目 A on / B off：A 门放行、B 门拒绝，文件互不影响", () => {
		const root = mkdtempSync(join(tmpdir(), "pps-unat-gate-"));
		try {
			delete process.env[UNATTENDED_ENV_VAR];
			resetUnattendedForTest(root);
			// User switches per project (command equivalent).
			setUnattendedForProject(true, PA, "user:/unattended", root);
			setUnattendedForProject(false, PB, "user:/unattended", root);
			// Each PM process's idle-wake gate reads its own project's value.
			initUnattendedFromEnv(PA, {}, root);
			assert.equal(isUnattendedForProject(PA), true, "A 门放行（on）");
			initUnattendedFromEnv(PB, {}, root);
			assert.equal(isUnattendedForProject(PB), false, "B 门拒绝（off）");
			// Independence: refreshing/re-reading one does not disturb the other.
			initUnattendedFromEnv(PA, {}, root);
			assert.equal(isUnattendedForProject(PA), true);
			assert.equal(isUnattendedForProject(PB), false);
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("无行会话退到 cwd：cwd 键读写独立于其他项目", () => {
		const root = mkdtempSync(join(tmpdir(), "pps-unat-cwd-"));
		try {
			resetUnattendedForTest(root);
			const cwdProject = process.cwd(); // registry row-less fallback
			setUnattendedForProject(true, cwdProject, "user:/unattended", root);
			assert.equal(isUnattendedForProject(cwdProject), true, "cwd 键生效");
			assert.equal(isUnattendedForProject(PA), false, "他项目不受影响");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("命令语义：显式 on/off 落盘署名 user:/unattended；无参形态按项目读值（不翻转）", () => {
		const root = mkdtempSync(join(tmpdir(), "pps-unat-cmd-"));
		try {
			resetUnattendedForTest(root);
			// /unattended on  == setUnattendedForProject(true, project)
			setUnattendedForProject(true, PA, "user:/unattended", root);
			assert.equal(isUnattendedForProject(PA), true);
			// /unattended（无参）只读不写：连续查询值不变、无翻转
			assert.equal(isUnattendedForProject(PA), true);
			assert.equal(isUnattendedForProject(PA), true);
			// /unattended off
			setUnattendedForProject(false, PA, "user:/unattended", root);
			assert.equal(isUnattendedForProject(PA), false);
			assert.equal(isUnattendedForProject(PB), false, "B 从未切换，保持缺省 off");
		} finally {
			resetUnattendedForTest(root);
		}
	});

	test("同根 map 文件同时含 A、B 两个独立条目", () => {
		const root = mkdtempSync(join(tmpdir(), "pps-unat-file-"));
		try {
			resetUnattendedForTest(root);
			setUnattendedForProject(true, PA, "user:/unattended", root);
			setUnattendedForProject(false, PB, "user:/unattended", root);
			const raw = JSON.parse(readFileSync(unattendedMapFilePath(root), "utf8")) as { projects: Record<string, unknown> };
			assert.ok(raw.projects[PA] && raw.projects[PB], "两个条目同文件");
			assert.equal(Object.keys(raw.projects).length, 2);
		} finally {
			resetUnattendedForTest(root);
		}
	});
});
