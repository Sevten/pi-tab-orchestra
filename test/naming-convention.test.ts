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
import { renderBoard, type TabRecord as BoardTabRecord } from "../domain/board-core.ts";
import { recalcWindowName, renameOwnWindowToLabel } from "../domain/seat-identity-backfill.ts";
import type { TabRecord } from "../domain/ownership.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 邮箱根隔离（2026-11-23 假提问事故防线）：本文件派遣用例的 downlink 不落生产邮箱
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-naming-mailbox-"));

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
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;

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
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	}
});

/* ③ 看板序号列 ----------------------------------------------------------- */

const baseRow = (label: string, project: string): BoardTabRecord =>
	({ label, project, status: "running", lastAt: "2026-11-21T00:00:00Z", createdAt: "2026-11-21T00:00:00Z", windowId: label }) as unknown as BoardTabRecord;

function dispLen(s: string): number {
	let w = 0;
	for (const ch of s) w += ch.charCodeAt(0) > 0xff ? 2 : 1;
	return w;
}

test("renderBoard 序号列（@N 口径）：windowIdByLabel 提供时行首出现 @N；缺序号显 —", () => {
	const ids = new Map([["w1", "@3"]]);
	const text = renderBoard([baseRow("w1", "/p"), baseRow("w2", "/p")], {
		windowIdByLabel: ids,
	} as unknown as Parameters<typeof renderBoard>[1]);
	assert.ok(text.includes("序号 | 身份"), `表头含序号列：${text.split("\n")[2]}`);
	const rowLine = text.split("\n").find((l) => l.includes("w1"));
	assert.ok(rowLine?.trimStart().startsWith("@3"), `w1 行首 @3（所见即所寻址）：${rowLine}`);
	const w2Line = text.split("\n").find((l) => l.includes("w2"));
	assert.ok(w2Line?.trimStart().startsWith("—"), `缺序号如实显 —：${w2Line}`);
});

