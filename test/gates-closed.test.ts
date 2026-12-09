/**
 * gates-closed — 表闭合闸门（guard-unify 腿 A 步骤②，结构性测试②①）。
 *
 * 遍历 GATES × Relation：每格构造最小 fixture 断言放行/拒绝与 allow 一致。
 * 加一道门自动要求穷举五种关系；加一种关系自动要求每道门表态。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";

import { GATES, allows, gate, GATE_NAMES } from "../domain/gates.ts";
import { RELATIONS, relation, type Caller, type Relation, type RelationFacts, type RowTarget } from "../domain/relation.ts";

const ME = "sess-caller";
const WORKER_SID = "sess-worker";

const callerPm: Caller = { sessionId: ME, project: "/opt/workspace/projects/pi-tab-orchestra", role: "pm" };
const callerSteward: Caller = { sessionId: ME, project: "/opt/workspace/steward", role: "pm", isSteward: true };
const callerWorker: Caller = { sessionId: ME, project: "/opt/workspace/projects/other", role: "worker" };

const factsDispatch: RelationFacts = { dispatchedBy: (sid, t: RowTarget) => sid === ME && t.sessionId === WORKER_SID };

/** 逐关系构造最小目标 fixture。 */
function targetFor(rel: Relation): RowTarget {
	switch (rel) {
		case "SELF":
			return { kind: "row", sessionId: ME, project: callerPm.project };
		case "STEWARD_SCOPE":
			return { kind: "row", sessionId: "anyone", project: "/opt/workspace/projects/foreign" };
		case "OWN_WORKER":
			return { kind: "row", sessionId: WORKER_SID, project: "/opt/workspace/projects/foreign" };
		case "OWN_PROJECT":
			return { kind: "row", sessionId: "sameproj-sid", project: callerPm.project };
		case "UNDECLARED":
			return { kind: "row", sessionId: "any-sid", project: "/undeclared/hub" };
		case "FOREIGN":
			return { kind: "row", sessionId: "foreign-sid", project: "/opt/workspace/projects/foreign" };
	}
}

