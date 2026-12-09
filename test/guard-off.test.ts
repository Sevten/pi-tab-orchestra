/**
 * /guard-off 临时放开护栏（2026-11-30 用户拍板）单测：
 * ① 命令三形态（缺省 30min / 带时长 / cancel）→ parseGuardOffArg + 设窗/恢复域函数；
 * ② 到期自动恢复（时间戳判据，注入 nowMs 打桩，无定时器）；
 * ③ 重启后未到期仍生效（状态文件跨进程语义 = 文件在即窗在）；
 * ④ env off 与临时窗叠加语义（env 永久关优先级最高）；
 * ⑤ 看板标记出现/消失（头部「护栏放开」）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	GUARD_OFF_DEFAULT_MIN,
	GUARD_OFF_FILE_NAME,
	cancelGuardOffWindow,
	guardOffFilePath,
	guardWindowActive,
	parseGuardOffArg,
	readGuardOffState,
	resetGuardOffForTest,
	setGuardOffWindow,
} from "../domain/guard-off.ts";
import { guardEnabled } from "../domain/convocation.ts";
import { renderBoard } from "../domain/board/board-render.ts";

function tmpRoot(): string {
	return mkdtempSync(join(tmpdir(), "pps-guard-off-"));
}

const rec = (label: string) => ({ label, project: "p", status: "running" }) as never;

/* ---- ① 命令三形态：参数解析（纯函数） ---- */

describe("guard-off 参数解析三形态", () => {
	test("无参 = 查询形态（缺省时长另在回执层用 GUARD_OFF_DEFAULT_MIN）", () => {
		assert.deepEqual(parseGuardOffArg(""), { kind: "show" });
		assert.deepEqual(parseGuardOffArg("   "), { kind: "show" });
		assert.equal(GUARD_OFF_DEFAULT_MIN, 30);
	});
	test("带时长 = 设窗（含小数/非法分界）", () => {
		assert.deepEqual(parseGuardOffArg("60"), { kind: "set", min: 60 });
		assert.deepEqual(parseGuardOffArg(" 15 "), { kind: "set", min: 15 });
		assert.equal(parseGuardOffArg("0").kind, "usage", "0 分钟非法");
		assert.equal(parseGuardOffArg("-5").kind, "usage");
		assert.equal(parseGuardOffArg("abc").kind, "usage");
	});
	test("cancel（含 on/off 别名）= 立即恢复", () => {
		assert.deepEqual(parseGuardOffArg("cancel"), { kind: "cancel" });
		assert.deepEqual(parseGuardOffArg("CANCEL "), { kind: "cancel" });
		assert.deepEqual(parseGuardOffArg("off"), { kind: "cancel" });
	});
});

/* ---- 域函数：设窗/查窗/恢复 + 状态文件格式 ---- */

describe("guard-off 状态文件", () => {
	test("设窗落文件 {until, by}；恢复删文件（幂等）", () => {
		const root = tmpRoot();
		const now = 1_700_000_000_000;
		const st = setGuardOffWindow(30, now, "user:/guard-off", root);
		assert.equal(st.until, now + 30 * 60_000);
		assert.equal(st.by, "user:/guard-off");
		const raw = JSON.parse(readFileSync(join(root, GUARD_OFF_FILE_NAME), "utf8")) as { until: number; by: string };
		assert.equal(raw.until, st.until);
		assert.equal(raw.by, "user:/guard-off");
		assert.ok(guardWindowActive(now + 1000, root), "窗内生效");
		cancelGuardOffWindow(now, "user:/guard-off", root);
		assert.equal(existsSync(guardOffFilePath(root)), false, "恢复即删文件");
		assert.equal(guardWindowActive(now, root), false);
		// 幂等：再 cancel 不抛
		cancelGuardOffWindow(now, "user:/guard-off", root);
	});
	test("坏文件/缺字段 = 视为无窗（fail-safe 宁拦勿放）", () => {
		const root = tmpRoot();
		writeFileSync(join(root, GUARD_OFF_FILE_NAME), "{not json");
		assert.equal(guardWindowActive(0, root), false);
		assert.equal(readGuardOffState(root), undefined);
		writeFileSync(join(root, GUARD_OFF_FILE_NAME), JSON.stringify({ until: "NaN-ish" }));
		assert.equal(guardWindowActive(0, root), false);
	});
	test("设窗时分钟取整下限 ≥1", () => {
		const root = tmpRoot();
		const now = 1_700_000_000_000;
		const st = setGuardOffWindow(0.2, now, "user:/guard-off", root);
		assert.equal(st.until - now, 60_000, "0.2min → 取 1min");
	});
});

/* ---- ② 到期自动恢复（时间戳判据打桩，无定时器） ---- */

describe("guard-off 到期自动恢复", () => {
	test("until 之前生效、之后失效——同一窗只动时钟", () => {
		const root = tmpRoot();
		const now = 1_700_000_000_000;
		setGuardOffWindow(30, now, "user:/guard-off", root);
		assert.equal(guardWindowActive(now, root), true);
		assert.equal(guardWindowActive(now + 29 * 60_000, root), true);
		assert.equal(guardWindowActive(now + 30 * 60_000, root), false, "到期自动恢复（判据=时间戳）");
		assert.equal(guardWindowActive(now + 31 * 60_000, root), false);
	});
});

/* ---- ③ 重启后未到期仍生效（状态文件语义） ---- */

describe("guard-off 重启存活", () => {
	test("模拟重启：文件在新 root 上仍判定生效（新进程现读现判）", () => {
		const root = tmpRoot();
		const now = 1_700_000_000_000;
		setGuardOffWindow(45, now, "user:/guard-off", root);
		// 「新进程」= 不带任何进程内状态，直接用同一 root 现读
		assert.equal(guardWindowActive(now + 60_000, root), true, "重启后未到期仍生效");
		// 手删文件 = 立即恢复
		resetGuardOffForTest(root);
		assert.equal(guardWindowActive(now + 60_000, root), false, "文件可手删，删即恢复");
	});
});

/* ---- ④ env off 与临时窗叠加语义 ---- */

describe("guardEnabled 三层判定", () => {
	test("env off（永久）优先级最高：窗未过期也拦", () => {
		const root = tmpRoot();
		const now = 1_700_000_000_000;
		setGuardOffWindow(30, now, "user:/guard-off", root);
		assert.equal(guardEnabled({ PI_PPS_CONVOCTION_GUARD: "off" }), false, "env 永久关压过临时窗");
		assert.equal(guardEnabled({ PI_PPS_CONVOCTION_GUARD: "on" }), true);
		assert.equal(guardEnabled({}), true);
		assert.equal(guardEnabled({ PI_PPS_CONVOCTION_GUARD: "OFF " }), false);
	});
});

/* ---- ⑤ 看板标记出现/消失 ---- */

describe("guard-off 看板标记", () => {
	test("guardOff=true 头部加「护栏放开」；缺省不显；无人值守标记并存", () => {
		const on = renderBoard([rec("a")], { guardOff: true });
		assert.match(on, /护栏放开/);
		const off = renderBoard([rec("a")], {});
		assert.doesNotMatch(off, /护栏放开/);
		const both = renderBoard([rec("a")], { guardOff: true, unattended: true });
		assert.match(both, /护栏放开/);
		assert.match(both, /无人值守/);
	});
});