test("renderBoard 序号列：未提供 windowIdByLabel（注入卡路径）→ 无序号列", () => {
	const text = renderBoard([baseRow("w1", "/p")], {} as unknown as Parameters<typeof renderBoard>[1]);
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
	assert.deepEqual(r1, { named: true, reason: "renamed", name: "@1·b·w·b-pm" }, "四段名：@N·proj·seat·label（PM 行 label 段=项目全名 b）");
	assert.equal(renamed, "@1·b·w·b-pm");

	const r2 = await renameOwnWindowToLabel(
		{ currentName: async () => "@1·b·w·b-pm", rename: () => { throw new Error("must not rename"); } },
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

/* ④b 存量 PM 行窗名重算（2026-11-22 修复：老格式 label 不再阻塞收编） ---- */

// seatHeuristic 工人痕迹：会话文件带派遗契约标记 = worker；无痕 = pm 候选。
const WORKER_TEXT = '---- Dispatch contract:';

async function renameWithDeps(rows: TabRecord[], deps: Record<string, unknown>) {
	return renameOwnWindowToLabel(deps as never, regRows(rows), { windowId: "@1" });
}

function nameDeps(cur: string, renamed: string[], readText?: (f: string) => string) {
	return {
		currentName: async () => cur,
		rename: (n: string) => {
			renamed.push(n);
			return true;
		},
		...(readText ? { readText } : {}),
	};
}

const pmRow = (extra: Partial<TabRecord> = {}) =>
	({ windowId: "@1", label: "pi-tab-orchestra-pm", project: "/opt/workspace/projects/pi-tab-orchestra", ...extra }) as unknown as TabRecord;

const workerRow = (extra: Partial<TabRecord> = {}) =>
	({ windowId: "@1", label: "proj-fix-login", project: "/opt/workspace/projects/proj", ...extra }) as unknown as TabRecord;

test("存量 PM 行窗名重算收编：老格式 label 的 pm 行 → <proj>-pm", async () => {
	const renamed: string[] = [];
	// 钉座 pm：老格式 label，窗名 != 目标 → 收编为 pi-tab-orchestra-pm
	// （沿革：本用例曾断言旧项目名 pi-tab-orchestra-pm，2026-11-23 改名随行）
	const r = await renameWithDeps(
		[pmRow({ seat: "pm" })],
		nameDeps("legacy-window-name", renamed, () => WORKER_TEXT),
	);
	assert.deepEqual(r, { named: true, reason: "renamed", name: "@1·pto·pm·pi-tab-orchestra" });
	assert.deepEqual(renamed, ["@1·pto·pm·pi-tab-orchestra"]);
	// 显席 pm：seatExplicit 优先于钉座
	const r2 = await renameWithDeps(
		[pmRow({ seat: "worker", seatExplicit: "pm" })],
		nameDeps("old-name", [], () => WORKER_TEXT),
	);
	assert.equal(r2.name, "@1·pto·pm·pi-tab-orchestra");
	// 启发式 pm：无钉无显 + 会话无工人痕迹
	const r3 = await renameWithDeps(
		[pmRow({ sessionFile: "/s/abc.jsonl" })],
		nameDeps("old-name", [], () => "clean session"),
	);
	assert.equal(r3.name, "@1·pto·pm·pi-tab-orchestra");
	// 幂等：窗名已是四段规范名 → 无动作
	const r4 = await renameWithDeps(
		[pmRow({ seat: "pm" })],
		nameDeps("@1·pto·pm·pi-tab-orchestra", [], () => WORKER_TEXT),
	);
	assert.equal(r4.reason, "already-conformant");
});

test("已合规工人行不动；label 保留老格式不回写 registry", async () => {
	const renamed: string[] = [];
	// 工人痕迹 + 四段合规名 → 无动作
	const r = await renameWithDeps(
		[workerRow({ seat: "worker" })],
		nameDeps("@1·p·w·proj-fix-login", renamed, () => WORKER_TEXT),
	);
	assert.equal(r.reason, "already-conformant");
	assert.deepEqual(renamed, []);
	// 工人行窗名 != 规范名 → rename 到四段规范名（label 段 = 行 label 原样）
	const r2 = await renameWithDeps(
		[workerRow({ seat: "worker", label: "legacy-worker-name" })],
		nameDeps("whatever", renamed, () => WORKER_TEXT),
	);
	assert.deepEqual(r2, { named: true, reason: "renamed", name: "@1·p·w·legacy-worker-name" });
	// registry label 本身从不被修改：重算只算窗名（纯函数，无写副作用）
	const row = pmRow({ seat: "pm" });
	const target = recalcWindowName(row, () => WORKER_TEXT);
	assert.equal(target, "pto·pm·pi-tab-orchestra");
	assert.equal(row.label, "pi-tab-orchestra-pm", "label 原样不变");
});

/* ④c 窗名四段规范名（2026-11-24 窗名格式终稿拍板：`@N·<proj>·<seat>·<label>`） ---- */

import { projAbbrevBase, buildProjAbbrevs } from "../domain/seat-identity-backfill.ts";

test("recalcWindowName 四段形态：`@N·<proj>·<seat>·<label>`；缺 wid 回落无前缀形态", () => {
	const row = pmRow({ seat: "pm", project: "/opt/workspace/projects/pi-tab-orchestra" });
	// PM 行：@N + proj 缩写（pi-tab-orchestra→pto）+ pm + label=项目全名
	assert.equal(recalcWindowName(row, () => WORKER_TEXT, "@0"), "@0·pto·pm·pi-tab-orchestra");
	// 工人行：seat 段 = w，label 段 = 任务名（proj-fix-login → 取任务名段？——终稿：工人 label 段 = 行 label 原样）
	const wrow = workerRow({ seat: "worker", label: "fix-login" });
	assert.equal(recalcWindowName(wrow, () => WORKER_TEXT, "@4"), "@4·p·w·fix-login", "proj=proj 单段 4 字 >3 → 首字母 p");
	// 缺省（undefined）→ 无 @N 前缀形态，不猜不硬编
	assert.equal(recalcWindowName(row, () => WORKER_TEXT), "pto·pm·pi-tab-orchestra");
	assert.equal(recalcWindowName(wrow, () => WORKER_TEXT, undefined), "p·w·fix-login");
	// label >24 字符机械截断加 …（@N 寻址段永不截）
	const longLabel = workerRow({ seat: "worker", label: "a-very-long-task-name-beyond-twenty-four-characters" });
	const name = recalcWindowName(longLabel, () => WORKER_TEXT, "@9");
	assert.ok(name.startsWith("@9·"), `@N 段在首：${name}`);
	assert.ok(name.endsWith("…"), `超长 label 截断加 …：${name}`);
});

test("projAbbrevBase / buildProjAbbrevs：分词取首字母 ≤3；冲突取更长前缀区分（同码区分单测）", () => {
	assert.equal(projAbbrevBase("/opt/workspace/projects/pi-tab-orchestra"), "pto");
	assert.equal(projAbbrevBase("/opt/workspace/projects/llm"), "llm");
	assert.equal(projAbbrevBase("/opt/adaptixc2"), "a");
	// 冲突消解：pi-tab-orchestra 与 patch-tool 同码 p → 逐字扩长区分
	const m = buildProjAbbrevs(["/a/pi-tab-orchestra", "/b/patch-tool", "/c/llm"]);
	assert.equal(m.get("/c/llm"), "llm");
	assert.notEqual(m.get("/a/pi-tab-orchestra"), m.get("/b/patch-tool"), "同码冲突 → 两缩写互不相同");
	assert.ok(m.get("/a/pi-tab-orchestra")!.startsWith("p"), "扩长仍以同字母开头");
});

test("renameOwnWindowToLabel 带 wid：目标名带 @N；窗名=旧规范名 → 重命名刷新（存量手工名收编）；幂等回归", async () => {
	const renamed: string[] = [];
	// 窗名已是规范名但带旧/无序号 → 带 index 重算后不等 → rename
	const r = await renameWithDeps(
		[pmRow({ seat: "pm" })],
		nameDeps("pi-tab-orchestra-pm", renamed, () => WORKER_TEXT),
	);
	// 存量手工名（旧规范名 pi-tab-orchestra-pm）→ 收编为四段规范名
	assert.equal(r.reason, "renamed");
	assert.deepEqual(renamed, ["@1·pto·pm·pi-tab-orchestra"]);
	const deps = { ...nameDeps("pi-tab-orchestra-pm", renamed, () => WORKER_TEXT) };
	const r2 = await renameOwnWindowToLabel(deps as never, regRows([pmRow({ seat: "pm", project: "/opt/workspace/projects/pi-tab-orchestra" })]), { windowId: "@1" });
	assert.deepEqual(r2, { named: true, reason: "renamed", name: "@1·pto·pm·pi-tab-orchestra" });
	assert.deepEqual(renamed, ["@1·pto·pm·pi-tab-orchestra", "@1·pto·pm·pi-tab-orchestra"]);
	// 幂等：窗名已等于带序号目标名 → 无动作
	const renamed3: string[] = [];
	const r3 = await renameOwnWindowToLabel(
		nameDeps("@1·pto·pm·pi-tab-orchestra", renamed3, () => WORKER_TEXT) as never,
		regRows([pmRow({ seat: "pm", project: "/opt/workspace/projects/pi-tab-orchestra" })]),
		{ windowId: "@1" },
	);
	assert.equal(r3.reason, "already-conformant");
	assert.deepEqual(renamed3, []);
	// label 不被回写（序号只进窗名，registry 不动）
	const row = pmRow({ seat: "pm" });
	await renameOwnWindowToLabel(nameDeps("x", [], () => WORKER_TEXT) as never, regRows([row]), { windowId: "@1", index: 3 });
	assert.equal(row.label, "pi-tab-orchestra-pm", "registry label 原样");
});