describe("gates-closed：表闭合（GATES × Relation 全格断言）", () => {
	test("表形态完整：七行门、字段闭集、无重复门名（guard leg C：bash-text 删、file-write 增）", () => {
		assert.deepEqual(GATE_NAMES, ["board-visible", "wake-worthy", "spawn-target", "file-write", "hands-on", "spawn-role", "history-read"]);
		for (const g of GATES) {
			assert.ok(g.tools.length > 0, `${g.name}: tools 非空`);
			assert.ok(["row", "path", "text", "any"].includes(g.target), `${g.name}: target 形态合法`);
			assert.ok(g.allow.length > 0, `${g.name}: allow 非空`);
		}
	});

	test("逐门 × 逐关系：allows() 与 allow 列表一致（含 plusRowRule 短路）", () => {
		for (const g of GATES) {
			for (const rel of RELATIONS) {
				const expect = (g.allow as readonly string[]).includes(rel);
				assert.equal(allows(g, rel), expect, `${g.name} × ${rel}: allow 表一致`);
			}
			// plusRowRule 短路：行规则命中 → 放行（仅 board-visible 声明）
			assert.equal(allows(g, "FOREIGN", g.name === "board-visible"), g.name === "board-visible", `${g.name}: plusRowRule 短路只在声明行生效`);
		}
	});

	test("relation() 顺序固定：SELF > STEWARD_SCOPE > OWN_WORKER > OWN_PROJECT > UNDECLARED > FOREIGN", () => {
		// SELF 优先于 steward（本人行不是监督面）
		assert.equal(relation(callerSteward, { kind: "row", sessionId: ME, project: "/opt/workspace/steward" }), "SELF");
		// SELF 优先于 OWN_WORKER（本人行不因台账派遣记录误判）
		assert.equal(relation(callerPm, { kind: "row", sessionId: ME, project: "/x" }, factsDispatch), "SELF");
		// STEWARD_SCOPE 优先于 OWN_WORKER / OWN_PROJECT
		assert.equal(relation(callerSteward, { kind: "row", sessionId: WORKER_SID, project: callerPm.project }, factsDispatch), "STEWARD_SCOPE");
		// OWN_WORKER 优先于 OWN_PROJECT（台账血缘跨项目）
		const pmForeignDispatch: Caller = { sessionId: ME, project: "/opt/workspace/projects/pi-tab-orchestra", role: "pm" };
		assert.equal(relation(pmForeignDispatch, { kind: "row", sessionId: WORKER_SID, project: "/opt/workspace/projects/ada" + "ptixc2" }, factsDispatch), "OWN_WORKER");
		// OWN_PROJECT（sameRepo 嵌套）优先于 FOREIGN
		assert.equal(relation(callerPm, { kind: "row", sessionId: "x", project: "/opt/workspace/projects/pi-tab-orchestra/code" }), "OWN_PROJECT");
		// declarative-guard 腿 A：adaptixc2 无声明 → UNDECLARED 放行（FOREIGN 只对双声明不同枢纽；
		// 真正的 FOREIGN 兜底由 manifest-relation 的合成双声明 fixture 锁定）。
		assert.equal(relation(callerWorker, { kind: "row", sessionId: "f", project: "/opt/workspace/projects/ada" + "ptixc2" }), "UNDECLARED");
		// 路径型目标：无 SELF/OWN_WORKER（非行型）
		assert.equal(relation(callerPm, { kind: "path", project: "/opt/workspace/projects/pi-tab-orchestra/code" }), "OWN_PROJECT");
		assert.equal(relation(callerPm, { kind: "path", project: "/opt/workspace/projects/ada" + "ptixc2" }), "UNDECLARED");
	});

	test("isSteward 绑 PM 行不绑项目：steward 项目内 worker 不获 STEWARD_SCOPE", () => {
		const stewardWorker: Caller = { sessionId: "w", project: "/opt/workspace/steward", role: "worker" };
		assert.notEqual(relation(stewardWorker, { kind: "row", sessionId: "x", project: "/opt/workspace/projects/foreign" }), "STEWARD_SCOPE");
		// PM 行但项目不在 steward 家 → 非 steward
		const pmElsewhere: Caller = { sessionId: "pm", project: "/opt/workspace/projects/other", role: "pm" };
		assert.notEqual(relation(pmElsewhere, { kind: "row", sessionId: "x", project: "/opt/workspace/projects/foreign" }), "STEWARD_SCOPE");
	});

	test("declarative-guard 腿 A：无声明（任一侧 projectOf 解析不出）→ UNDECLARED 放行（负向锁：FOREIGN 回归即红）；台账无记录不给 OWN_WORKER", () => {
		// Caller project undeclared (fixture paths are not declared hubs on this machine).
		const undeclaredCaller: Caller = { project: "/opt/workspace/ops", role: "pm" };
		assert.equal(relation(undeclaredCaller, { kind: "row", sessionId: "x", project: callerPm.project! }), "UNDECLARED");
		// Caller declared, target undeclared.
		assert.equal(relation(callerPm, { kind: "row", sessionId: "x", project: "/tmp/nowhere" }), "UNDECLARED");
		// Both undeclared.
		assert.equal(relation({ project: "/tmp/a", role: "pm" }, { kind: "row", project: "/tmp/b" }), "UNDECLARED");
		// No sessionId caller (identity unknown): undeclared target still passes.
		const noSid: Caller = { project: "/opt/workspace/ops", role: "worker" };
		assert.equal(relation(noSid, { kind: "row", sessionId: WORKER_SID, project: callerPm.project! }, factsDispatch), "UNDECLARED");
		// dispatchedBy 未注入（缺省 facts）→ 无 OWN_WORKER
		const rel = relation(callerPm, { kind: "row", sessionId: WORKER_SID, project: "/opt/workspace/projects/ada" + "ptixc2" });
		assert.notEqual(rel, "OWN_WORKER");
		// undeclared target must NOT be FOREIGN (single-rule negative lock)
		assert.notEqual(rel, "FOREIGN");
	});

	test("每道门表态：新增关系自动要求每门 allow 覆盖（结构断言）", () => {
		// 若未来新增 Relation 值而忘改某门，本断言在编译期 satisfies 已拦；此处运行期
		// 防御性复核：allow 值都在 RELATIONS 闭集内。
		for (const g of GATES) {
			for (const a of g.allow) {
				assert.ok(RELATIONS.includes(a), `${g.name}: allow 值 ${a} 在关系闭集内`);
			}
		}
	});

	test("gate() 查询：已知门返回行，未知门 undefined（fail-closed）", () => {
		assert.equal(gate("hands-on")?.allow.includes("OWN_PROJECT"), true);
		assert.equal(gate("no-such-gate"), undefined);
	});
});
