/**
 * 派遣登记 × 自动认领 × registry 对账竞态单测（2026-11-20 排查单 A/B/C）。
 *
 * 实证现场：PM 席 tab_spawn clean 派遣 @69 后，registry 行被改写为
 * type=auto-adopted → 报告契约（originSessionId/seat/sessionFile）丢失 →
 * deliver 事件缺失（tab_ack "no delivery recorded"）、tab_close
 * "unknown or gone"。
 *
 * 根因（本单复现并锁定）：handlers.seatIdentity 以 `registry.reconcile([])`
 * 当「只读读点」用，而 reconcile 会把空活窗集的过滤结果（= 空）**落盘**——
 * 整份 registry 被清空；下一个认领拍把派遣窗重新记为 auto-adopted
 * （events.jsonl 实证：windowId @68 每隔数秒被重复 auto-adopt，说明行在
 * 反复消失）。不是 dispatchToTab 与 adoptIfAbsent 的锁竞态：派遣 upsert
 * 覆盖写 + 认领 set-if-absent 不覆盖，锁内顺序无论谁先都保持派遣形态。
 *
 * 修复双保险：
 * ① reconcile 空活窗集只读不写（不可信清账依据）；
 * ② seatIdentity 类只读读点改用 registry.load()。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openRegistry, type TabRecord } from "../domain/ownership.ts";

const dispatchedRow = (windowId: string): TabRecord => ({
	windowId,
	label: "pps-convocation-mech",
	project: "/proj/pi-project-switcher",
	sessionFile: "/sessions/2026-11-19T16-46-xx_01a1f4b4.jsonl",
	sessionId: "01a1f4b4-135c-735c-a905-34779c965117",
	originSessionId: "01a1f345-876c-70d6-a001-be841442cd86",
	seat: { seat: "worker", source: "heuristic" },
	createdAt: "2026-11-19T16:46:44.000Z",
});

function tmpRegistryFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "pps-registry-wipe-"));
	return join(dir, "tabs.json");
}

test("排查单 A/C · reconcile 空活窗集只读不写：registry 不再被『只读读点』清空", () => {
	const file = tmpRegistryFile();
	const reg = openRegistry(file);
	reg.upsert(dispatchedRow("@69"));
	reg.upsert({ windowId: "@68", label: "pm-seat", project: "/proj/pi-project-switcher", createdAt: "t" });

	// 事故形态：调用方没读 tmux，传空活窗集（旧代码在此把整份 registry 清空）
	const out = reg.reconcile([]);
	assert.equal(out.length, 2, "空活窗集 = 不可信清账依据：返回现有记录");
	assert.ok(existsSync(file), "文件必须仍存在");
	const onDisk = JSON.parse(readFileSync(file, "utf8")) as { tabs: TabRecord[] };
	assert.equal(onDisk.tabs.length, 2, "空活窗集不得落盘清账");
	const worker = onDisk.tabs.find((t) => t.windowId === "@69")!;
	assert.equal(worker.originSessionId, "01a1f345-876c-70d6-a001-be841442cd86", "派遣契约字段完好");
});

test("排查单 B · 认领不覆盖派遣行：set-if-absent 对在册派遣窗返回 false（含修复后）", () => {
	const file = tmpRegistryFile();
	const reg = openRegistry(file);
	reg.upsert(dispatchedRow("@69"));
	// 认领拍扫到同一窗（例如清账事故后行仍在）：set-if-absent 必须让位
	const adopted = reg.adoptIfAbsent({
		windowId: "@69",
		label: "@69",
		project: "/proj/pi-project-switcher",
		type: "auto-adopted",
		createdAt: "2026-11-19T16:47:00.000Z",
	});
	assert.equal(adopted, false, "派遣形态优先于自动认领（绝不降格）");
	const row = reg.load().find((t) => t.windowId === "@69")!;
	assert.equal(row.type, undefined, "type 仍为派遣形态（无 auto-adopted 标记）");
	assert.equal(row.originSessionId, "01a1f345-876c-70d6-a001-be841442cd86");
});

test("排查单 B · 竞态另一序：认领先写、派遣 upsert 后到 → 覆盖为派遣形态", () => {
	const file = tmpRegistryFile();
	const reg = openRegistry(file);
	// 认领拍先入锁（spawn 窗口出现到 upsert 之间的窗口期）
	const won = reg.adoptIfAbsent({
		windowId: "@69",
		label: "@69",
		project: "/proj/pi-project-switcher",
		type: "auto-adopted",
		createdAt: "t",
	});
	assert.equal(won, true);
	// 派遣登记紧随其后：upsert 覆盖写，契约字段齐全
	reg.upsert(dispatchedRow("@69"));
	const row = reg.load().find((t) => t.windowId === "@69")!;
	assert.equal(row.type, undefined);
	assert.equal(row.originSessionId, "01a1f345-876c-70d6-a001-be841442cd86");
	assert.equal(row.seat?.seat, "worker");
});

test("排查单 C · 修复后真序复现（事故时间线）：派遣登记 → 空集读点 → 认领拍，行保持派遣形态", () => {
	const file = tmpRegistryFile();
	const reg = openRegistry(file);
	// t1 派遣登记
	reg.upsert(dispatchedRow("@69"));
	// t2 事故源读点（修复前在此清空 registry）
	reg.reconcile([]);
	// t3 认领拍重复扫窗（events.jsonl 实证的反复 auto-adopt）
	const adopted = reg.adoptIfAbsent({
		windowId: "@69",
		label: "@69",
		project: "/proj/pi-project-switcher",
		type: "auto-adopted",
		createdAt: "t",
	});
	assert.equal(adopted, false, "行未消失 → 认领让位 → 不会改记 auto-adopted");
	assert.equal(reg.load().length, 1);
});

test("排查单 · 非空活窗集对账语义不变：死窗行照常清（修复不弱化清账）", () => {
	const file = tmpRegistryFile();
	const reg = openRegistry(file);
	reg.upsert(dispatchedRow("@69"));
	reg.upsert({ windowId: "@70", label: "dead-tab", project: "/x", createdAt: "t" });
	const out = reg.reconcile([{ windowId: "@69", paneId: "%9", index: 9, name: "pps-convocation-mech", dead: false, active: false, currentCommand: "node", currentPath: "/x" }]);
	assert.deepEqual(out.map((t) => t.windowId), ["@69"], "死窗行仍被清");
	assert.equal(reg.load().length, 1);
});
