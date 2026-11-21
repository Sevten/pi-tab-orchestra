/**
 * 窗口/会话命名规范 + 看板序号列（拍板单 2026-11-21「命名机械层落位」）。
 * ① label 分层生成（layeredLabel：PM 席 <proj>-pm / 工人 <proj>-任务名 / 回落 adhoc，
 *    会话尾号哈希不再示人）；
 * ② spawn 传 pi --name（会话语义名与窗口 label 同源）；
 * ③ 看板序号列（renderBoard + windowIndexByLabel：tab_board 全量视图出现，注入卡不出现）；
 * ④ 存量收编（renameOwnWindowToLabel：只改本窗、幂等、不碰他窗）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { layeredLabel, seatOfPlan, type DispatchPlan } from "../dispatch/dispatch.ts";
import { buildAutoAdoptRecord } from "../infra/adopt-auto.ts";
import { renderBoard } from "../domain/board-core.ts";
import { renameOwnWindowToLabel } from "../domain/seat-identity-backfill.ts";
import type { TabRecord } from "../domain/ownership.ts";

function plan(over: Partial<DispatchPlan> = {}): DispatchPlan {
	return { mode: "clean", targetCwd: "/proj/b", briefing: "fix the login bug", ...over };
}

/* ① label 分层生成 ------------------------------------------------------ */

test("layeredLabel: PM 席（无任务书）→ <proj>-pm", () => {
	assert.equal(seatOfPlan(plan({ briefing: undefined })), "pm");
	assert.equal(layeredLabel(plan({ briefing: undefined })), "b-pm");
	assert.equal(layeredLabel(plan({ briefing: "   " })), "b-pm");
});

test("layeredLabel: 工人（带任务书）→ <proj>-任务名（取目标句，截短防超宽）", () => {
	assert.equal(layeredLabel(plan()), "b-fix-the-login-bug");
	const long = layeredLabel(plan({ briefing: "a very long english task description that needs clipping to keep the tmux window name within a sane display width for the status bar" }));
	assert.ok(long.startsWith("b-"), `前缀项目名：${long}`);
	assert.ok(long.endsWith("…"), "截短尾部加 …");
});

test("layeredLabel: 任务书全样板（无目标句）→ <proj>-adhoc", () => {
	assert.equal(layeredLabel(plan({ briefing: "----\n# 只有机头样板" })), "b-adhoc");
});

test("layeredLabel: adopt 工人取 kickoff，carry 恒 worker", () => {
	const l = layeredLabel(plan({ mode: "adopt", kickoff: "continue the migration work" }));
	assert.ok(l.startsWith("b-continue"), `任务名取 kickoff：${l}`);
	assert.equal(layeredLabel(plan({ mode: "carry" })).startsWith("b-"), true);
});

test("layeredLabel: 尾号哈希不再示人；显式 name 仍优先（prepareSession 路径回归）", () => {
	const label = layeredLabel(plan());
	assert.doesNotMatch(label, /[0-9a-f]{8}$/, "无会话 uuid 尾段");
	assert.doesNotMatch(label, /2026-/, "无日期段");
});

/* ① 自动认领 <proj>-adhoc ---------------------------------------------- */

test("buildAutoAdoptRecord: 自动认领 label = <proj>-adhoc；无路径退窗名", () => {
	const rec = buildAutoAdoptRecord(
		{ windowId: "@5", paneId: "%5", index: 5, name: "whatever", dead: false, active: false, currentCommand: "pi", currentPath: "/p/demo" } as never,
		"now",
	);
	assert.equal(rec.label, "demo-adhoc");
	const noPath = buildAutoAdoptRecord(
		{ windowId: "@6", paneId: "%6", index: 6, name: "legacy-name", dead: false, active: false, currentCommand: "pi", currentPath: "" } as never,
		"now",
	);
	assert.equal(noPath.label, "legacy-name", "取不到项目路径不猜（退窗名）");
});

/* ② spawn 传 pi --name -------------------------------------------------- */

