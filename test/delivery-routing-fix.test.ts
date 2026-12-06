/**
 * delivery-routing-fix 回归锁（docs/TASKBOOK-delivery-routing-fix.md §3）：
 * 病灶（T8098 查证锁定）：resolveDeliveryTarget 的 PM 匹配是 basename 归属
 * （projectName(cwd)="code"）vs registry 全路径裸字符串比较，永不相等 →
 * 12-02 后所有 code/ 工人投递 dead-letter 且不入账不投递，报告静默丢失。
 *
 *   锁 1（病灶反向锁）：worker project=…/pi-tab-orchestra/code（basename 归属）
 *        + registry PM 行 project=…/pi-tab-orchestra → 命中该 PM 行；
 *   锁 2（fail-closed 保持）：他项目 code/ → 不命中（null → dead-letter）；
 *   锁 3（dead-letter 入账）：dead-letter 发生 → 台账有记录（unknown 桶）+
 *        事件流有 no-active-pm ⚠ 事件在场。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveDeliveryTarget, recordDeadLetterToLedger } from "../delivery/delivery.ts";
import { loadMergedDeliveryLedger, deliveryLedgerDir } from "../domain/dispositions.ts";
import { sameRepo, type SameRepoDeps } from "../domain/repo-identity.ts";
import { readEvents } from "../core/events.ts";

/** 注入式 sameRepo deps：免真跑 git，rev-parse 输出手工给定（确定性，零 IO 依赖）。
 *  值 = rev-parse 两行（common dir + toplevel）；null/单行 = git 不可解析 →
 *  signatureFromGitOutput 判 <2 行或空 → 回退目录规范化（嵌套前缀通道）。 */
function fakeDeps(sigs: Record<string, string[]>): SameRepoDeps {
	return {
		git: (args, cwd) => {
			const s = sigs[cwd];
			return s && s.length >= 2 ? s.join("\n") + "\n" : null;
		},
		realpath: (p) => p,
	};
}

const PROJECTS = "/opt/workspace/projects";
const HUB = `${PROJECTS}/pi-tab-orchestra`;
const FOREIGN = `${PROJECTS}/adaptixc2`;

describe("锁 1：code/ 工人 → 枢纽 PM 命中（病灶反向锁）", () => {
	const deps = (): SameRepoDeps =>
		fakeDeps({
			[HUB]: [`/git/pi-tab-orchestra.git`, HUB],
			[`${HUB}/code`]: [`/git/pi-tab-orchestra.git`, `${HUB}/code`],
			"/hub": ["/git/hub.git", "/hub"],
			"/hub/code": ["/git/hub.git", "/hub/code"],
		});
	const registry = { tabs: [{ project: HUB, sessionId: "pm-1", role: "pm" as const }] };

	test("registry 全路径 PM 行 × code/ 全路径归属 → sameRepo 归一命中", () => {
		assert.equal(
			resolveDeliveryTarget({ project: `${HUB}/code` }, registry, deps()),
			"pm-1",
			"code/ 全路径归属命中枢纽 PM（签名交集 + 嵌套前缀双通道）",
		);
	});

	test("git 不可解析（空输出）→ 回退目录级嵌套前缀仍命中（归一语义②通道）", () => {
		// git 对两路径都返回 null（不可解析）→ fallbackSignature 目录规范化 → 嵌套前缀命中
		const d = fakeDeps({});
		const r2 = { tabs: [{ project: "/hub", sessionId: "pm-1", role: "pm" as const }] };
		assert.equal(resolveDeliveryTarget({ project: "/hub/code" }, r2, d), "pm-1");
	});

	test("尾斜杠与 released PM 行语义保持（既有口径不回归）", () => {
		const r2 = {
			tabs: [
				{ project: "/hub/", sessionId: "pm-old", role: "pm" as const, releasedAt: "t" },
				{ project: "/hub", sessionId: "pm-new", role: "pm" as const },
			],
		};
		assert.equal(resolveDeliveryTarget({ project: "/hub/code" }, r2, deps()), "pm-new", "released 行不命中，现行 PM 命中");
	});

	test("同仓多 PM 行 → 首个命中（任务书注释口径：同仓多窗可接受）", () => {
		const r3 = {
			tabs: [
				{ project: "/hub", sessionId: "pm-first", role: "pm" as const },
				{ project: "/hub/code", sessionId: "pm-second", role: "pm" as const },
			],
		};
		assert.equal(resolveDeliveryTarget({ project: "/hub/code" }, r3, deps()), "pm-first");
	});
});

