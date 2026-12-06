/**
 * identity-key-unify 回归锁（2026-12-05，任务书 docs/TASKBOOK-identity-key-unify.md）。
 *
 * 原则：sessionId 是身份唯一主键；label / tab 字符串 / windowId / tabId 全部是
 * 从属属性，不得作身份对账键。
 *
 * 四条锁各对应一个真机实证症状（adaptixc2 域 2026-12-05）：
 * ① 同 sessionId 双 tab 名 → 聚合一行（投影行键 + 台账 join 同 identityKey）；
 * ② auto-adopted + role=None 行 → isPmRoleRow 按 sessionId 对账命中（label 漂移不拦）；
 * ③ re-anchor 后旧 tab 名事件不渲染为无主「已退」孤儿行；
 * ④ auto-adopted 行经 /role pm 后同 project 工人行在其看板可见（PM 域收窄不误滤）。
 *
 * 全部纯注入（临时目录 / env 覆盖），不触生产状态。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { identityKeyOf } from "../domain/identity-key.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";
import { isPmRoleRow, resolveBoardScope, filterBoardRowsByScope } from "../domain/scope.ts";
import { deliveryReconcileLine } from "../delivery/delivery-reconcile.ts";
import { foldProjection } from "../domain/projection.ts";
import { openRegistry } from "../domain/registry.ts";
import { annotateRegistrySource, foreignPmSessionMapByRows } from "../board/board.ts";
import { isForeignPmRoleRowByLabels } from "../domain/scope.ts";

const SID = "01a1fd45-cb7f-77ff-9dfc-559d97736690";
const OLD_TAB = "adaptixc2-01a1fd45"; // legacy tab string in old deliver events
const NEW_LABEL = "adaptixc2-adhoc"; // registry label after re-adoption

test("回归锁① 同 sessionId 双 tab 名 → 聚合一行（fold + identityKey 原语）", () => {
	// 原语：sessionId 主键压过 tab/label 从属名。
	assert.equal(identityKeyOf({ sessionId: SID, tab: OLD_TAB, label: NEW_LABEL }), SID);
	assert.equal(identityKeyOf({ sessionId: SID, tab: OLD_TAB }), SID);
	// 老事件回落：无 sessionId 按 tab 聚合（考古行不丢）。
	assert.equal(identityKeyOf({ tab: OLD_TAB }), OLD_TAB);
	assert.equal(identityKeyOf({ label: NEW_LABEL }), NEW_LABEL);
	assert.equal(identityKeyOf({}), "_");
	// fold：两侧事件同 sessionId（症状①实证形态：老名+新名双名同身份）→ 单行，
	// 老名事件不拆独立行。
	const proj = foldProjection([
		{ v: 1, id: "e1", at: "2026-11-01T00:00:00.000Z", type: "deliver", tab: OLD_TAB, sessionId: SID, kind: "结论", deliveryId: "d1", settledAt: "2026-11-01T00:00:00.000Z" },
		{ v: 1, id: "e2", at: "2026-12-01T00:00:00.000Z", type: "deliver", tab: NEW_LABEL, sessionId: SID, kind: "结论", deliveryId: "d2", settledAt: "2026-12-01T00:00:00.000Z" },
	] as never);
	assert.equal(proj.tabs.size, 1, "同身份双名一行（fold 按 sessionId 聚合）");
	const row = proj.tabs.get(SID)!;
	assert.ok(row, "行键 = sessionId");
	assert.equal(row.deliverCount, 2, "两侧 deliver 计数合并");
	assert.equal(row.unacked.size, 2, "unacked 合并不丢账");
	// deliveryReconcileLine：双名台账记录的缺失聚合按 identityKey 一行（不按 tab 字符串拆两行）。
	const line = deliveryReconcileLine({
		missing: [
			{ id: "d1", tab: OLD_TAB, kind: "结论", settledAt: "2026-11-01T00:00:00.000Z", sessionId: SID },
			{ id: "d2", tab: NEW_LABEL, kind: "结论", settledAt: "2026-12-01T00:00:00.000Z", sessionId: SID },
		],
		reported: 0,
	});
	assert.ok(line, "缺失行存在");
	assert.ok(line.includes("2 条"), "双名同身份聚合计数为 2 条一行");
	assert.ok(!line.includes(OLD_TAB + ", " + NEW_LABEL), "不再按 tab 字符串拆两行呈现");
});

test("回归锁② auto-adopted 行 role=None + sessionId 命中 PM 记录 → isPmRoleRow true（label 漂移不拦）", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-ikreg2-"));
	try {
		// registry：PM 记录带 sessionId，label 与看板行不同（auto-adopted 漂移实证形态）。
		openRegistry(join(dir, "tabs.json")).upsert({
			windowId: "@1", label: "registry-name", project: "/tmp/proj-a", createdAt: "t",
			sessionId: SID, role: "pm", type: "auto-adopted",
		} as never);
		const regPath = join(dir, "tabs.json");
		// 行 label 漂移（≠ registry label）但 sessionId 相同 → 主键命中。
		assert.equal(
			isPmRoleRow({ project: "proj-a", label: "drifted-window-name", sessionId: SID }, regPath),
			true,
			"sessionId 主键对账命中（label 等值判据已降为回落）",
		);
		// 行无 sessionId → 不得判 PM（guard-unify 腿 B：label 回落分支删除，fail-closed）。
		assert.equal(
			isPmRoleRow({ project: "proj-a", label: "registry-name" }, regPath),
			false,
			"无 sid 行不判 PM（label 回落已删）",
		);
		assert.equal(
			isPmRoleRow({ project: "proj-a", label: "registry-name", sessionId: "other-sid" }, regPath),
			false,
			"sessionId 不同 = 不同身份，fail-closed 不放行",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("回归锁③ re-anchor 后旧 tab 名事件不渲染为无主「已退」孤儿行", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-ikreg3-"));
	const prevRoot = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	const prevEvents = process.env.PI_PPS_EVENTS_PROJECT;
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_PPS_EVENTS_PROJECT = "proj-a";
	try {
		// 事件侧：同 sessionId 的 deliver 全部带旧 tab 字符串名（re-anchor 前的历史）。
		mkdirSync(join(dir, "events", "proj-a"), { recursive: true });
		writeFileSync(
			join(dir, "events", "proj-a", "events.jsonl"),
			JSON.stringify({
				v: 1, id: "e1", at: "2026-11-21T00:00:00.000Z", type: "deliver",
				tab: OLD_TAB, sessionId: SID, deliveryId: "d-old", kind: "结论",
				project: "proj-a", settledAt: "2026-11-21T00:00:00.000Z",
			}) + "\n",
		);
		// 台账侧：同 id 记录 tab = 新 label（re-anchor 后的现势名）。
		mkdirSync(join(dir, "delivery-ledger"), { recursive: true });
		writeFileSync(
			join(dir, "delivery-ledger", "origin-x.json"),
			JSON.stringify({
				v: 1, updatedAt: "2026-12-05T00:00:00.000Z",
				deliveries: {
					"d-old": {
						id: "d-old", tab: NEW_LABEL, sessionId: SID, kind: "结论",
						settledAt: "2026-11-21T00:00:00.000Z", disposition: "待处置",
						history: [],
					},
				},
			}) + "\n",
		);
		// registry：同一 sessionId 的在跑行（label = 新名）。
		openRegistry(join(dir, "tabs.json")).upsert({
			windowId: "@1", label: NEW_LABEL, project: "/tmp/proj-a", createdAt: "t",
			sessionId: SID, role: "pm", type: "auto-adopted",
		} as never);
	} finally {
		if (prevRoot === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT; else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = prevRoot;
		if (prevEvents === undefined) delete process.env.PI_PPS_EVENTS_PROJECT; else process.env.PI_PPS_EVENTS_PROJECT = prevEvents;
	}
	// fold 层直接断言：旧名事件并入 sessionId 行，不产生独立 tab 名行。
	// （board 装配 join 由回归锁①的 identityKey 语义 + deliveryReconcileLine 聚合覆盖；
	// 这里锁的是「无主已退行」的根因——行键/聚合键不再按 tab 字符串。）
	const { readProjection } = await import("../domain/projection.ts");
	const saved = { root: process.env.PI_TAB_ORCHESTRA_STATE_ROOT, proj: process.env.PI_PPS_EVENTS_PROJECT };
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_PPS_EVENTS_PROJECT = "proj-a";
	try {
		const proj = readProjection();
		assert.equal(proj.degraded, false);
		const oldNameRows = [...proj.tabs.values()].filter((t) => t.tab === OLD_TAB && t.sessionId !== SID);
		assert.equal(oldNameRows.length, 0, "旧 tab 名不渲染为无主独立行");
		const row = proj.tabs.get(SID);
		assert.ok(row, "同 sessionId 事件都在主键行");
		assert.equal(row!.deliverCount, 1);
	} finally {
		if (saved.root === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT; else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = saved.root;
		if (saved.proj === undefined) delete process.env.PI_PPS_EVENTS_PROJECT; else process.env.PI_PPS_EVENTS_PROJECT = saved.proj;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("回归锁④ auto-adopted /role pm 后同 project 工人行在其看板可见（manifest 腿 2 改判：行 identity 由声明解析承担，worker 行改用真路径）", () => {
	// Declared hub fixture (manifest leg 2): identity = declaration; undeclared
	// fake paths resolve nowhere -> FOREIGN by design.
	const HOME = makeHubFixture("manifest-ik4-").root;
	const registryRows = [
		// T8043 形态：auto-adopted 行经手动 /role pm（sessionHomeProject 按 sessionId 命中）。
		{ windowId: "@1", label: "adaptixc2-adhoc", project: HOME, sessionId: SID, role: "pm", type: "auto-adopted" },
		// T8045 形态：同 project 工人行——worker 行携带真路径（老 basename slug 无声明 = FOREIGN）。
		{ windowId: "@2", label: "av-loader-real", project: HOME, sessionId: "01a23f68-worker", role: "worker" },
	];
	const scope = resolveBoardScope({
		tabMarkerPresent: false,
		stewardRef: null,
		registryRows: registryRows as never,
		callerSessionId: SID,
		cwd: HOME,
	});
	assert.deepEqual(scope, { kind: "pm", project: HOME }, "管家 home 从 registry 行（sessionId 键）取，不从 cwd/label 推断");
	const res = filterBoardRowsByScope(registryRows as never, { scope });
	assert.ok(
		res.rows.some((r) => (r as { label: string }).label === "av-loader-real"),
		"同 project 工人行在 PM 域可见（projectKey basename 归一）",
	);
	// ④ 补充：手动 /role pm 后的管家行在「他项目管家瘦身」判据下不因 label/role 缺失误判。
	const sessionMap = foreignPmSessionMapByRows(registryRows as never, HOME);
	assert.equal(sessionMap.size, 0, "本域 PM 记录不进 sessionId 瘦身映射（label 映射已删，guard-unify 腿 B）");
	assert.equal(
		isForeignPmRoleRowByLabels({ project: HOME, label: "adaptixc2-adhoc", sessionId: SID }, sessionMap, HOME),
		false,
		"本域行不瘦身",
	);
});

test("回归锁⑤（甲方案·不猜）roleless registry 行身份列不猜工人；annotateRegistrySource 按 sessionId 匹配", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-ikreg5-"));
	const prevReg = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(dir, "tabs.json");
	try {
		// auto-adopted 裸行（无 role 字段）——T8043 首刷实证形态。
		openRegistry(join(dir, "tabs.json")).upsert({
			windowId: "@1", label: NEW_LABEL, project: "/tmp/proj-a", createdAt: "t",
			sessionId: SID, type: "auto-adopted",
		} as never);
		// 看板行 label 漂移（tmux 窗名真值），sessionId 相同。
		const records = [{ label: "drifted-name", windowId: "@9", sessionId: SID }];
		const annotated = annotateRegistrySource(records as never) as Array<{ registryRole?: string; registryType?: string }>;
		assert.equal(annotated[0]!.registryType, "auto-adopted", "sessionId 主键匹配命中来源叠注（label 漂移不丢）");
		assert.equal(annotated[0]!.registryRole, undefined, "role 字段缺失 → 不叠注身份（渲染显「—」，不猜工人）");
	} finally {
		if (prevReg === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY; else process.env.PI_TAB_ORCHESTRA_REGISTRY = prevReg;
		rmSync(dir, { recursive: true, force: true });
	}
});
