/**
 * spawn 侧扩展版本校验（补录五十）。
 *
 * 验收点对号入座：
 *  ① 一致 → 零通知；② 目标旧 → 告警含两侧版本号；③ unknown / ctl 失败 → 不告警不抛；
 *  ④ 每窗只报一次；⑤ getState 响应含 version 字段；⑥ 主路径不被阻塞（抛错也不影响返回）。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CtlServer, callCtl, handleCtlRequest } from "../infra/ctl-socket.ts";
import {
	classifySpawnVersion,
	checkSpawnedTabVersion,
	resetSpawnVersionCheckOnce,
	startSpawnVersionCheck,
	discoverCtlSockets,
	type SpawnVersionDeps,
} from "../core/spawn-version-check.ts";
import { resolveCtlByPane, type CtlCandidate } from "../infra/tabs.ts";
import { LOADED_CODE_VERSION } from "../core/version.ts";
import { dispatchToTab } from "../dispatch/dispatch.ts";
import { openRegistry } from "../domain/registry.ts";

const OLD = "aaaaaaa";
const NEW = "bbbbbbb";

/**
 * 场地：真实 `CtlServer` 站替（每个候选 = 一个 socket 路径 + 它自报的 getState），
 * `discover` 直接把候选表交给 `probeSpawnedTab` 替身探——归属判据（paneId）走**产品代码**，
 * 只有「拨哪个 socket」这一层被替换（测试里不需要真起 socket，⑤ 已有真 socket 端到端）。
 */
function harness(opts: {
	candidates?: CtlCandidate[];
	paneId?: string;
	onDisk?: string;
	alive?: boolean;
	discoverThrows?: boolean;
}) {
	const notified: string[] = [];
	const logs: string[] = [];
	const candidates = opts.candidates ?? [];
	const deps: SpawnVersionDeps = {
		discover: async () => {
			if (opts.discoverThrows) throw new Error("EACCES: ctl dir unreadable");
			return candidates.map((c) => ({ sessionId: c.sessionId, socketPath: `/nonexistent/${c.sessionId}.sock` }));
		},
		paneOf: async () => opts.paneId,
		alive: async () => opts.alive ?? true,
		probe: async (sockets) => {
			const probes = candidates.filter((c) => c.live && sockets.some((s) => s.sessionId === c.sessionId));
			return { candidates, probes, raw: [] };
		},
		notify: (m) => void notified.push(m),
		log: (m) => void logs.push(m),
		retryDelaysMs: [],
		loaded: NEW,
		onDisk: () => opts.onDisk ?? NEW,
	};
	return { deps, notified, logs };
}

test("⑤ getState 响应始终带 version 字段（= 本进程加载版）", async () => {
	const deps = {
		getState: () => ({ v: 1, sessionId: "s1" }),
		steer: () => {},
		abort: () => {},
		remodel: async () => ({ model: "x/y" }),
		declareSilence: () => {},
		revokePending: () => {},
		compact: async () => ({ tokensBefore: null, estimatedTokensAfter: null, summaryLen: null, unified: false }),
	};
	const resp = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "getState" }), deps));
	assert.equal(resp.success, true);
	assert.equal(resp.data.version, LOADED_CODE_VERSION);
	assert.notEqual(LOADED_CODE_VERSION, "unknown" ); // 本仓是 git 工作树，必然是 SHA
	// 调用方显式给出的 version 不被覆盖（站替/测试可注入）
	const explicit = JSON.parse(await handleCtlRequest(
		JSON.stringify({ type: "getState" }),
		{ ...deps, getState: () => ({ v: 1, version: "stub" }) },
	));
	assert.equal(explicit.data.version, "stub");
});

