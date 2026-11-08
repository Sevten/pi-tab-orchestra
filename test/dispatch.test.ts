import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildContract,
	buildDispatchMessage,
	parseTabMarker,
	projectName,
	resolveMode,
	returnFromTab,
	writeTabEnterBreadcrumb,
	dispatchToTab,
	type DispatchPlan,
} from "../dispatch.ts";
import { findLastEnter, type EntryLike } from "../breadcrumbs.ts";
import { openRegistry } from "../ownership.ts";
import type { GitRunner } from "../evidence.ts";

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
	assert.match(msg, /return_project/);
	assert.doesNotMatch(msg, /stay in this session/i);
});

test("buildDispatchMessage: empty body → no message (manual)", () => {
	assert.equal(buildDispatchMessage(plan({ briefing: undefined }), "o"), "");
});

test("buildContract always returns the return contract (B3 统一)", () => {
	assert.match(buildContract(plan(), "o"), /return_project/);
	assert.match(buildContract(plan({ mode: "adopt", briefing: undefined, kickoff: "go" }), "o"), /return_project/);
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

/* tab marker --------------------------------------------------------- */

test("parseTabMarker: valid json accepted, malformed rejected", () => {
	const good = parseTabMarker(
		JSON.stringify({ v: 1, origin: { cwd: "/a", sessionId: "s1", file: "/f" }, label: "l", mailbox: "/m" }),
	);
	assert.equal(good?.origin.sessionId, "s1");
	assert.equal(parseTabMarker(undefined), null);
	assert.equal(parseTabMarker("not json"), null);
	assert.equal(
		parseTabMarker(JSON.stringify({ v: 1, origin: { cwd: "/a" }, label: "l", mailbox: "/m" })),
		null, // missing sessionId
	);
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

test("returnFromTab: no breadcrumb and no marker → error", async () => {
	const outcome = await returnFromTab(
		{ appendEntry: () => {}, tabCwd: "/b", tabMeta: null },
		() => [],
		"report",
	);
	assert.equal(outcome.ok, false);
	assert.match(outcome.message, /no dispatch breadcrumb/);
});

test("returnFromTab: mails the origin with sender identity", async () => {
	const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/pps-ret-"));
	try {
		const entries: EntryLike[] = [
			{
				type: "custom",
				customType: "project-switch-enter",
				data: { from: { cwd: "/a", sessionId: "origin-s1", file: "/a/f.jsonl" }, at: "t" },
			},
		];
		const appended: { type: string; data?: unknown }[] = [];
		const outcome = await returnFromTab(
			{
				appendEntry: (t, d) => appended.push({ type: t, data: d }),
				tabCwd: "/proj/b",
				tabMeta: null,
				mailboxDir: dir,
				git: noGit,
			},
			() => entries,
			"[RETURN REPORT | complete]\nOutcome: done",
		);
		assert.equal(outcome.ok, true);
		assert.equal(appended[0].type, "project-switch-leave");
		const { listMailFor } = await import("../mailbox.ts");
		const mail = listMailFor(dir, "origin-s1");
		assert.equal(mail.length, 1);
		assert.equal(mail[0].from.project, "b");
		assert.match(mail[0].report, /complete/);
	} finally {
		await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
	}
});

test("returnFromTab: env marker used when no breadcrumb present", async () => {
	const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/pps-ret2-"));
	try {
		const outcome = await returnFromTab(
			{
				appendEntry: () => {},
				tabCwd: "/b",
				mailboxDir: dir,
				tabMeta: {
					v: 1,
					origin: { cwd: "/a", sessionId: "origin-s2" },
					label: "b-1234",
					mailbox: dir,
				},
				git: noGit,
			},
			() => [],
			"report",
		);
		assert.equal(outcome.ok, true);
		const { listMailFor } = await import("../mailbox.ts");
		assert.equal(listMailFor(dir, "origin-s2").length, 1);
	} finally {
		await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
	}
});

/* P1 evidence --------------------------------------------------------- */

const B = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const NOW = "f6e5d4c3b2a1908f7e6d5c4b3a29180f7e6d5c4b";

test("returnFromTab: attaches mechanical evidence to the mail", async () => {
	const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/pps-ev1-"));
	try {
		const NOW = "f6e5d4c3b2a1908f7e6d5c4b3a29180f7e6d5c4b";
		const git: GitRunner = async (args) => {
			const out: Record<string, string> = {
				"rev-parse HEAD": `${NOW}\n`,
				"status --porcelain": " M a.ts\n",
			};
			return { code: 0, stdout: out[args.join(" ")] ?? "" };
		};
		const entries: EntryLike[] = [
			{
				type: "custom",
				customType: "project-switch-enter",
				data: { from: { cwd: "/a", sessionId: "origin-s1", file: "/a/f.jsonl" }, at: "t" },
			},
		];
		const outcome = await returnFromTab(
			{
				appendEntry: () => {},
				tabCwd: "/proj/b",
				tabMeta: null,
				mailboxDir: dir,
				git,
			},
			() => entries,
			"report",
		);
		assert.equal(outcome.ok, true);
		const { listMailFor } = await import("../mailbox.ts");
		const mail = listMailFor(dir, "origin-s1")[0];
		assert.equal(mail.evidence?.head, NOW);
		assert.deepEqual(mail.evidence?.dirty, ["M a.ts"]);
		// no hidden ledger fields on the mail
		assert.equal("baseline" in (mail.evidence ?? {}), false);
	} finally {
		await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
	}
});

test("returnFromTab: non-git project → evidence null, explicitly written", async () => {
	const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/pps-ev2-"));
	try {
		const entries: EntryLike[] = [
			{
				type: "custom",
				customType: "project-switch-enter",
				data: { from: { cwd: "/a", sessionId: "origin-s1", file: "/a/f.jsonl" }, at: "t" },
			},
		];
		const outcome = await returnFromTab(
			{ appendEntry: () => {}, tabCwd: "/b", tabMeta: null, mailboxDir: dir, git: noGit },
			() => entries,
			"report",
		);
		assert.equal(outcome.ok, true);
		const { listMailFor } = await import("../mailbox.ts");
		const mail = listMailFor(dir, "origin-s1")[0];
		assert.equal("evidence" in mail, true);
		assert.equal(mail.evidence, null);
	} finally {
		await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
	}
});

test("dispatchToTab: kickoff mailed, no blocking injection, no hidden ledger", async () => {
	const fs = await import("node:fs/promises");
	const { openRegistry } = await import("../ownership.ts");
	const { kickoffMailPending, claimKickoffMail, KICKOFF_ENV_VAR } = await import("../kickoff.ts");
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
		// kickoff mail deposited; env carries the pickup key for the tab
		const env = JSON.parse(envJson?.[KICKOFF_ENV_VAR] ?? "{}");
		assert.ok(env.nonce, "kickoff env present");
		assert.equal(kickoffMailPending(dir, env.nonce), true);
		const claimed = claimKickoffMail(dir, env.nonce);
		assert.match(claimed ?? "", new RegExp(`Repo state at handoff: HEAD ${HEAD}`));
		assert.match(claimed ?? "", /do it/);
		assert.equal(claimKickoffMail(dir, env.nonce), null); // exactly once
		// watcher handed to the caller; registry has no baseline ledger
		assert.equal(watched?.nonce, env.nonce);
		assert.equal(watched?.windowId, "@5");
		assert.equal("baseline" in (registry.load()[0] as Record<string, unknown>), false);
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
	const { projectHolder } = await import("../guards.ts");
	const tabs = [
		{ windowId: "@1", label: "a-1", project: "/proj/a/" },
		{ windowId: "@2", label: "b-2", project: "/proj/b" },
	];
	assert.equal(projectHolder(tabs, "/proj/a")?.windowId, "@1"); // 尾斜杠归一
	assert.equal(projectHolder(tabs, "/proj/b/")?.label, "b-2");
	assert.equal(projectHolder(tabs, "/proj/c"), undefined);
	assert.equal(projectHolder([], "/proj/a"), undefined);
});

function dispDeps(dir: string, tabs: unknown[], manual?: boolean, registry?: import("../ownership.ts").TabRegistry) {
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
		const { dispatchToTab } = await import("../dispatch.ts");
		const { openRegistry } = await import("../ownership.ts");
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
		const { dispatchToTab } = await import("../dispatch.ts");
		const { openRegistry } = await import("../ownership.ts");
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
		const { dispatchToTab } = await import("../dispatch.ts");
		const { openRegistry } = await import("../ownership.ts");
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
