/**
 * tmux orchestration layer (DESIGN-v2.md §4.1/§6).
 *
 * Command builders are pure functions returning tmux CLI arg arrays so they
 * can be unit-tested without a tmux server. The executor is a thin
 * child_process wrapper; tmux window ids are the internal addressing scheme —
 * labels are display-only and may be renamed by the user.
 */

import { execFile } from "node:child_process";
import { sanitizeLabel } from "../core/ui-util.ts";
export { type WindowInfo } from "../core/tab-env.ts";
import { type WindowInfo } from "../core/tab-env.ts";

export function insideTmux(env: Record<string, string | undefined> = process.env): boolean {
	return Boolean(env.TMUX);
}

/* ------------------------------------------------------------------ */
/* Executor                                                            */
/* ------------------------------------------------------------------ */

export interface TmuxRunner {
	(args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** Default runner: run tmux CLI. Errors are returned, not thrown (code != 0). */
export const execTmux: TmuxRunner = (args) =>
	new Promise((resolve) => {
		execFile(
			"tmux",
			args,
			{ timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (err && typeof err.code !== "number") {
					// Spawn failure (ENOENT etc.): report as code 127-style failure.
					resolve({ code: 127, stdout: String(stdout ?? ""), stderr: String(err.message) });
					return;
				}
				resolve({
					code: err ? Number(err.code ?? 1) : 0,
					stdout: String(stdout ?? ""),
					stderr: String(stderr ?? ""),
				});
			},
		);
	});

/** 测试密封护栏（T7930 merge-hang 排查）：NODE_ENV=test 下拦 tmux **改动面**——
 *  session_start 收编链会 rename-window/set-option 到真实活窗（实测两次改掉本会话
 *  窗名），spawn/kill/swap/send-keys 同为真实副作用。只读查询（display-message /
 *  list-windows）放行：认领/身份链的 windowId 现查语义保真，且无副作用。
 *  PI_PPS_TEST_TMUX=1 显式解除密封（写面单测需真窗时）。 */
const TMUX_MUTATION_SUBCOMMANDS = new Set(["rename-window", "set-option", "new-window", "kill-window", "swap-window", "select-window", "send-keys", "kill-pane", "split-window", "detach", "kill-session"]);
function sealedRun(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	if (process.env["NODE_ENV"] === "test" && process.env["PI_PPS_TEST_TMUX"] !== "1"
		&& args.length > 0 && TMUX_MUTATION_SUBCOMMANDS.has(args[0])) {
		return Promise.resolve({ code: 127, stdout: "", stderr: `tmux mutation sealed in tests (NODE_ENV=test; set PI_PPS_TEST_TMUX=1 to override): ${args[0]}` });
	}
	return execTmux(args);
}

export function makeTmux(runner: TmuxRunner = sealedRun) {
	async function run(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
		const r = await runner(args);
		return { ok: r.code === 0, stdout: r.stdout, stderr: r.stderr };
	}

	return {
		listWindows(): Promise<WindowInfo[]> {
			return listWindows(run);
		},
		currentWindowId(): Promise<string | undefined> {
			return currentWindowId(run);
		},
		spawnTab(opts: SpawnOptions): Promise<SpawnResult> {
			return spawnTab(run, opts);
		},
		focusTab(windowId: string): Promise<boolean> {
			return run(["select-window", "-t", windowId]).then((r) => r.ok);
		},
		swapTabs(current: string, target: string): Promise<boolean> {
			return run(["swap-window", "-s", current, "-t", target]).then((r) => r.ok);
		},
		killTab(windowId: string): Promise<boolean> {
			return run(["kill-window", "-t", windowId]).then((r) => r.ok);
		},
		/** 存量窗口名收编（拍板单④）：按 registry label 机械改名。 */
		renameWindow(windowId: string, name: string): Promise<{ ok: boolean; stderr: string }> {
			return run(["rename-window", "-t", windowId, name]).then((r) => ({ ok: r.ok, stderr: r.stderr }));
		},
		/** 窗口选项写（2026-11-24 拍板 7：rename 后关 automatic-rename 防tmux 覆盖窗名）。 */
		setWindowOption(windowId: string, option: string, value: string): Promise<boolean> {
			return run(["set-option", "-w", "-t", windowId, option, value]).then((r) => r.ok);
		},
		/** 单键（如 Escape：清空 composer / 中断排队输入）。 */
		sendKeys(windowId: string, key: string): Promise<boolean> {
			return run(["send-keys", "-t", windowId, key]).then((r) => r.ok);
		},
		readPane(windowId: string): Promise<string> {
			return run(["capture-pane", "-p", "-t", windowId]).then((r) => r.stdout);
		},
		/** Paste multiline text (bracketed paste keeps newlines literal in the
		 *  TUI composer) and then submit with Enter. */
		async sendText(windowId: string, text: string, submit = true): Promise<boolean> {
			// set-buffer takes the text as an argv entry (no shell), so newlines
			// and quotes are safe. paste-buffer feeds the pane as a bracketed
			// paste: the TUI keeps newlines literal instead of submitting.
			const set = await run(["set-buffer", "--", text]);
			if (!set.ok) return false;
			const paste = await run(["paste-buffer", "-t", windowId]);
			if (!paste.ok) return false;
			if (!submit) return true;
			const enter = await run(["send-keys", "-t", windowId, "Enter"]);
			return enter.ok;
		},
		waitForPiReady(windowId: string, timeoutMs = 60_000): Promise<ReadyOutcome> {
			return waitForPiReady(run, windowId, timeoutMs);
		},
		windowAlive(windowId: string): Promise<boolean> {
			return windowAlive(run, windowId);
		},
		/** Single-shot screen classification for kickoff fallback decisions. */
		probeScreenState(windowId: string): Promise<ScreenState> {
			return probeScreenState(run, windowId);
		},
	};
}

export type ScreenState = "ready" | "blocked" | "unknown" | "gone";

/** One-shot window check: does the tmux window still exist and live? */
export async function windowAlive(
	run: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>,
	windowId: string,
): Promise<boolean> {
	const r = await run(["list-windows", "-a", "-F", LIST_FORMAT]);
	if (!r.ok) return false;
	const win = parseListWindows(r.stdout).find((w) => w.windowId === windowId);
	return !!win && !win.dead;
}

/**
 * Single-shot screen classification (no polling) for kickoff fallback
 * decisions (B1): ready = pi foreground and no modal dialog; blocked =
 * a dialog that would swallow injected text; unknown = shell/blank/error.
 */
export async function probeScreenState(
	run: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>,
	windowId: string,
): Promise<ScreenState> {
	const r = await run(["list-windows", "-a", "-F", LIST_FORMAT]);
	if (!r.ok) return "unknown";
	const win = parseListWindows(r.stdout).find((w) => w.windowId === windowId);
	if (!win || win.dead) return "gone";
	if (SHELL_COMMANDS.has(win.currentCommand)) return "unknown";
	const cap = await run(["capture-pane", "-p", "-t", windowId]);
	const text = cap.ok ? cap.stdout : "";
	return BLOCKER_MARKERS.some((m) => text.includes(m)) ? "blocked" : "ready";
}

export type Tmux = ReturnType<typeof makeTmux>;

/* ------------------------------------------------------------------ */
/* list-windows                                                        */
/* ------------------------------------------------------------------ */

export const LIST_FORMAT = "#{window_id}\t#{pane_id}\t#{window_index}\t#{window_name}\t#{pane_dead}\t#{window_active}\t#{pane_current_command}\t#{pane_current_path}";

export function parseListWindows(output: string): WindowInfo[] {
	const out: WindowInfo[] = [];
	for (const line of output.split("\n")) {
		const cols = line.split("\t");
		if (cols.length < 8) continue;
		out.push({
			windowId: cols[0],
			paneId: cols[1],
			index: Number(cols[2]),
			name: cols[3],
			dead: cols[4] === "1",
			active: cols[5] === "1",
			currentCommand: cols[6],
			currentPath: cols[7],
		});
	}
	return out;
}

async function listWindows(
	run: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>,
): Promise<WindowInfo[]> {
	const r = await run(["list-windows", "-a", "-F", LIST_FORMAT]);
	return r.ok ? parseListWindows(r.stdout) : [];
}

/* ------------------------------------------------------------------ */
/* unmanaged pi windows                                                */
/* ------------------------------------------------------------------ */

/** The pi windows that the dispatcher knows nothing about (started by hand, no
 * registry record). They are listed read-only in /tabs: focusing is safe for
 * any window, but swap/close need the ownership a registry record proves.
 * The active window (the caller itself) is excluded — it is never a target.
 *
 * `excluded`（补录四十七默认全纳管）：用户显式排除的窗口（/detach 落的排除清单
 * ∪ `PI_PPS_UNMANAGED_WINDOWS`）——它们不进看板、不可管理，但仍是「用户可见的
 * 未纳管窗」，如实列在 /tabs 的 unmanaged 区。/attach 的候选集因此天然只剩这些窗。 */
export function unmanagedPiWindows(
	alive: WindowInfo[],
	managedWindowIds: Iterable<string>,
	excludeWindowId?: string,
	excludedWindows: Iterable<string> = [],
): WindowInfo[] {
	const managed = new Set(managedWindowIds);
	const excluded = new Set(excludedWindows);
	// pi may appear as "pi" or "node" depending on how it was launched
	// (script wrapper vs installed binary); both count as a pi window.
	return alive.filter(
		(w) =>
			!w.dead &&
			(w.currentCommand === "pi" || w.currentCommand === "node") &&
			!managed.has(w.windowId) &&
			!excluded.has(w.windowId) &&
			w.windowId !== excludeWindowId,
	);
}

/** Resolve the window that THIS process lives in, via the pane id tmux exports
 *  into every pane child ($TMUX_PANE). Deterministic — no process-name guessing,
 *  immune to nested-tmux / wrapper-launch layouts. */
export async function currentWindowId(
	run: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>,
	env: Record<string, string | undefined> = process.env,
): Promise<string | undefined> {
	const pane = env.TMUX_PANE;
	const args =
		pane && pane.startsWith("%")
			? ["display-message", "-p", "-t", pane, "#{window_id}"]
			: ["display-message", "-p", "#{window_id}"];
	const r = await run(args);
	const id = r.ok ? r.stdout.trim() : "";
	return id.startsWith("@") ? id : undefined;
}

/* ------------------------------------------------------------------ */
/* spawn                                                               */
/* ------------------------------------------------------------------ */

export interface SpawnOptions {
	/** Working directory of the new tab (the target project). */
	cwd: string;
	/** Window label (display only; sanitized to [A-Za-z0-9._-]). */
	label: string;
	/** pi arguments, e.g. ["--session", file]. Paths must be single-quote-free. */
	piArgs: string[];
	/** Optional extra env as shell "KEY='json'" assignments (single-quote-free). */
	envJson?: Record<string, string>;
}

export interface SpawnResult {
	ok: boolean;
	windowId?: string;
	paneId?: string;
	message: string;
}

/** Shell-quotes a value with single quotes; rejects values containing quotes. */
export function shQuote(value: string): string {
	if (value.includes("'")) throw new Error(`refusing to shell-quote a value containing ': ${value}`);
	return `'${value}'`;
}

/** Safe display label: sanitizeLabel 上收 core/ui-util（依赖图审计）；此处转发保持既有导入面。 */
export { sanitizeLabel };

/** Build the shell command tmux will run in the new window. Pure. */
export function buildWindowCommand(opts: SpawnOptions): string {
	const envAssignments = Object.entries(opts.envJson ?? {}).map(
		([k, v]) => `${k}=${shQuote(v)}`,
	);
	const piCmd = ["pi", ...opts.piArgs.map(shQuote)].join(" ");
	return [...envAssignments, `exec ${piCmd}`].join(" ");
}

/** Build tmux new-window args: flags first, shell command last (tmux treats
 *  everything after the first non-flag token as the window command).
 *  -d keeps the new window detached: dispatch must not steal the user's
 *  foreground (DESIGN-final.md §3.3.1 step ⑧, "派遣方零打扰"). -P -F still
 *  prints window_id/pane_id for spawnTab to parse. */
export function buildNewWindowArgs(opts: SpawnOptions): string[] {
	return [
		"new-window",
		"-d",
		"-c",
		opts.cwd,
		"-n",
		sanitizeLabel(opts.label),
		"-P",
		"-F",
		"#{window_id}\t#{pane_id}",
		buildWindowCommand(opts),
	];
}

async function spawnTab(
	run: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>,
	opts: SpawnOptions,
): Promise<SpawnResult> {
	const r = await run(buildNewWindowArgs(opts));
	if (!r.ok) {
		return { ok: false, message: `tmux new-window failed: ${r.stderr.trim() || r.stdout.trim()}` };
	}
	const [windowId, paneId] = r.stdout.trim().split("\t");
	if (!windowId) {
		return { ok: false, message: "tmux new-window returned no window id" };
	}
	return { ok: true, windowId, paneId, message: `spawned ${windowId}` };
}

/* ------------------------------------------------------------------ */
/* spawn 侧版本指纹：把新窗的 ctl socket 与作证进程对上                 */
/* ------------------------------------------------------------------ */

/** 一条 ctl/ 候选与它自报的事实（只保留与认窗相关的两个字段）。 */
export interface CtlCandidate {
	sessionId: string;
	live: boolean;
	/** getState 自报的 tmux windowId / paneId（旧版扩展无这两个字段）。 */
	windowId?: string;
	paneId?: string;
	/** 自报的代码版本（旧版扩展无此字段 → undefined）。 */
	version?: string;
}

export type PaneMatch =
	/** 初始探测就命中了归属（同一轮 `discover` 顺手完成） */
	| { kind: "probe"; candidate: CtlCandidate }
	| { kind: "no-candidates" }
	/** 有候选但没有一个自报 paneId → 「测不出」，不是「不一致」。 */
	| { kind: "undecidable"; tried: number }
	| { kind: "not-yours"; foreign: CtlCandidate[] };

/**
 * 从 ctl 候选集里找出**住在 pane 里的作证进程**（纯函数）。
 *
 * 为什么要过 pane 这一道：`ctlSocketPath(sessionId)` 是按 prepare 阶段派生的 id 命名的，
 * 而 tab 侧 socket 实际按该进程真实 sessionId 命名（`--session` 指向既有文件时两者不同）。
 * 直接拨派生路径 = 常常拨空，比不校验还坏。paneId 由 tmux 分配且**在窗口生命周期内唯一**，
 * 目标窗里唯一能有 socket 的 pi 进程就是新起的那个——只有自报 paneId == 新窗 paneId 的
 * 候选才有资格代表它。旧版扩展不自报 paneId → 一律 `undecidable`（保守跳过，不误报）。
 *
 * 只按 paneId 归属判定的另一半好处：多个候选同时自报（如 origin 自己、别的 tab）时，
 * 归属是机械确定的，不需要「猜最近的那个」。
 *
 * `probes` = 本轮实际拨过的候选（默认 = candidates）：旧版扩展的 socket 会「能连但不答
 * getState」，那类候选只出现在 candidates 里，不算探过。`probes` 为空（一个都没答）时
 * 结论是 `undecidable`——「没人应答」不是「别的进程住在这里」。
 */
export function resolveCtlByPane(
	candidates: CtlCandidate[],
	paneId: string | undefined,
	probes: CtlCandidate[] = candidates,
): PaneMatch {
	const mine = paneId ? probes.find((c) => c.live && c.paneId === paneId) : undefined;
	if (candidates.length === 0) return { kind: "no-candidates" };
	if (mine) return { kind: "probe", candidate: mine };
	const foreign = probes.filter((c) => c.live);
	if (foreign.length === 0) return { kind: "undecidable", tried: candidates.length };
	return { kind: "not-yours", foreign };
}

/* ------------------------------------------------------------------ */
/* readiness detection before injecting text                           */
/* ------------------------------------------------------------------ */

export interface ReadyOutcome {
	ok: boolean;
	reason: string;
}

/** Shell stages the window goes through before pi takes the foreground. */
const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh"]);

/**
 * Modal screens that would swallow (or worse, act on) injected text.
 * Trust: "Project trust" (trust-selector.ts title). Keep in sync if pi
 * renames them.
 */
export const BLOCKER_MARKERS = ["Project trust"];

/**
 * Wait until the pane is running pi (not the shell, not dead) and no modal
 * trust dialog is visible, then settle briefly for the TUI to finish
 * drawing. Must be resolved BEFORE any paste-buffer/send-keys: text pasted
 * into a selector modal could confirm a dialog.
 */
export async function waitForPiReady(
	run: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>,
	windowId: string,
	timeoutMs: number,
	settleMs = 1200,
): Promise<ReadyOutcome> {
	const deadline = Date.now() + timeoutMs;
	let sawPi = false;
	let sawPiAt = 0;

	while (Date.now() < deadline) {
		const r = await run(["list-windows", "-a", "-F", LIST_FORMAT]);
		if (!r.ok) return { ok: false, reason: `tmux list-windows failed: ${r.stderr.trim()}` };
		const win = parseListWindows(r.stdout).find((w) => w.windowId === windowId);
		if (!win) return { ok: false, reason: `window ${windowId} disappeared` };
		if (win.dead) return { ok: false, reason: "pane died before becoming ready" };

		if (!sawPi && !SHELL_COMMANDS.has(win.currentCommand)) {
			sawPi = true;
			sawPiAt = Date.now();
		}

		if (sawPi) {
			const cap = await run(["capture-pane", "-p", "-t", windowId]);
			const text = cap.ok ? cap.stdout : "";
			const blocked = BLOCKER_MARKERS.find((m) => text.includes(m));
			if (blocked) {
				sawPi = false; // a dialog replaced the composer; wait for it to clear
			} else if (Date.now() - sawPiAt >= settleMs) {
				return { ok: true, reason: "ready" };
			}
		}
		await sleep(250);
	}
	return {
		ok: false,
		reason: sawPi
			? "timed out waiting for the pi UI to settle"
			: `timed out waiting for pi to start (still showing a dialog or shell); open the tab with /tabs and check it`,
	};
}

export function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}
