/**
 * role-rename 单（2026-12-02）：
 * ① tabs.json 一次性迁移：旧格式 seat 字段 → {role:"pm"} + rolesMigratedAt 标记，
 *   重复执行幂等；写入侧只写 role（不再出现 seat 字段）。
 * ② 老 system(seat-set) 事件历史可读：append-only 硬约束——事件流不改写，读侧
 *   投影/过滤对 subtype==="seat-set" 的老事件不炸、不误伤（历史留真）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openRegistry } from "../domain/registry.ts";
import { readEvents } from "../core/events.ts";

const TMP = mkdtempSync(join(tmpdir(), "pps-roleren-migrate-"));

test("① 老 tabs.json seat 字段首读即迁移为 role + rolesMigratedAt 标记", () => {
	const dir = join(TMP, "m1");
	mkdirSync(dir, { recursive: true });
	const regFile = join(dir, "tabs.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [
		{ windowId: "@1", label: "pm-tab", project: "/x/a", createdAt: "t", seat: "pm" },
		{ windowId: "@2", label: "w-tab", project: "/x/b", createdAt: "t", seat: "worker" },
		{ windowId: "@3", label: "bare", project: "/x/c", createdAt: "t" }, // 无字段 = 缺省 worker
	] }, null, "\t"));

	const reg = openRegistry(regFile);
	const rows = reg.load();
	assert.equal(rows.find((r) => r.windowId === "@1")?.role, "pm");
	assert.equal(rows.find((r) => r.windowId === "@2")?.role, "worker");
	assert.equal(rows.find((r) => r.windowId === "@3")?.role, undefined);
	// seat 字段已从落盘文件中消失（迁移是搬移不是复制）
	const onDisk = JSON.parse(readFileSync(regFile, "utf8"));
	assert.ok(onDisk.rolesMigratedAt, "rolesMigratedAt 标记已写");
	assert.equal(onDisk.tabs.some((t: Record<string, unknown>) => "seat" in t), false, "落盘文件不再含 seat 字段");
});

test("①b 迁移幂等：重复读不重写、标记不翻新", () => {
	const dir = join(TMP, "m2");
	mkdirSync(dir, { recursive: true });
	const regFile = join(dir, "tabs.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [
		{ windowId: "@1", label: "pm", project: "/x", createdAt: "t", seat: "pm" },
	] }, null, "\t"));
	const reg = openRegistry(regFile);
	reg.load();
	const first = JSON.parse(readFileSync(regFile, "utf8"));
	const stamp = first.rolesMigratedAt;
	reg.load();
	const second = JSON.parse(readFileSync(regFile, "utf8"));
	assert.equal(second.rolesMigratedAt, stamp, "标记稳定不翻新");
	assert.equal(second.tabs[0].role, "pm");
});

test("①c role 字段优先于 seat（两字段并存的老格式按 role 现势）", () => {
	const dir = join(TMP, "m3");
	mkdirSync(dir, { recursive: true });
	const regFile = join(dir, "tabs.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [
		{ windowId: "@1", label: "both", project: "/x", createdAt: "t", seat: "pm", role: "worker" },
	] }, null, "\t"));
	const rows = openRegistry(regFile).load();
	assert.equal(rows[0]?.role, "worker", "role 现势优先");
});

test("①d 写入侧只写 role：patch 后落盘文件无 seat 字段", () => {
	const dir = join(TMP, "m4");
	mkdirSync(dir, { recursive: true });
	const regFile = join(dir, "tabs.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [
		{ windowId: "@1", label: "w", project: "/x", createdAt: "t" },
	] }, null, "\t"));
	const reg = openRegistry(regFile);
	reg.load();
	reg.patch("@1", { role: "pm" });
	const onDisk = JSON.parse(readFileSync(regFile, "utf8"));
	assert.equal(onDisk.tabs[0].role, "pm");
	assert.equal("seat" in onDisk.tabs[0], false);
});

test("② 老 system(seat-set) 事件保留可读（历史不可改写），新事件 role-set 共存", () => {
	const dir = join(TMP, "ev");
	mkdirSync(join(dir, "events", "proj"), { recursive: true });
	const evFile = join(dir, "events", "proj", "events.jsonl");
	writeFileSync(evFile, [
		JSON.stringify({ v: 1, id: "e1", at: "2026-11-20T00:00:00Z", type: "system", subtype: "seat-set", tab: "old", windowId: "@1", action: "pm", from: { seat: "worker" }, to: { seat: "pm" }, by: "user:/seat" }),
		JSON.stringify({ v: 1, id: "e2", at: "2026-12-02T00:00:00Z", type: "system", subtype: "role-set", tab: "new", windowId: "@2", action: "pm", from: { role: "worker" }, to: { role: "pm" }, by: "user:/role" }),
	].join("\n") + "\n");
	const events = readEvents(join(dir, "events", "proj"));
	const seatSet = events.filter((e) => (e as { subtype?: string }).subtype === "seat-set");
	const roleSet = events.filter((e) => (e as { subtype?: string }).subtype === "role-set");
	assert.equal(seatSet.length, 1, "老 seat-set 事件原样可读（历史留真）");
	assert.equal(roleSet.length, 1, "新 role-set 事件可读");
	// 读侧投影不因老事件字段形态（from.seat/to.seat）炸掉：事件读取是透传，
	// 消费点（role 判定）只读 registry 现势 role 字段——老事件仅作留痕审计面。
	assert.equal((seatSet[0] as { subtype?: string }).subtype, "seat-set");
});
