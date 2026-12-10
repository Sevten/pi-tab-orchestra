import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildContract,
	buildDispatchMessage,
	projectName,
	resolveMode,
	writeTabEnterBreadcrumb,
	dispatchToTab,
	type DispatchPlan,
} from "../dispatch/dispatch.ts";
import { findLastEnter, type EntryLike } from "../core/breadcrumbs.ts";
import { openRegistry } from "../domain/registry.ts";
import type { GitRunner } from "../domain/evidence.ts";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { mkdtempSync as mkStateTmp, rmSync as rmState } from "node:fs";
import { tmpdir as stateTmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { after as afterAll } from "node:test";

// 单 1 必修 2：派遣会落 spawn 事件——状态根必须显式隔离（绝不写生产根）。
const TEST_STATE_ROOT = mkStateTmp(joinPath(stateTmpdir(), "pps-dispatch-state-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = TEST_STATE_ROOT;
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkStateTmp(joinPath(stateTmpdir(), "pps-dispatch-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

process.env.PI_PPS_EVENTS_PROJECT = process.env.PI_PPS_EVENTS_PROJECT ?? "test-junk";
afterAll(() => rmState(TEST_STATE_ROOT, { recursive: true, force: true }));

/** Hermetic git fake: every command fails (non-git project). */
const noGit: GitRunner = async () => null;

function plan(over: Partial<DispatchPlan> = {}): DispatchPlan {
	return {
		mode: "clean",
		targetCwd: "/proj/b",
		briefing: "fix the bug",
		...over,
	};
}

test("buildDispatchMessage: clean uses briefing, contract appended", () => {
	const msg = buildDispatchMessage(plan(), "origin");
	assert.match(msg, /^fix the bug/);
	assert.match(msg, /Dispatch contract/);
	// U1 (R1 copy rewrite): the contract states the pull-mode delivery truth.
	assert.match(msg, /Workers have no sending permission/);
	assert.match(msg, /branch commit \+ push/);
	assert.doesNotMatch(msg, /mails your final reply|delivery is mechanical/i);
});

test("buildDispatchMessage: empty body → no message (manual)", () => {
	assert.equal(buildDispatchMessage(plan({ briefing: undefined }), "o"), "");
});

test("buildContract always returns the pull-mode delivery contract (B3 统一, U1 copy)", () => {
	assert.match(buildContract(plan(), "o"), /Workers have no sending permission/);
	assert.match(buildContract(plan({ mode: "adopt", briefing: undefined, kickoff: "go" }), "o"), /tab_history\(label\)/);
});

test("resolveMode: auto resolves by sessionId presence", () => {
	assert.equal(resolveMode("auto", true), "adopt");
	assert.equal(resolveMode("auto", false), "clean");
	assert.equal(resolveMode(undefined, false), "clean");
	assert.equal(resolveMode("carry", false), "carry");
});

test("projectName", () => {
	assert.equal(projectName("/a/b/c"), "c");
	assert.equal(projectName("/a/b/"), "b");
	assert.equal(projectName("/"), "/");
});

/* tab marker（已退役）：markerFromIdentity 由 registry 行构造面包屑入参 ------ */

test("markerFromIdentity: identity row shapes breadcrumb input; null without dispatched marker", async () => {
	const { markerFromIdentity } = await import("../core/self-tab.ts");
	const good = markerFromIdentity({
		record: { windowId: "@1", label: "l", project: "/p", createdAt: "t", dispatched: true, mailbox: "/m" },
		label: "l", mailbox: "/m",
	});
	assert.equal(good?.origin.sessionId, "", "出身坐标退役：origin 会话 id 诚实留空");
	assert.equal(markerFromIdentity(null), null);
	assert.equal(markerFromIdentity({ record: { windowId: "@1", label: "l", project: "/p", createdAt: "t" }, label: "l" }), null); // 无 dispatched 标记 = 非派遣
});

/* tab enter breadcrumb ----------------------------------------------- */

test("writeTabEnterBreadcrumb: writes once, skips if already entered", () => {
	const marker = {
		v: 1,
		origin: { cwd: "/a", sessionId: "s1", file: "/f" },
		label: "l",
		mailbox: "/m",
	};
	let entries: EntryLike[] = [];
	const sink = {
		appendEntry: (type: string, data?: unknown) => {
			// Mirror the real CustomEntry shape.
			const entry = { type: "custom", customType: type, data } as EntryLike;
			entries.push(entry);
		},
	};
	assert.equal(writeTabEnterBreadcrumb(sink, marker, () => entries), true);
	assert.equal(writeTabEnterBreadcrumb(sink, marker, () => entries), false);
	assert.equal(entries.length, 1);
	assert.equal(findLastEnter(entries)?.from.sessionId, "s1");
});

/* return pipeline ----------------------------------------------------- */

/* P1 evidence --------------------------------------------------------- */

const B = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const NOW = "f6e5d4c3b2a1908f7e6d5c4b3a29180f7e6d5c4b";

test("dispatchToTab: kickoff mailed, no blocking injection, no hidden ledger", async () => {
	const fs = await import("node:fs/promises");
	const { openRegistry } = await import("../domain/registry.ts");
	const { listDownlinksFor, takeDownlink, DOWNLINK_ENV_VAR } = await import("../delivery/downlink.ts");
	const dir = await fs.mkdtemp("/tmp/pps-disp-");
	try {
		const HEAD = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
		const git: GitRunner = async (args) =>
			args[0] === "rev-parse"
				? { code: 0, stdout: `${HEAD}\n` }
				: { code: 0, stdout: " M w.ts\n" };
		let envJson: Record<string, string> | undefined;
		let readyCalled = false;
		let watched: { nonce: string; windowId: string } | undefined;
		const tmux = {
			spawnTab: async (opts: { envJson?: Record<string, string> }) => {
				envJson = opts.envJson;
				return { ok: true, windowId: "@5", paneId: "%9", message: "" };
			},
			waitForPiReady: async () => {
				readyCalled = true;
				return { ok: true, reason: "ready" };
			},
			sendText: async () => true,
		};
		const registry = openRegistry(`${dir}/tabs.json`);
		const outcome = await dispatchToTab(
			{
				tmux: tmux as never,
				registry,
				tabs: [],
				origin: { cwd: "/a", sessionId: "origin-s1", file: "/a/f.jsonl" },
				maxTabs: 5,
				git,
				mailboxDir: dir,
				onKickoff: (info) => (watched = info),
			},
			plan({ targetCwd: "/proj/b", briefing: "do it" }),
		);
		assert.equal(outcome.ok, true);
		// sync path never waits for readiness — the turn returns immediately
		assert.equal(readyCalled, false);
		// task book deposited as a downlink addressed to the tab session id;
		// env carries only the mailbox location (no nonce — addressing is by id)
		const env = JSON.parse(envJson?.[DOWNLINK_ENV_VAR] ?? "{}");
		assert.equal(env.mailbox, dir, "downlink env present");
		const record = registry.load()[0];
		assert.ok(record.sessionFile, "registered session file");
		const target = sessionIdFromSessionFile(record.sessionFile!);
		const found = listDownlinksFor(dir, target);
		assert.equal(found.length, 1, `downlink queued for ${target}`);
		const first = found[0];
		assert.equal(first.task, true, "task book flagged");
		assert.match(first.text, new RegExp(`Repo state at handoff: HEAD ${HEAD}`));
		assert.match(first.text, /do it/);
		assert.equal(takeDownlink(dir, first.id)?.id, first.id);
		assert.equal(takeDownlink(dir, first.id), null); // exactly once
		// watcher handed to the caller; registry has no baseline ledger
		assert.equal(watched?.nonce, first.id);
		assert.equal(watched?.windowId, "@5");
		assert.equal("baseline" in (registry.load()[0] as unknown as Record<string, unknown>), false);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("buildDispatchMessage: repo state line prefixes the body when provided", () => {
	const msg = buildDispatchMessage(
		plan({ targetCwd: "/proj/b", briefing: "fix it" }),
		"origin",
		{ head: "a1b2c3d4e5f6", dirty: [] },
	);
	assert.match(msg, /^---- Repo state at handoff: HEAD a1b2c3d4e5f6, clean tree\./);
	assert.match(msg, /fix it/);
	// no state (non-git) → unchanged shape
	const plain = buildDispatchMessage(plan({ targetCwd: "/proj/b", briefing: "fix it" }), "origin", null);
	assert.match(plain, /^fix it/);
});

/* tab 模型选择 --------------------------------------------------------- */

test("dispatchToTab: plan.model 传入 pi --model 参数，未指定则不带", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-model-");
	try {
		const seen: { piArgs?: string[] }[] = [];
		const tmux = {
			spawnTab: async (opts: { piArgs?: string[] }) => {
				seen.push(opts);
				return { ok: true, windowId: "@7", paneId: "%7", message: "" };
			},
		};
		const registry = openRegistry(`${dir}/tabs.json`);
		const deps = {
			tmux: tmux as never,
			registry,
			tabs: [] as never,
			origin: { cwd: "/a", sessionId: "s" },
			maxTabs: 5,
			git: noGit,
			mailboxDir: dir,
		};
		const withModel = await dispatchToTab(deps, plan({ model: "sonnet:high" }));
		assert.equal(withModel.ok, true);
		assert.deepEqual(seen[0]?.piArgs?.slice(-2), ["--model", "sonnet:high"]);
		assert.match(withModel.message, /model pinned: sonnet:high/);
		const without = await dispatchToTab({ ...deps, registry: openRegistry(`${dir}/t2.json`) }, plan());
		assert.equal(without.ok, true);
		assert.equal(seen[1]?.piArgs?.includes("--model"), false);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

/* 护栏 20：同仓并发防护 ------------------------------------------------ */

test("guards.projectHolder: 路径归一后机械判定（零 LLM）", async () => {
	const { projectHolder } = await import("../core/guards.ts");
	const tabs = [
		{ windowId: "@1", label: "a-1", project: "/proj/a/" },
		{ windowId: "@2", label: "b-2", project: "/proj/b" },
	];
	assert.equal(projectHolder(tabs, "/proj/a")?.label, "a-1"); // trailing-slash normalization
	assert.equal(projectHolder(tabs, "/proj/b/")?.label, "b-2");
	assert.equal(projectHolder(tabs, "/proj/c"), undefined);
	assert.equal(projectHolder([], "/proj/a"), undefined);
});

function dispDeps(dir: string, tabs: unknown[], manual?: boolean, registry?: import("../domain/registry.ts").TabRegistry) {
	return {
		tmux: {
			spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }),
			sendText: async () => true,
		} as never,
		registry: registry ?? openRegistry(`${dir}/tabs.json`),
		tabs: tabs as never,
		origin: { cwd: "/a", sessionId: "origin-s1" },
		maxTabs: 5,
		git: noGit,
		mailboxDir: dir,
		...(manual ? { manual: true } : {}),
	};
}

test("dispatchToTab: 同仓已被存活 tab 持有 → 拒绝并提示分支声明", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-guard20-");
	try {
		const { dispatchToTab } = await import("../dispatch/dispatch.ts");
		const { openRegistry } = await import("../domain/registry.ts");
		const registry = openRegistry(`${dir}/holder.json`);
		registry.upsert({ windowId: "@3", label: "a-holder", project: "/proj/b", createdAt: "t" });
		const deps = dispDeps(dir, registry.load());
		const outcome = await dispatchToTab(deps as never, plan({ targetCwd: "/proj/b" }));
		assert.equal(outcome.ok, false);
		assert.match(outcome.message, /a-holder/);
		assert.match(outcome.message, /branch/);
		// 未派出去：无新窗口、registry 未增条目
		assert.equal(registry.load().length, 1);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("dispatchToTab: 带 branch 声明 → 放行且声明记入 registry", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-guard20b-");
	try {
		const { dispatchToTab } = await import("../dispatch/dispatch.ts");
		const { openRegistry } = await import("../domain/registry.ts");
		const registry = openRegistry(`${dir}/holder.json`);
		registry.upsert({ windowId: "@3", label: "a-holder", project: "/proj/b", createdAt: "t" });
		const deps = dispDeps(dir, registry.load(), false, registry);
		const outcome = await dispatchToTab(
			deps as never,
			plan({ targetCwd: "/proj/b", branch: "worktree /tmp/wt-b" }),
		);
		assert.equal(outcome.ok, true);
		assert.match(outcome.message, /worktree \/tmp\/wt-b/);
		const rec = registry.load().find((t) => t.windowId === "@9");
		assert.equal(rec?.branch, "worktree /tmp/wt-b");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("dispatchToTab: 不同仓/手动开窗不受护栏 20 影响", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-guard20c-");
	try {
		const { dispatchToTab } = await import("../dispatch/dispatch.ts");
		const { openRegistry } = await import("../domain/registry.ts");
		const registry = openRegistry(`${dir}/holder.json`);
		registry.upsert({ windowId: "@3", label: "a-holder", project: "/proj/b", createdAt: "t" });
		// 不同仓：正常
		let outcome = await dispatchToTab(dispDeps(dir, registry.load()) as never, plan({ targetCwd: "/proj/c" }));
		assert.equal(outcome.ok, true);
		// 手动开窗同仓：用户本人在场，不拦
		const registry2 = openRegistry(`${dir}/holder2.json`);
		registry2.upsert({ windowId: "@3", label: "a-holder", project: "/proj/b", createdAt: "t" });
		outcome = await dispatchToTab(
			dispDeps(dir, registry2.load(), true, registry2) as never,
			plan({ targetCwd: "/proj/b", briefing: undefined }),
		);
		assert.equal(outcome.ok, true);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("dispatchToTab: expectedSilenceMin → tab 进程 env PI_PPS_EXPECTED_SILENCE_MIN（第 3 单）", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-disp-sil-");
	try {
		let envJson: Record<string, string> | undefined;
		const tmux = {
			spawnTab: async (opts: { envJson?: Record<string, string> }) => {
				envJson = opts.envJson;
				return { ok: true, windowId: "@6", paneId: "%10", message: "" };
			},
			waitForPiReady: async () => ({ ok: true, reason: "ready" }),
			sendText: async () => true,
		};
		const registry = openRegistry(`${dir}/tabs.json`);
		const outcome = await dispatchToTab(
			{
				tmux: tmux as never,
				registry,
				tabs: [],
				origin: { cwd: "/a", sessionId: "origin-s1", file: "/a/f.jsonl" },
				maxTabs: 5,
				git: noGit,
				mailboxDir: dir,
			},
			plan({ targetCwd: "/proj/sil", expectedSilenceMin: 40 }),
		);
		assert.equal(outcome.ok, true);
		assert.equal(envJson?.PI_PPS_EXPECTED_SILENCE_MIN, "40");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ */
/* creator fact on the registry row (reopen-creator-rights 2026-12-10) */
/* ------------------------------------------------------------------ */

test("dispatchToTab: spawn row carries createdBy origin with the dispatching session id", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-creator-a-");
	try {
		const { dispatchToTab } = await import("../dispatch/dispatch.ts");
		const registry = openRegistry(`${dir}/tabs.json`);
		const outcome = await dispatchToTab(
			{
				tmux: { spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }), sendText: async () => true } as never,
				registry,
				tabs: [] as never,
				origin: { cwd: "/a", sessionId: "origin-s1" },
				maxTabs: 5,
				git: noGit,
				mailboxDir: dir,
			} as never,
			plan({ targetCwd: "/proj/creator" }),
		);
		assert.equal(outcome.ok, true);
		const rec = registry.load().find((t) => t.windowId === "@9");
		assert.deepEqual(rec?.createdBy, { kind: "origin", sessionId: "origin-s1" });
		// report contract unchanged: dispatched + reportTarget, not createdBy
		assert.equal(rec?.dispatched, true);
		assert.equal(rec?.reportTarget, "origin-s1");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("dispatchToTab: manual command row carries createdBy user", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-creator-b-");
	try {
		const { dispatchToTab } = await import("../dispatch/dispatch.ts");
		const registry = openRegistry(`${dir}/tabs.json`);
		const outcome = await dispatchToTab(
			{
				tmux: { spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }), sendText: async () => true } as never,
				registry,
				tabs: [] as never,
				origin: { cwd: "/a", sessionId: "user-s1" },
				maxTabs: 5,
				git: noGit,
				mailboxDir: dir,
				manual: true,
			} as never,
			plan({ targetCwd: "/proj/creator2" }),
		);
		assert.equal(outcome.ok, true);
		const rec = registry.load().find((t) => t.windowId === "@9");
		assert.deepEqual(rec?.createdBy, { kind: "user", sessionId: "user-s1" });
		assert.equal(rec?.manual, true);
		assert.equal(rec?.dispatched, undefined);
		assert.equal(rec?.reportTarget, undefined);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