describe("锁 2：他项目 code/ → 不命中（fail-closed 保持）", () => {
	test("adaptixc2/code × pi-tab-orchestra PM 行 → null（dead-letter）", () => {
		const registry = { tabs: [{ project: HUB, sessionId: "pm-1", role: "pm" as const }] };
		const sigs = {
			[`${FOREIGN}/code`]: ["/git/adaptixc2.git", `${FOREIGN}/code`],
			[HUB]: ["/git/pi-tab-orchestra.git", HUB],
		};
		assert.equal(
			resolveDeliveryTarget({ project: `${FOREIGN}/code` }, registry, fakeDeps(sigs)),
			null,
			"跨仓签名无交集 + 无嵌套前缀 → 不命中",
		);
	});

	test("无 PM 行 / registry 失明 / 无归属 → null（既有 fail-closed 不回归）", () => {
		assert.equal(resolveDeliveryTarget({ project: "/x" }, { tabs: [] }, fakeDeps({})), null);
		assert.equal(resolveDeliveryTarget({ project: "/x" }, null), null);
		assert.equal(resolveDeliveryTarget(null, { tabs: [{ project: "/x", sessionId: "pm", role: "pm" as const }] }), null);
		assert.equal(resolveDeliveryTarget({ project: undefined }, { tabs: [{ project: "/x", sessionId: "pm", role: "pm" as const }] }), null);
	});
});

describe("锁 3：dead-letter → 台账有记录 + 事件流有 ⚠", () => {
	test("recordDeadLetterToLedger → unknown 桶落一条待处置记录（tab_ledger 合并读可见）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-dlfix-"));
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
		process.env.NODE_ENV = "test";
		try {
			recordDeadLetterToLedger({
				id: "dl-test001",
				tab: "T7·worker",
				sessionId: "sess-worker",
				kind: "结论",
				summary: "dead-letter: no active PM for owning project",
				note: "dead-letter：归属项目无现行 PM 在位",
				at: "2026-12-06T10:00:00.000Z",
			});
			const merged = loadMergedDeliveryLedger("some-other-origin");
			const rec = merged.deliveries["dl-test001"];
			assert.ok(rec, "台账有记录（unknown 桶合并读可见）");
			assert.equal(rec.tab, "T7·worker");
			assert.equal(rec.disposition, "待处置");
			assert.equal(rec.sessionId, "sess-worker");
			assert.ok(rec.note?.includes("dead-letter"), "note 标注成因");
			recordDeadLetterToLedger({ id: "dl-test001", tab: "T7·worker", sessionId: "sess-worker", at: "2026-12-06T10:00:01.000Z" });
			const again = loadMergedDeliveryLedger("some-other-origin");
			assert.equal(Object.keys(again.deliveries).length, 1, "幂等：仍一条");
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("no-active-pm 事件落事件流（⚠ 看板信号面在场，不进 watchdog 异常信号面）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-dlfix-ev-"));
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
		process.env.NODE_ENV = "test";
		try {
			const ev = await import("../core/events.ts");
			ev.emitEvent(
				{
					type: "no-active-pm",
					tab: "T7·worker",
					sessionId: "sess-worker",
					project: `${HUB}/code`,
					by: "tab",
					summary: "settle delivery dead-lettered: no active PM for owning project",
				},
				{ stateRoot: dir },
			);
			const slugDir = readdirSync(join(dir, "events")).filter((n) => !n.startsWith("."))[0];
			const evs = ev.readEvents(join(dir, "events", slugDir));
			const hit = evs.find((e) => e.type === "no-active-pm");
			assert.ok(hit, "事件流有 no-active-pm");
			assert.equal(hit?.tab, "T7·worker");
			assert.ok((ev.EVENT_TYPES as readonly string[]).includes("no-active-pm"));
			const wd = await import("../watchdog/watchdog.ts");
			assert.ok(!wd.E2_KINDS.has("no-active-pm"), "no-active-pm 不在异常信号面（信息层红线）");
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/* 真实 git 冒烟：sameRepo 原语对真路径的恒等归一（防注入测试与真实漂移） */
describe("sameRepo 真跑冒烟", () => {
	test("同一路径与自身同仓（真跑 git，无注入）", () => {
		assert.ok(sameRepo(import.meta.dirname ?? ".", import.meta.dirname ?? "."), "自身同仓");
	});
});
