/**
 * origin-retire 回归锁（docs/TASKBOOK-origin-retire.md §五.1）：
 * 三起实证事故的结构性封堵——
 *   ① T8010 汇报死 origin：tab 换项目归属（reload-adopt）后投递 → 投新项目现任
 *      PM，旧 origin 零入账（收件人 = 归属判据，非血统指针）；
 *   ② 无 PM 在位项目 → dead-letter（不入账不投递）+ no-active-pm 事件留痕，
 *      fail-closed（「无活派遣关系不入账」缝隙的本体修复）；
 *   ③ 现任管家 tab_history 读本项目行 → 放行（门禁唯一判据 = 项目归属，
 *      出身支 row.originSessionId === caller 已退役）。
 * 外加：全仓 grep 白名单核查（tab 活记录路径无 originSessionId 消费）。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveDeliveryTarget } from "../delivery/delivery.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";

// Declared hub fixture (manifest leg 2)
const HOME = makeHubFixture("manifest-orr-").root;
import { checkHistoryLineage } from "../domain/history-lineage.ts";

/* ---------------- ① T8010：tab 换归属后投递给新项目现任 PM ---------------- */

describe("事故①回归锁（T8010）：归属判据随 reload-adopt 更新", () => {
	test("tab 归属项目 A → 投 A 的现任 PM；tab 被改派项目 B 后 → 投 B 的现任 PM（旧 origin 零命中）", () => {
		const registryA = {
			tabs: [
				{ project: "/proj/a", sessionId: "pm-a", role: "pm" as const },
				{ project: "/proj/a", sessionId: "tab-1" },
			],
		};
		// 旧 origin 会话（01a2063b 形态）即使还活着也拿不到投递——收件人按归属现查
		assert.equal(resolveDeliveryTarget({ project: "/proj/a" }, registryA), "pm-a");
		// reload-adopt 改派：tab 行 project → /proj/b（归属更新），旧 origin 会话不在链上
		const registryB = {
			tabs: [
				{ project: "/proj/b", sessionId: "pm-b", role: "pm" as const },
				{ project: "/proj/b", sessionId: "tab-1" },
			],
		};
		assert.equal(resolveDeliveryTarget({ project: "/proj/b" }, registryB), "pm-b");
		assert.notEqual(resolveDeliveryTarget({ project: "/proj/b" }, registryB), "pm-a", "旧 origin 零命中");
	});
});

/* ---------------- ② 无 PM 在位 → dead-letter + no-active-pm ---------------- */

describe("事故②回归锁：无 PM 在位 fail-closed", () => {
	test("归属项目无 PM 行 → resolveDeliveryTarget 返回 null（调用方 dead-letter + no-active-pm 事件）", () => {
		const registry = { tabs: [{ project: "/proj/lonely", sessionId: "tab-x" }] };
		assert.equal(resolveDeliveryTarget({ project: "/proj/lonely" }, registry), null);
		assert.equal(resolveDeliveryTarget({ project: "/proj/none" }, { tabs: [] }), null);
		assert.equal(resolveDeliveryTarget({ project: "/proj/x" }, null), null, "registry 失明 → null");
	});
	test("no-active-pm 是合法事件类型（事件留痕可归因）", async () => {
		const { EVENT_TYPES } = await import("../core/events.ts");
		assert.ok((EVENT_TYPES as readonly string[]).includes("no-active-pm"), "EVENT_TYPES 含 no-active-pm");
	});
	test("settle 管线 dead-letter：无 PM → 不入账（台账文件不产生）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-ort-dl-"));
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
		process.env.NODE_ENV = "test";
		try {
			const { deliverOnSettle } = await import("../delivery/delivery.ts");
			const sessionFile = join(dir, "tab.jsonl");
			writeFileSync(sessionFile, "");
			const outcome = await deliverOnSettle({
				originSessionId: null, // settleDelivery 在无 PM 时直接 return，不进管线；此处模拟管线入口 null
				tabSessionId: "tab-x",
				tabCwd: dir,
				label: "tab-x",
				mailboxDir: join(dir, "mailbox"),
				sessionFile,
			});
			assert.equal(outcome.delivered, undefined, "无收件人不投递");
			assert.ok(!existsSync(join(dir, "delivery-ledger")), "零台账（不留死账）");
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/* ---------------- ③ 现任管家 tab_history 按归属放行 ---------------- */

describe("事故③回归锁：tab_history 门禁归属唯一判据", () => {
	const ME = "aaaa0000-0000-4000-8000-0000000000aa";
	test("现任管家（本项目 PM 行）读本项目工人行 → 放行（即使工人行从未属于本会话血缘）", () => {
		const rows = [
			{ windowId: "@me", label: "me-pm", project: HOME, sessionFile: `/x/x_${ME}.jsonl`, role: "pm" },
			// 工人行无 originSessionId（origin-retire 后形态），且sessionId 与管家无关
			{ windowId: "@0", label: "worker", project: HOME + "/", sessionId: "bbbb0000-0000-4000-8000-0000000000bb" },
		];
		const v = checkHistoryLineage({ label: "worker" }, { callerSessionId: ME, registryRows: rows, env: {} });
		assert.deepEqual(v, { ok: true }, "归属匹配放行——出身判据退役后正主不再被拒");
	});
	test("他项目行仍拒（门禁语义保留）", () => {
		const rows = [
			{ windowId: "@me", label: "me-pm", project: HOME, sessionFile: `/x/x_${ME}.jsonl`, role: "pm" },
			{ windowId: "@1", label: "foreign", project: makeHubFixture("manifest-orr-o-").root, sessionId: "cccc0000-0000-4000-8000-0000000000cc" },
		];
		const v = checkHistoryLineage({ label: "foreign" }, { callerSessionId: ME, registryRows: rows, env: {} });
		assert.equal(v.ok, false);
	});
});

/* ---------------- §五.2 grep 白名单核查 ---------------- */

describe("§五.2 grep 白名单：tab 活记录路径无 originSessionId 消费", () => {
	test("registry/快照/信封写读路径不消费行值出身（事件流/队列/ledger 存量除外）", async () => {
		const { readFileSync, readdirSync } = await import("node:fs");
		const root = new URL("..", import.meta.url).pathname;
		const forbidden = [
			"domain/registry.ts", // registry 行
			"core/self-tab.ts", // 身份投影
			"infra/manage-scope.ts", // 管理面
			"tools/board.ts", // reportContract
		];
		const violations: string[] = [];
		for (const rel of forbidden) {
			const text = readFileSync(join(root, rel), "utf8")
				.replace(/^\s*\/\/.*$/gm, "") // 行注释
				.replace(/\/\*[\s\S]*?\*\//g, ""); // 块注释
			if (/[\s.(]originSessionId\b/.test(text)) {
				violations.push(rel);
			}
		}
		assert.deepEqual(violations, [], `白名单外不得消费 originSessionId：${violations.join(", ")}`);
	});
	test("dispatch upsert 不落出身字段（写侧退役）", async () => {
		const text = readFileSync(join(root2(), "dispatch/dispatch.ts"), "utf8");
		const upsertBlock = text.slice(text.indexOf("deps.registry.upsert"), text.indexOf("createdAt: new Date().toISOString()"))
			.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
		assert.ok(!/originSessionId/.test(upsertBlock), "registry upsert 无 originSessionId");
		assert.ok(/dispatched: true/.test(text), "派遣形态哨兵在写侧");
	});
	function root2(): string {
		return new URL("..", import.meta.url).pathname;
	}
});