test("spawn piArgs 带 --name（会话语义名与窗口 label 同源）", async () => {
	const { dispatchToTab } = await import("../dispatch/dispatch.ts");
	const { openRegistry } = await import("../domain/ownership.ts");
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-label-name2-");
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = dir;
	try {
		const seen: { piArgs?: string[]; label?: string }[] = [];
		const tmux = {
			spawnTab: async (opts: { piArgs?: string[]; label?: string }) => {
				seen.push(opts);
				return { ok: true, windowId: "@8", paneId: "%8", message: "" };
			},
		};
		const registry = openRegistry(`${dir}/tabs.json`);
		const outcome = await dispatchToTab(
			{ tmux: tmux as never, registry, tabs: [] as never, origin: { cwd: "/a", sessionId: "o1" }, maxTabs: 5, mailboxDir: dir },
			plan({ name: "my-worker" }),
		);
		assert.equal(outcome.ok, true);
		const i = seen[0]!.piArgs!.indexOf("--name");
		assert.ok(i >= 0, "piArgs 含 --name");
		assert.equal(seen[0]!.piArgs![i + 1], "my-worker", "--name 与窗口 label 同源");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
		delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
	}
});

/* ③ 看板序号列 ----------------------------------------------------------- */

const baseRow = (label: string, project: string): TabRecord =>
	({ label, project, status: "running", lastAt: "2026-11-21T00:00:00Z", createdAt: "2026-11-21T00:00:00Z" }) as TabRecord;

function dispLen(s: string): number {
	let w = 0;
	for (const ch of s) w += ch.charCodeAt(0) > 0xff ? 2 : 1;
	return w;
}

test("renderBoard 序号列：windowIndexByLabel 提供时行首出现，缺序号显 —", () => {
	const idx = new Map([["w1", 3]]);
	const text = renderBoard([baseRow("w1", "/p"), baseRow("w2", "/p")], {
		windowIndexByLabel: idx,
	});
	assert.ok(text.includes("序号 | 身份"), `表头含序号列：${text.split("\n")[2]}`);
	const rowLine = text.split("\n").find((l) => l.includes("w1"));
	assert.ok(rowLine?.trimStart().startsWith("3"), `w1 行首序号 3：${rowLine}`);
	const w2Line = text.split("\n").find((l) => l.includes("w2"));
	assert.ok(w2Line?.trimStart().startsWith("—"), `缺序号如实显 —：${w2Line}`);
});

test("renderBoard 序号列：未提供 windowIndexByLabel（注入卡路径）→ 无序号列", () => {
	const text = renderBoard([baseRow("w1", "/p")], {});
	assert.doesNotMatch(text, /序号 \| 身份/, "卡路径不拉 tmux 的纪律不变");
});

/* ④ 存量收编 rename-window ---------------------------------------------- */

const regRows = (rows: TabRecord[]) => () => rows;

test("renameOwnWindowToLabel: 行 label → rename；已合规范幂等；无行/无 label 不动", async () => {
	const rows = [
		{ windowId: "@1", label: "b-pm", project: "/b" },
		{ windowId: "@2", label: "  ", project: "/b" },
	] as unknown as TabRecord[];
	let renamed: string | undefined;
	const deps = {
		currentName: async () => "old-name",
		rename: (n: string) => {
			renamed = n;
			return true;
		},
	};
	const r1 = await renameOwnWindowToLabel(deps, regRows(rows), { windowId: "@1" });
	assert.deepEqual(r1, { named: true, reason: "renamed", name: "b-pm" });
	assert.equal(renamed, "b-pm");

	const r2 = await renameOwnWindowToLabel(
		{ currentName: async () => "b-pm", rename: () => { throw new Error("must not rename"); } },
		regRows(rows),
		{ windowId: "@1" },
	);
	assert.equal(r2.reason, "already-conformant", "幂等：窗名已合规范无动作");

	const r3 = await renameOwnWindowToLabel(deps, regRows(rows), { windowId: "@99" });
	assert.equal(r3.reason, "no-row");
	const r4 = await renameOwnWindowToLabel(deps, regRows(rows), { windowId: "@2" });
	assert.equal(r4.reason, "no-label");
	const r5 = await renameOwnWindowToLabel(deps, regRows(rows), { windowId: undefined });
	assert.equal(r5.reason, "no-window-id");
});

test("renameOwnWindowToLabel: rename 失败如实报告不抛", async () => {
	const rows = [{ windowId: "@1", label: "b-pm" }] as unknown as TabRecord[];
	const r = await renameOwnWindowToLabel(
		{ currentName: async () => "old", rename: () => false },
		regRows(rows),
		{ windowId: "@1" },
	);
	assert.equal(r.reason, "rename-failed");
});
