/**
 * leak-sentinel.test.ts — 泄漏哨兵（2026-11-15 事故回执）：
 * route-clear.test.ts 早期版本未自设 STATE_ROOT，emitEvent 兜底 fixedStateRoot()
 * 落真实根（events/a 6 条夹具边）。本测试结构化封堵同类泄漏：
 * 1) 测试进程自声明 PI_PPS_TEST=1（不依赖 npm wrapper 的 NODE_ENV）→
 *    assertNotProductionStateRoot 护栏无条件生效；
 * 2) 跑一条真实 runRoute 全链路（事件/registry/mailbox 全写路径），前后对
 *    生产状态根做全量文件清单 diff——零新增零改动；
 * 3) 反向证明护栏活着：NODE_ENV=test 下显式写生产根必须抛。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { runRoute } from "../tools/route.ts";
import { assertNotProductionStateRoot, productionStateRoot } from "../core/test-guard.ts";

// 1) 自声明：本进程后续所有写路径受护栏看管（结构性隔离，非约定隔离）
process.env.PI_PPS_TEST = "1";
const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-leak-sentinel-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

/** 生产根全量清单：相对路径 → (size, mtimeMs)。含 events/tabs.json/snapshot 等一切。 */
function productionInventory(): Map<string, string> {
	const root = productionStateRoot();
	const out = new Map<string, string>();
	const walk = (dir: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of entries) {
			const full = join(dir, name);
			const rel = full.slice(root.length + 1);
			const st = statSync(full);
			if (st.isDirectory()) walk(full);
			// ctl socket 是活窗 pi 进程的合法运行时文件（并发创建/消亡），非测试落账面
			else if (!rel.startsWith("ctl/") || !rel.endsWith(".sock")) out.set(rel, `${st.size}:${st.mtimeMs}`);
		}
	};
	walk(root);
	return out;
}

const PROJ_B = mkdtempSync(join(tmpdir(), "pps-leak-proj-b-"));
const PROJ_A = mkdtempSync(join(tmpdir(), "pps-leak-proj-a-"));

const makeTmuxStub = () => ({
	listWindows: async () => [{ windowId: "@w2", paneId: "%2", index: 1, name: "proj-b-def456", dead: false, active: false, currentCommand: "pi", currentPath: PROJ_B }],
	focusTab: async () => {},
});

test("泄漏哨兵：真实 runRoute 全链路后生产状态根零增量", async () => {
	const before = productionInventory();

	const registry = {
		load: () => [
			{ windowId: "@w2", label: "proj-b-def456", project: PROJ_B, role: "pm" as const, sessionId: "b-1", dead: false, createdAt: new Date().toISOString() },
		],
		upsert: () => {},
		persist: () => {},
	};
	const out = await runRoute(
		{ tmux: makeTmuxStub(), registry: registry as never, mailboxDir: join(STATE_ROOT, "mailbox"), self: { label: "pm-a", project: PROJ_A, sessionId: "pm-1", file: join(STATE_ROOT, "pm.jsonl") } } as never,
		{ target: PROJ_B, message: "泄漏哨兵探测" },
	);
	assert.equal(out.ok, true, `runRoute 应成功：${out.message.split("\n")[0]}`);

	const afterMap = productionInventory();
	const added = [...afterMap.keys()].filter((k) => !before.has(k));
	const changed = [...before.keys()].filter((k) => before.get(k) !== afterMap.get(k));
	assert.deepEqual(added, [], `生产状态根不得新增文件：${added.join(", ")}`);
	assert.deepEqual(changed, [], `生产状态根不得改文件：${changed.join(", ")}`);
});

test("泄漏哨兵：护栏活着——NODE_ENV=test 下写生产根必须抛", () => {
	assert.throws(() => assertNotProductionStateRoot(productionStateRoot()));
	assert.throws(() => assertNotProductionStateRoot(join(productionStateRoot(), "events", "a")));
});

test("泄漏哨兵：隔离根不触发护栏（阴性对照）", () => {
	assert.doesNotThrow(() => assertNotProductionStateRoot(STATE_ROOT));
});

/** 供 npm 外直跑验证：子进程模拟「忘记设 env 的裸 node --test」场景，护栏必须兜住。 */
if (process.env["PPS_LEAK_SENTINEL_PROBE"] === "1") {
	const r = spawnSync(process.execPath, ["--test", new URL(import.meta.url).pathname], {
		env: { ...process.env, NODE_ENV: "test", PI_PPS_TEST: undefined, PPS_LEAK_SENTINEL_PROBE: undefined, PI_TAB_ORCHESTRA_STATE_ROOT: undefined },
		encoding: "utf8",
	});
	console.log("probe exit:", r.status, /pps-test-guard/.test(r.stdout + r.stderr) ? "guard-fired" : "guard-MISSING");
}