test("⑤ 真实 socket 端到端：callCtl 取回 version", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-spawnver-"));
	const sock = join(dir, "ctl.sock");
	const server = new CtlServer(sock, {
		getState: () => ({ v: 1, windowId: "@9", paneId: "%9" }),
		steer: () => {},
		abort: () => {},
		compact: async () => ({ tokensBefore: null, estimatedTokensAfter: null, summaryLen: null, unified: false }),
		remodel: async () => ({ model: "x/y" }),
		declareSilence: () => {},
		revokePending: () => {},
	});
	try {
		server.start();
		await new Promise((r) => setTimeout(r, 150));
		const resp = await callCtl(sock, { type: "getState" }, 1000);
		assert.equal(resp.success, true);
		assert.equal(resp.data?.version, LOADED_CODE_VERSION);
		assert.equal(resp.data?.paneId, "%9");
	} finally {
		server.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("classify：三方比对口径", () => {
	assert.equal(classifySpawnVersion(NEW, NEW, NEW).kind, "match");
	// 目标旧 = 既不同于本进程，也不同于磁盘
	const stale = classifySpawnVersion(OLD, NEW, NEW);
	assert.equal(stale.kind, "stale");
	assert.match((stale as { detail: string }).detail, new RegExp(`${OLD}.*${NEW}`));
	// 本进程自己落后（目标 = 磁盘）→ 目标无误，静默
	assert.equal(classifySpawnVersion(NEW, OLD, NEW).kind, "match");
	// 测不出 ≠ 不一致
	assert.equal(classifySpawnVersion(undefined, NEW, NEW).kind, "unknown");
	assert.equal(classifySpawnVersion("unknown", NEW, NEW).kind, "unknown");
	// disk unknown 时无法确认目标以磁盘为准 → 按 stale 报（目标确实与本进程不同）
	assert.equal(classifySpawnVersion(OLD, NEW, "unknown").kind, "stale");
	// +dirty 不参与判定
	assert.equal(classifySpawnVersion(`${NEW}+dirty`, NEW, NEW).kind, "match");
});

test("resolveCtlByPane：paneId 归属机械判定，不猜", () => {
	const mine: CtlCandidate = { sessionId: "s-mine", live: true, windowId: "@1", paneId: "%1", version: OLD };
	const other: CtlCandidate = { sessionId: "s-other", live: true, windowId: "@2", paneId: "%2", version: NEW };
	assert.deepEqual(resolveCtlByPane([other, mine], "%1"), { kind: "probe", candidate: mine });
	// 有活进程但无一住在这个 pane：如实报 not-yours（绝不挑一个凑数）
	assert.equal(resolveCtlByPane([other], "%1").kind, "not-yours");
	// 一个都没应答：测不出（不是「别的进程住在这里」）
	assert.equal(resolveCtlByPane([{ sessionId: "s-noanswer", live: false }], "%1", []).kind, "undecidable");
	// 旧版扩展不自报 paneId → undecidable
	assert.equal(resolveCtlByPane([{ sessionId: "old", live: true, windowId: "@1", paneId: "%9" }], "%1").kind, "not-yours");
	assert.equal(resolveCtlByPane([], "%1", [{ sessionId: "old", live: true }]).kind, "no-candidates");
	assert.equal(resolveCtlByPane([], "%1").kind, "no-candidates");
	// 窗已消失 / 拿不到 paneId → 无法归属：一律不认领（保守，绝不挑一个凑数）
	assert.equal(resolveCtlByPane([mine], undefined).kind, "not-yours");
	assert.equal(resolveCtlByPane([mine], "").kind, "not-yours");
});

test("① 目标与本进程一致 → 零通知", async () => {
	resetSpawnVersionCheckOnce();
	const h = harness({ paneId: "%1", candidates: [{ sessionId: "s", live: true, paneId: "%1", version: NEW }] });
	await checkSpawnedTabVersion(h.deps, { tmuxWindowId: "@1", label: "w1" });
	assert.deepEqual(h.notified, []);
	assert.ok(h.logs.some((l) => /一致/.test(l)), h.logs.join("|"));
});

test("② 目标跑旧代码 → 告警一次且两侧版本号都在", async () => {
	resetSpawnVersionCheckOnce();
	const h = harness({ paneId: "%1", candidates: [{ sessionId: "s", live: true, paneId: "%1", version: OLD }] });
	await checkSpawnedTabVersion(h.deps, { tmuxWindowId: "@1", label: "w2" });
	assert.equal(h.notified.length, 1);
	assert.match(h.notified[0]!, new RegExp(OLD));
	assert.match(h.notified[0]!, new RegExp(NEW));
	assert.match(h.notified[0]!, /旧代码/);
	// ④ 同一窗再跑一次（同一 spawn 内的重复校验）→ 不重复告警
	await checkSpawnedTabVersion(h.deps, { tmuxWindowId: "@1", label: "w2" });
	assert.equal(h.notified.length, 1);
	// 另一个窗仍然可以各自报一次
	await checkSpawnedTabVersion(h.deps, { tmuxWindowId: "@2", label: "w2b" });
	assert.equal(h.notified.length, 2);
});

test("③ unknown / 无候选 / 归属不明 / 探测抛错 → 都不告警、不抛", async () => {
	resetSpawnVersionCheckOnce();
	const cases: Array<Parameters<typeof harness>[0]> = [
		{ paneId: "%1", candidates: [{ sessionId: "s", live: true, paneId: "%1", version: "unknown" }] },
		{ paneId: "%1", candidates: [] },
		{ paneId: "%1", candidates: [{ sessionId: "old", live: true, windowId: "@1" }] },
		{ paneId: undefined, candidates: [{ sessionId: "s", live: true, paneId: "%1", version: OLD }] },
		{ paneId: "%1", candidates: [], discoverThrows: true },
		{ paneId: "%1", alive: false, candidates: [{ sessionId: "s", live: true, paneId: "%1", version: OLD }] },
	];
	for (const [i, c] of cases.entries()) {
		const h = harness(c);
		await checkSpawnedTabVersion(h.deps, { tmuxWindowId: `@x${i}`, label: `w3-${i}` });
		assert.deepEqual(h.notified, [], `case ${i} 不该告警`);
	}
});

test("③ ctl 端口不存在（socket 拨不通）→ 不告警、不抛", async () => {
	resetSpawnVersionCheckOnce();
	const notified: string[] = [];
	await checkSpawnedTabVersion(
		{
			discover: async () => [{ sessionId: "gone", socketPath: "/nonexistent/ctl/gone.sock" }],
			paneOf: async () => "%1",
			alive: async () => true,
			notify: (m) => void notified.push(m),
			retryDelaysMs: [],
			loaded: NEW,
			onDisk: () => NEW,
		},
		{ tmuxWindowId: "@1", label: "gone" },
	);
	assert.deepEqual(notified, []);
});

test("⑥ 主路径不被阻塞：startSpawnVersionCheck 立即返回；onDisk/discover 抛错也不外泄", async () => {
	resetSpawnVersionCheckOnce();
	const logs: string[] = [];
	const started = Date.now();
	startSpawnVersionCheck(
		{
			discover: () => {
				throw new Error("boom");
			},
			paneOf: async () => "%1",
			alive: async () => true,
			log: (m) => void logs.push(m),
			retryDelaysMs: [],
			loaded: NEW,
			onDisk: () => NEW,
		},
		{ tmuxWindowId: "@1", label: "w6" },
	);
	// 同步返回（内部只 setImmediate）——毫秒级
	assert.ok(Date.now() - started < 50, "startSpawnVersionCheck 不得同步阻塞");
	await new Promise((r) => setTimeout(r, 50));
	assert.ok(logs.some((l) => /check failed/.test(l)), logs.join("|"));
});

test("⑥ 派遣主路径：校验钩子抛错也不影响派造成败与返回值", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-disp-spawnver-");
	const prevRoot = process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = dir;
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-spawnver-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

	try {
		const registry = openRegistry(join(dir, "tabs.json"));
		let hookCalled = 0;
		const out = await dispatchToTab(
			{
				tmux: {
					spawnTab: async () => ({ ok: true, windowId: "@7", paneId: "%7", message: "spawned" }),
					listWindows: async () => [],
				} as never,
				registry,
				tabs: [],
				origin: { cwd: "/tmp/proj", sessionId: "0199aabb", file: "/tmp/proj/s.jsonl" },
				maxTabs: 8,
				git: async () => null,
				mailboxDir: dir,
				spawnVersionHook: () => {
					hookCalled++;
					throw new Error("hook exploded");
				},
			} as never,
			{ mode: "clean", targetCwd: "/tmp/proj2", name: "t1", briefing: "do the thing" } as never,
		);
		assert.equal(out.ok, true);
		assert.equal(out.windowId, "@7");
		assert.equal(hookCalled, 1);
	} finally {
		if (prevRoot === undefined) delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
		else process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = prevRoot;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("discoverCtlSockets：目录不存在 → 空集（不抛）", () => {
	assert.deepEqual(discoverCtlSockets("/nonexistent/state-root"), []);
});
