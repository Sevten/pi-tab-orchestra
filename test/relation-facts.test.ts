/**
 * guard-unify 腿 A 步骤⑤ — OWN_WORKER 以投递台账为源（fail-closed）回归锁。
 *
 * 判据（domain/relation-facts.ts）：台账 `<callerSessionId>.json` 里存在
 * 「记录 sessionId === 目标行 sessionId」的投递记录 → OWN_WORKER；
 * 台账无记录/读失败/目标行无 sessionId → fail-closed（回落 OWN_PROJECT/FOREIGN）。
 * 验收（taskbook 步骤⑤）：对账缺口不新增——哨兵 147 笔老缺口不修，本单要求
 * PM 自家派遣的台账记录完整（tab_ledger 对账面呈现，此处锁「有记录才给」单侧）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe, beforeEach, afterEach } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dispatchedByLedger, productionFacts } from "../domain/relation-facts.ts";
import { relation } from "../domain/relation.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pps-gu-facts-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
});
afterEach(() => {
	delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	rmSync(root, { recursive: true, force: true });
});

const workerSid = "worker-sess-id";
const callerSid = "pm-session-id";

function writeLedger(sessionId: string, deliveries: Array<{ id: string; sessionId?: string }>): void {
	mkdirSync(join(root, "delivery-ledger"), { recursive: true });
	writeFileSync(
		join(root, "delivery-ledger", `${sessionId}.json`),
		JSON.stringify({
			v: 1,
			updatedAt: new Date().toISOString(),
			deliveries: Object.fromEntries(deliveries.map((d, i) => [d.id ?? `d${i}`, { id: d.id ?? `d${i}`, tab: "t", sessionId: d.sessionId ?? "", kind: "结论", settledAt: new Date().toISOString(), disposition: "待处置", history: [] }])),
		}),
	);
}

describe("dispatchedByLedger（台账源，fail-closed）", () => {
	test("有派遣记录（caller 台账含目标行 sessionId）→ true", () => {
		writeLedger(callerSid, [{ id: "dl-1", sessionId: workerSid }]);
		assert.equal(dispatchedByLedger(callerSid, { kind: "row", sessionId: workerSid, project: "/x" }), true);
	});

	test("台账无记录（caller 无台账文件）→ false（fail-closed）", () => {
		assert.equal(dispatchedByLedger(callerSid, { kind: "row", sessionId: workerSid, project: "/x" }), false);
	});

	test("台账存在但目标行不在派遣集 → false", () => {
		writeLedger(callerSid, [{ id: "dl-1", sessionId: "other-sess" }]);
		assert.equal(dispatchedByLedger(callerSid, { kind: "row", sessionId: workerSid, project: "/x" }), false);
	});

	test("目标行无 sessionId（考古行）→ false；坏台账文件 → false；读失败 → false", () => {
		writeLedger(callerSid, [{ id: "dl-1", sessionId: workerSid }]);
		assert.equal(dispatchedByLedger(callerSid, { kind: "row", project: "/x" }), false, "考古行不给");
		mkdirSync(join(root, "delivery-ledger"), { recursive: true });
		writeFileSync(join(root, "delivery-ledger", `${callerSid}.json`), "{broken");
		assert.equal(dispatchedByLedger(callerSid, { kind: "row", sessionId: workerSid, project: "/x" }), false, "坏文件 fail-closed");
	});

	test("relation() 集成：跨项目派遣 → OWN_WORKER（台账在场）；同仓无台账 → OWN_PROJECT 兑底", () => {
		writeLedger(callerSid, [{ id: "dl-1", sessionId: workerSid }]);
		const caller = { sessionId: callerSid, project: "/opt/workspace/projects/pi-tab-orchestra", role: "pm" as const };
		// 跨项目 + 台账派遣 → OWN_WORKER（项目等值不成立时台账血缘是唯一判据）
		assert.equal(
			relation(caller, { kind: "row", sessionId: workerSid, project: "/opt/workspace/projects/ada" + "ptixc2" }, productionFacts(root)),
			"OWN_WORKER",
		);
		// 台账缺席（新临时根）→ 同仓回落 OWN_PROJECT、跨仓回落 FOREIGN
		const freshRoot = mkdtempSync(join(tmpdir(), "pps-gu-facts-empty-"));
		try {
			assert.equal(
				relation(caller, { kind: "row", sessionId: workerSid, project: "/opt/workspace/projects/pi-tab-orchestra/code" }, productionFacts(freshRoot)),
				"OWN_PROJECT",
				"同仓无台账记录 → OWN_PROJECT 兑底（fail-closed 不误断血缘）",
			);
			// declarative-guard leg A: undeclared target -> UNDECLARED (pass).
			assert.equal(
				relation(caller, { kind: "row", sessionId: workerSid, project: "/opt/workspace/projects/ada" + "ptixc2" }, productionFacts(freshRoot)),
				"UNDECLARED",
			);
		} finally {
			rmSync(freshRoot, { recursive: true, force: true });
		}
	});

	test("hands-on 门集成：跨项目 + 台账派遣 → 放行（OWN_WORKER allow）", async () => {
		writeLedger(callerSid, [{ id: "dl-1", sessionId: workerSid }]);
		const { checkHandsOnTarget } = await import("../domain/convocation-action.ts");
		const rows = [{ windowId: "@x", label: "cross-worker", project: "/opt/workspace/projects/ada" + "ptixc2", sessionId: workerSid }];
		assert.equal(
			checkHandsOnTarget("tab_close", rows[0], { caller: { sessionId: callerSid, project: "/opt/workspace/projects/pi-tab-orchestra", role: "pm" }, registryRows: rows as never, env: { PI_PPS_STEWARD_HOME: "/nonexistent-steward" } }),
			undefined,
			"跨项目派遣工人动手面放行（OWN_WORKER）",
		);
	});
});
