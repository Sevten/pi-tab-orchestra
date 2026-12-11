/**
 * tmux-adapter — the single module that knows tmux window ids (DESIGN-TMUX-ADAPTER.md
 * §3.1, leg 1). Every other module speaks tabId / label / sessionId only; physical
 * tmux operations go through this file's TmuxAdapter interface.
 *
 * Design points:
 * - Handle is a branded, opaque type: no readable '@N' string can be extracted,
 *   so no consumer can store/print/splice a raw window id by accident.
 * - resolve() does registry lookup + liveness validation in ONE place: stale
 *   window ids (tmux server restart renumbers @N) are intercepted here and only
 *   here.
 * - Injection seam: withAdapter() substitutes the adapter for the dynamic scope
 *   (tests/diagnostics); board/reconcile wiring helpers read through adapter().
 * - Escape/paste channel: sendText/set-buffer/paste-buffer stays unified in
 *   makeTmux (infra/tabs.ts), re-exposed here — escapes already were single-source.
 *
 * Behavior-zero-change migration (leg 1): the scattered sync tmux executable
 * calls (reconcile-core pane_pid probe + list-windows, context lsof/liveProbe)
 * moved here verbatim; pure builders/parsers stay in infra/tabs.ts.
 * Leg 2 part A closure: the executor core (execTmux / sealedRun / makeTmux /
 * TmuxRunner) also lives here — this file is the ONLY non-script, non-test
 * module allowed to run the tmux/lsof executables or import the runner.
 */

import { execFileSync, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isTestEnv } from "../core/test-guard.ts";
import {
	buildNewWindowArgs,
	buildWindowCommand,
	currentWindowId as currentWindowIdOf,
	currentWindowNameOf,
	LIST_FORMAT,
	parseListWindows,
	probeScreenState as probeScreenStateOf,
	waitForPiReady as waitForPiReadyOf,
	windowAlive as windowAliveOf,
	type ReadyOutcome,
	type ScreenState,
	type SpawnOptions,
	type SpawnResult,
} from "./tabs.ts";
import type { WindowInfo } from "../core/tab-env.ts";
import { windowIndexOf, windowKeyOf, windowNameOf } from "../core/tab-env.ts";
import { openRegistry, registryPath, type TabRecord } from "../domain/registry.ts";
import { ctlDir, sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";
import { buildLivenessView } from "../domain/liveness.ts";
import type { LivenessView, LiveFact } from "../domain/liveness.ts";
import { emitEvent } from "../core/events.ts";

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

/** Test seal guard (T7930 merge-hang investigation): under NODE_ENV=test block
 *  tmux MUTATIONS — the session_start adoption chain renames real windows (it
 *  changed this session's own window name twice in practice). Read-only queries
 *  (display-message / list-windows) pass through: the adoption/identity chain's
 *  current-query semantics stay intact, side-effect free.
 *  PI_PPS_TEST_TMUX=1 lifts the seal explicitly (for real-window write tests). */
const TMUX_MUTATION_SUBCOMMANDS = new Set(["rename-window", "set-option", "new-window", "kill-window", "swap-window", "select-window", "send-keys", "kill-pane", "split-window", "detach", "kill-session"]);
/** Test seal seam: exported name-only (tabs.ts re-exports as `sealedRun` for
 *  legacy test imports); the mutation gate itself stays internal. */
export const sealedRunForTest = sealedRun;

function sealedRun(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	if (process.env["NODE_ENV"] === "test" && process.env["PI_PPS_TEST_TMUX"] !== "1"
		&& args.length > 0 && TMUX_MUTATION_SUBCOMMANDS.has(args[0])) {
		return Promise.resolve({ code: 127, stdout: "", stderr: `tmux mutation sealed in tests (NODE_ENV=test; set PI_PPS_TEST_TMUX=1 to override): ${args[0]}` });
	}
	return execTmux(args);
}

export type Tmux = ReturnType<typeof makeTmux>;

export function makeTmux(runner: TmuxRunner = sealedRun) {
	async function run(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
		const r = await runner(args);
		return { ok: r.code === 0, stdout: r.stdout, stderr: r.stderr };
	}

	return {
		listWindows(): Promise<WindowInfo[]> {
			return run(["list-windows", "-a", "-F", LIST_FORMAT]).then((r) => (r.ok ? parseListWindows(r.stdout) : []));
		},
		currentWindowId(): Promise<string | undefined> {
			return currentWindowIdOf(run);
		},
		/** U4: window-name lookup stays in the tmux protocol layer (the identity
		 *  face asks for the NAME of its own window, never a row join). */
		currentWindowName(): Promise<string | undefined> {
			return currentWindowNameOf(run);
		},
		spawnTab(opts: SpawnOptions): Promise<SpawnResult> {
			return spawnTabOf(run, opts);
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
		/** Existing-window adoption (decision 4). Read-compare-write (design §7):
		 *  when expectedCurrent is given, the current name is read first and a
		 *  mismatch refuses the write (rename race; no tmux call is made). */
		async renameWindow(windowId: string, name: string, expectedCurrent?: string): Promise<{ ok: boolean; stderr: string; rejected?: boolean; current?: string }> {
			if (expectedCurrent !== undefined) {
				const r = await run(["list-windows", "-a", "-F", LIST_FORMAT]);
				const current = r.ok
					? parseListWindows(r.stdout).map((w) => (windowKeyOf(w) === windowId ? windowNameOf(w) : undefined)).find((n) => n !== undefined)
					: undefined;
				if (current !== expectedCurrent) return { ok: false, rejected: true, current, stderr: "rename-race: window name changed concurrently" };
			}
			return run(["rename-window", "-t", windowId, name]).then((r) => ({ ok: r.ok, stderr: r.stderr }));
		},
		/** Window option write (2026-11-24 decision 7): after rename disable automatic-rename so tmux does not overwrite the window name. */
		setWindowOption(windowId: string, option: string, value: string): Promise<boolean> {
			return run(["set-option", "-w", "-t", windowId, option, value]).then((r) => r.ok);
		},
		/** Single key (e.g. Escape: clear composer / interrupt queued input). */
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
			return waitForPiReadyOf(run, windowId, timeoutMs);
		},
		windowAlive(windowId: string): Promise<boolean> {
			return windowAliveOf(run, windowId);
		},
		/** Single-shot screen classification for kickoff fallback decisions. */
		probeScreenState(windowId: string): Promise<ScreenState> {
			return probeScreenStateOf(run, windowId);
		},
	};
}


/* ------------------------------------------------------------------ */
/* Opaque Handle                                                       */
/* ------------------------------------------------------------------ */

/** Brand symbol（唯一窗 id 房间的私章）：运行时符号，模块内创建。 */
const HandleBrand = Symbol("tmux-adapter.handle");
export type Handle = { readonly [HandleBrand]: true; readonly tabId: string };

/** Result of adapter.rename() (design §7 read-compare-write): structured,
 *  never throws. `rejected: true` = a concurrent rename changed the window
 *  name between the adapter's read and the caller's declared expectation —
 *  the write is refused (the caller's target name was computed against a
 *  stale fact). A `rename-race` event is emitted with from/expected/by. */
export interface RenameOutcome {
	ok: boolean;
	rejected?: boolean;
	current?: string;
	stderr?: string;
}

/** Wrap a raw window id into a Handle. Only callable inside this module. */
function toHandle(tabId: string): Handle {
	return { [HandleBrand]: true, tabId } as Handle;
}

/** Internal escape hatch — the ONLY place raw window ids are unwrapped. */
function rawWindowId(h: Handle): string {
	return h.tabId;
}

/* ------------------------------------------------------------------ */
/* Adapter interface                                                   */
/* ------------------------------------------------------------------ */

export interface TmuxAdapter {
	/** registry lookup -> windowId -> liveness check, in one place. Returns
	 *  undefined when the row is gone/released or the window id is stale. */
	resolve(ref: { tabId: string } | { sessionId: string } | { label: string }): Handle | undefined;
	/** The only source of "currently alive windows" (cachedLivenessView data). */
	alive(): LivenessView | undefined;
	/** Current tmux window_name for a handle (displayLabelFix data source). */
	name(h: Handle): string | undefined;
	rename(h: Handle, name: string, expectedCurrent?: string): Promise<RenameOutcome>;
	/** Paste channel (bracketed paste + Enter); escapes live here, one place. */
	sendText(h: Handle, text: string, submit?: boolean): Promise<boolean>;
	/** Single key (Escape etc.). */
	sendKeys(h: Handle, key: string): Promise<boolean>;
	kill(h: Handle): Promise<boolean>;
	capture(h: Handle, lines?: number): Promise<string>;
	/** list-windows raw executor shape for board ownership refresh (same exit
	 *  code semantics as execTmux: code != 0 = unavailable). */
	listWindowsRaw(): Promise<{ code: number; stdout: string; stderr: string }>;
	/** Self-window identification join (the process's own tmux window probed
	 *  at session_start): the ONE registry join by physical key the consumption
	 *  layer may make, behind the adapter. */
	rowByWindowId(windowId: string): TabRecord | undefined;
	/* ---------- Controlled physical-key exits (gate 2 scan ③) ----------
	 * Every method below replaces a consumer-side `.windowId` join or a raw
	 * key passed to a tmux mutation. Call sites are enumerated in
	 * test/tmux-adapter-gate2.test.ts (rationale block). */
	/** Registry patch routed through a Handle (replaces patch-by-windowId). */
	patch(h: Handle, fields: Partial<TabRecord>): TabRecord | undefined;
	/** Identity keys (tabId) of the fact-alive windows (replaces
	 *  aliveWindowIds.has(r.windowId) joins). */
	aliveTabIds(): Set<string>;
	/** sessionId → alive verdict via the ownership model (alive = tmux window
	 *  for that session is present and not dead). Identity-key-closure unit:
	 *  judgment key = sessionId; label is display-only. */
	aliveBySessionId(sessionId: string): boolean;
	/** tmux window index for a handle (windowDisplayForm / reopen receipts). */
	indexOf(h: Handle): number | undefined;
	/** tmux window index by window name (translateWindowIdsInMessage). */
	indexByName(name: string): number | undefined;
	/** Focus (select-window) through a Handle. */
	focus(h: Handle): Promise<boolean>;
	/** Swap the caller's window with the target's (tab_swap path). */
	swapWithTarget(selfKey: string | undefined, h: Handle): Promise<boolean>;
	/** Single-shot screen classification through a Handle. */
	screenState(h: Handle): Promise<ScreenState>;
	/** Liveness of the window behind a Handle. */
	aliveHandle(h: Handle): Promise<boolean>;
	/** Is the window key a live (non-dead) tmux window (fact join). */
	isAliveKey(key: string | undefined): boolean;
	/** fact-alive windows filtered to pi processes not in `managedKeys` and
	 *  not in `excludedKeys`; `selfKey` never appears (unmanagedPiWindows).
	 *  Returns ONLY public fields (name/index/currentPath/command). */
	unmanagedPublic(managedKeys: Iterable<string | undefined>, selfKey: string | undefined, excludedKeys: Iterable<string>): Array<{ name: string; index: number; currentCommand: string; currentPath: string }>;
	/** Registry row of THIS process's own window (self join, behind adapter). */
	selfRow(selfKey: string | undefined): TabRecord | undefined;
	/** tmux window_name lookup by own/self key (handlers display paths). */
	nameOfKey(key: string): string | undefined;
}

/* ------------------------------------------------------------------ */
/* Liveness probing (moved verbatim from domain/reconcile-core.ts /    */
/* context.ts — the tmux executable calls that were scattered there)   */
/* ------------------------------------------------------------------ */

/** pane_pid probe: one display-message per pane (small window count). */
function panePidProbe(paneId: string): number | undefined {
	try {
		const out = execFileSync("tmux", ["display-message", "-p", "-t", paneId, "#{pane_pid}"], { encoding: "utf8" });
		const n = Number(out.trim());
		return Number.isFinite(n) && n > 0 ? n : undefined;
	} catch {
		return undefined;
	}
}

/** ctl socket presence probe (root captured by closure). */
function ctlAliveProbe(root: string) {
	return (sessionId: string | undefined, sessionFile: string | undefined): boolean => {
		const sid = sessionId ?? (sessionFile ? sessionIdFromSessionFile(sessionFile) : undefined);
		if (!sid) return false;
		return existsSync(join(ctlDir(root), String(sid) + ".sock"));
	};
}

/** registry rows read through the raw loader — the adapter is the only consumer
 *  allowed to join on windowId (design §3.2). */
function registryRowsRaw(): TabRecord[] {
	try {
		return openRegistry(registryPath()).load() as TabRecord[];
	} catch {
		return [];
	}
}

/** Build a LivenessView from list-windows raw output (moved verbatim from
 *  reconcile-core.livenessViewFromListWindowsOutput; test-injectable form). */
export function livenessViewFromListWindowsOutput(output: string, root = resolveStateRoot()): LivenessView | undefined {
	try {
		const windows: WindowInfo[] = parseListWindows(output);
		return buildLivenessView({
			windows,
			registryRows: registryRowsRaw(),
			panePidOf: panePidProbe,
			ctlSocketAlive: ctlAliveProbe(root),
		});
	} catch {
		return undefined;
	}
}

/* ------------------------------------------------------------------ */
/* Read-compare-write rename (design §7)                               */
/* ------------------------------------------------------------------ */

/** Shared read-compare-write implementation behind TmuxAdapter.rename():
 *  read the current name from the adapter's own view, refuse the write on a
	*  mismatch with the caller's declared expectation (rename race), emit a
	*  `rename-race` event for the audit trail. */
async function renameReadCompareWrite(
	self: { name(h: Handle): string | undefined; renameWrite(h: Handle, name: string): Promise<RenameOutcome> },
	h: Handle,
	name: string,
	expectedCurrent: string | undefined,
): Promise<RenameOutcome> {
	const current = self.name(h);
	if (expectedCurrent !== undefined && current !== expectedCurrent) {
		emitEvent({
			type: "system",
			subtype: "rename-race",
			tab: current ?? h.tabId,
			from: current ?? "",
			expected: expectedCurrent,
			targetName: name,
			by: "adapter.rename",
			action: "rejected",
		});
		return { ok: false, rejected: true, current, stderr: "rename-race: window name changed concurrently" };
	}
	return self.renameWrite(h, name);
}

/** tmux list-windows system probe (moved from reconcile-core.livenessViewFromSystem). */
export function livenessViewFromSystem(root = resolveStateRoot()): LivenessView | undefined {
	try {
		const r = execFileSync("tmux", ["list-windows", "-a", "-F", LIST_FORMAT], { encoding: "utf8" });
		return livenessViewFromListWindowsOutput(r, root);
	} catch {
		return undefined;
	}
}

/** Live session probe IO (pane_pid -> pi process -> ctl socket filename);
 *  moved verbatim from context.ts liveProbeIo() / liveness.ts wiring. */
function liveProbeIo() {
	return {
		panePid(windowId: string): number | undefined {
			return panePidProbe(windowId);
		},
		ctlSocketSessionOf(pid: number): string | undefined {
			try {
				const out = execFileSync("lsof", ["-w", "-p", String(pid)], { encoding: "utf8" });
				const m = out.match(/ctl\/([0-9a-f-]{10,})\.sock/);
				return m ? m[1] : undefined;
			} catch {
				return undefined;
			}
		},
	};
}

/** Live pi session id of a window (mechanical truth). */
export function liveSessionIdOfWindow(windowId: string): string | undefined {
	const io = liveProbeIo();
	const pid = io.panePid(windowId);
	if (!pid) return undefined;
	return io.ctlSocketSessionOf(pid);
}

/* ------------------------------------------------------------------ */
/* Production adapter (real tmux singleton)                            */
/* ------------------------------------------------------------------ */

class RealTmuxAdapter implements TmuxAdapter {
	private tmux = makeTmux();

	rowByWindowId(windowId: string): TabRecord | undefined {
		return registryRowsRaw().find((t) => t.windowId === windowId);
	}

	resolve(ref: { tabId: string } | { sessionId: string } | { label: string }): Handle | undefined {
		const rows = registryRowsRaw();
		let row: TabRecord | undefined;
		if ("tabId" in ref) row = rows.find((t) => t.tabId === ref.tabId);
		else if ("sessionId" in ref) {
			row = rows.find((t) => t.sessionId === ref.sessionId || (t.sessionFile?.includes(ref.sessionId) ?? false));
		} else {
			const want = ref.label.trim();
			row = rows.find((t) => t.label === want || t.label.startsWith(want) || want.startsWith(t.label));
		}
		if (!row || row.releasedAt) return undefined;
		// Stale window id intercepted HERE, the only interception point: the
		// row's window id must be in the current tmux fact set. tmux unavailable
		// (no facts) -> conservative: hand out the Handle (behavior = old callers).
		const view = this.alive();
		if (view?.available && !view.liveFacts.some((f) => f.windowId === row!.windowId)) return undefined;
		return toHandle(row.windowId);
	}

	alive(): LivenessView | undefined {
		return livenessViewFromSystem();
	}

	name(h: Handle): string | undefined {
		return this.alive()?.windowNameByWindowId.get(rawWindowId(h));
	}

	/** Read-compare-write rename (design §7): read the current window name,
	 *  compare it against the caller's declared expectation (when given), and
	 *  only write when they match. Mismatch = structured refusal (not a throw)
	 *  + `rename-race` event (from/expected/by). */
	rename(h: Handle, name: string, expectedCurrent?: string): Promise<RenameOutcome> {
		return renameReadCompareWrite(this, h, name, expectedCurrent);
	}

	/** Raw write behind the compare gate (adapter-internal; the ONLY
	 *  rename-window call in production code). */
	renameWrite(h: Handle, name: string): Promise<RenameOutcome> {
		return this.tmux.renameWindow(rawWindowId(h), name).then((r) => ({ ok: r.ok, stderr: r.stderr }));
	}

	sendText(h: Handle, text: string, submit = true) {
		return this.tmux.sendText(rawWindowId(h), text, submit);
	}

	sendKeys(h: Handle, key: string) {
		return this.tmux.sendKeys(rawWindowId(h), key);
	}

	kill(h: Handle) {
		return this.tmux.killTab(rawWindowId(h));
	}

	async capture(h: Handle, lines?: number) {
		if (lines === undefined) return this.tmux.readPane(rawWindowId(h));
		const args = ["capture-pane", "-p", "-t", rawWindowId(h)];
		if (lines > 0) args.push("-S", String(-lines));
		const out = execFileSync("tmux", args, { encoding: "utf8" });
		return out;
	}

	listWindowsRaw() {
		return execTmux(["list-windows", "-a", "-F", LIST_FORMAT]);
	}

	/* ---------- Controlled physical-key exits (gate 2 scan ③) ---------- */

	patch(h: Handle, fields: Partial<TabRecord>): TabRecord | undefined {
		return openRegistry(registryPath()).patch(rawWindowId(h), fields);
	}

	aliveTabIds(): Set<string> {
		const view = this.alive();
		if (!view?.available) return new Set();
		const out = new Set<string>();
		for (const r of registryRowsRaw()) {
			if (r.releasedAt || !r.tabId) continue;
			if (view.liveFacts.some((f) => f.windowId === r.windowId)) out.add(r.tabId);
		}
		return out;
	}

	aliveBySessionId(sessionId: string): boolean {
		const view = this.alive();
		if (!view?.available) return false;
		const key = registryRowsRaw().find((t) => t.sessionId === sessionId)?.windowId;
		return key !== undefined && view.liveFacts.some((f) => f.windowId === key);
	}

	indexOf(h: Handle): number | undefined {
		return this.indexByName(this.name(h) ?? "");
	}

	indexByName(name: string): number | undefined {
		try {
			return parseListWindows(execFileSync("tmux", ["list-windows", "-a", "-F", LIST_FORMAT], { encoding: "utf8" })).find(
				(w) => w.name === name,
			)?.index;
		} catch {
			return undefined;
		}
	}

	async focus(h: Handle): Promise<boolean> {
		return this.tmux.focusTab(rawWindowId(h));
	}

	async swapWithTarget(selfKey: string | undefined, h: Handle): Promise<boolean> {
		return this.tmux.swapTabs(selfKey ?? "", rawWindowId(h));
	}

	async screenState(h: Handle): Promise<ScreenState> {
		const run = async (args: string[]) => {
			const r = await execTmux(args);
			return { ok: r.code === 0, stdout: r.stdout, stderr: r.stderr };
		};
		return probeScreenStateOf(run, rawWindowId(h));
	}

	async aliveHandle(h: Handle): Promise<boolean> {
		const run = async (args: string[]) => {
			const r = await execTmux(args);
			return { ok: r.code === 0, stdout: r.stdout, stderr: r.stderr };
		};
		return windowAliveOf(run, rawWindowId(h));
	}

	isAliveKey(key: string | undefined): boolean {
		if (!key) return false;
		const view = this.alive();
		if (!view?.available) return false;
		return view.liveFacts.some((f) => f.windowId === key);
	}

	unmanagedPublic(
		managedKeys: Iterable<string | undefined>,
		selfKey: string | undefined,
		excludedKeys: Iterable<string>,
	): Array<{ name: string; index: number; currentCommand: string; currentPath: string }> {
		const managed = new Set(managedKeys);
		const excluded = new Set(excludedKeys);
		let wins: WindowInfo[] = [];
		try {
			wins = parseListWindows(execFileSync("tmux", ["list-windows", "-a", "-F", LIST_FORMAT], { encoding: "utf8" }));
		} catch {
			return [];
		}
		return wins
			.filter(
				(w) =>
					!w.dead &&
					(w.currentCommand === "pi" || w.currentCommand === "node") &&
					!managed.has(w.windowId) &&
					!excluded.has(w.windowId) &&
					w.windowId !== selfKey,
			)
			.map((w) => ({ name: w.name, index: w.index, currentCommand: w.currentCommand, currentPath: w.currentPath }));
	}

	selfRow(selfKey: string | undefined): TabRecord | undefined {
		return selfKey ? this.rowByWindowId(selfKey) : undefined;
	}

	nameOfKey(key: string): string | undefined {
		return this.alive()?.windowNameByWindowId.get(key);
	}
}
/* ------------------------------------------------------------------ */
/* FakeAdapter (test injection)                                        */
/* ------------------------------------------------------------------ */

export interface FakeWindow {
	/** Internal identity the fake resolves by (T-style; no raw window ids). */
	tabId: string;
	name: string;
	/** Session identity (identity-key-closure unit): aliveBySessionId key. */
	sessionId?: string;
	/** tmux window index (indexOf / indexByName exits); fake default 0. */
	index?: number;
	alive?: boolean;
}

export interface FakeCallLog {
	sendKeys: Array<{ tabId: string; key: string }>;
	kill: string[];
	rename: Array<{ tabId: string; name: string }>;
	sendText: Array<{ tabId: string; text: string; submit: boolean }>;
}

export class FakeAdapter implements TmuxAdapter {
	private windows: Map<string, FakeWindow>;
	log: FakeCallLog = { sendKeys: [], kill: [], rename: [], sendText: [] };

	rowByWindowId(windowId: string): TabRecord | undefined {
		return registryRowsRaw().find((t) => t.windowId === windowId);
	}

	constructor(windows: FakeWindow[] = []) {
		this.windows = new Map(windows.map((w) => [w.tabId, w]));
	}

	setWindows(windows: FakeWindow[]): void {
		this.windows = new Map(windows.map((w) => [w.tabId, w]));
	}

	/** Fake resolves by identity name (no raw window ids in the test space). */
	resolve(ref: { tabId: string } | { sessionId: string } | { label: string }): Handle | undefined {
		let id: string | undefined;
		if ("tabId" in ref) id = ref.tabId;
		else if ("sessionId" in ref) id = this.windows.has(ref.sessionId) ? ref.sessionId : undefined;
		else {
			const want = ref.label.trim();
			const w = [...this.windows.values()].find((w) => w.name === want || w.name.startsWith(want) || want.startsWith(w.name));
			id = w?.tabId;
		}
		if (!id) return undefined;
		const w = this.windows.get(id);
		return w?.alive === false ? undefined : toHandle(id);
	}

	alive(): LivenessView | undefined {
		const liveFacts: LiveFact[] = [];
		const windowNameByWindowId = new Map<string, string>();
		const factByWindowId = new Map<string, LiveFact>();
		for (const w of this.windows.values()) {
			if (w.alive === false) continue;
			const f: LiveFact = { windowId: w.tabId, name: w.name, paneId: "%" + w.tabId, evidence: "tmux-window" };
			liveFacts.push(f);
			windowNameByWindowId.set(w.tabId, w.name);
			factByWindowId.set(w.tabId, f);
		}
		const rows = [...this.windows.values()].map((w) => ({
			windowId: w.tabId,
			label: w.name,
			live: w.alive !== false,
		}));
		return {
			available: true,
			liveFacts,
			windowNameByWindowId,
			factByWindowId,
			rows,
			invalidatedLabels: rows.filter((r) => !r.live).map((r) => r.label),
		};
	}

	name(h: Handle): string | undefined {
		return this.windows.get(h.tabId)?.name;
	}

	rename(h: Handle, name: string, expectedCurrent?: string): Promise<RenameOutcome> {
		return renameReadCompareWrite(this, h, name, expectedCurrent);
	}

	/** Raw write behind the compare gate (FakeAdapter: mutate the map). */
	async renameWrite(h: Handle, name: string): Promise<RenameOutcome> {
		const w = this.windows.get(h.tabId);
		if (!w) return { ok: false, stderr: "no such fake window" };
		this.log.rename.push({ tabId: h.tabId, name });
		w.name = name;
		return { ok: true, stderr: "" };
	}

	async sendText(h: Handle, text: string, submit = true) {
		const w = this.windows.get(h.tabId);
		if (!w) return false;
		this.log.sendText.push({ tabId: h.tabId, text, submit });
		return true;
	}

	async sendKeys(h: Handle, key: string) {
		const w = this.windows.get(h.tabId);
		if (!w) return false;
		this.log.sendKeys.push({ tabId: h.tabId, key });
		return true;
	}

	async kill(h: Handle) {
		const w = this.windows.get(h.tabId);
		if (!w) return false;
		this.log.kill.push(h.tabId);
		this.windows.delete(h.tabId);
		return true;
	}

	async capture(h: Handle) {
		return this.windows.get(h.tabId)?.name ?? "";
	}

	async listWindowsRaw() {
		return { code: 0, stdout: "", stderr: "" };
	}

	/* ---------- Controlled physical-key exits (gate 2 scan ③) ---------- */

	patch(h: Handle, fields: Partial<TabRecord>): TabRecord | undefined {
		return openRegistry(registryPath()).patch(h.tabId, fields);
	}

	aliveTabIds(): Set<string> {
		const out = new Set<string>();
		for (const w of this.windows.values()) if (w.alive !== false) out.add(w.tabId);
		return out;
	}

	aliveBySessionId(sessionId: string): boolean {
		return [...this.windows.values()].some((w) => w.alive !== false && w.sessionId === sessionId);
	}

	indexOf(h: Handle): number | undefined {
		return this.windows.get(h.tabId)?.index;
	}

	indexByName(name: string): number | undefined {
		return [...this.windows.values()].find((w) => w.name === name)?.index;
	}

	async focus(h: Handle): Promise<boolean> {
		return this.windows.has(h.tabId);
	}

	async swapWithTarget(selfKey: string | undefined, h: Handle): Promise<boolean> {
		return Boolean(selfKey) && this.windows.has(h.tabId);
	}

	async screenState(h: Handle): Promise<ScreenState> {
		return this.windows.has(h.tabId) ? ("ready" as const) : ("gone" as const);
	}

	async aliveHandle(h: Handle): Promise<boolean> {
		return this.windows.get(h.tabId)?.alive !== false;
	}

	isAliveKey(key: string | undefined): boolean {
		return key !== undefined && this.aliveTabIds().has(key);
	}

	unmanagedPublic(): Array<{ name: string; index: number; currentCommand: string; currentPath: string }> {
		return [];
	}

	selfRow(selfKey: string | undefined): TabRecord | undefined {
		return selfKey ? this.rowByWindowId(selfKey) : undefined;
	}

	nameOfKey(key: string): string | undefined {
		return [...this.windows.values()].find((w) => w.tabId === key)?.name;
	}
}

/* ------------------------------------------------------------------ */
/* SealedAdapter (test-env default: "tmux unavailable" semantics)       */
/* ------------------------------------------------------------------ */

/**
 * Test-environment default adapter: every query answers "tmux unavailable"
 * (conservative — behavior identical to the old empty-PATH ENOENT path tests
 * relied on), every mutation is a logged no-op. Tests that need window
 * names/alive state inject a FakeAdapter via withAdapter().
 */
class SealedAdapter implements TmuxAdapter {
	rowByWindowId(): TabRecord | undefined {
		return undefined;
	}
	resolve(): Handle | undefined {
		return undefined;
	}
	/** Reads (list-windows / display-message) pass through to the real runner —
	 *  same semantics as the sealed runner in infra/tabs.ts (read-only queries
	 *  allowed; the claim/identity chain relies on current-query). */
	alive(): LivenessView | undefined {
		return livenessViewFromSystem();
	}
	name(h: Handle): string | undefined {
		return livenessViewFromSystem()?.windowNameByWindowId.get(rawWindowId(h));
	}
	async rename() {
		return { ok: false, stderr: "tmux sealed in tests (inject via withAdapter)" };
	}
	async sendText() {
		return false;
	}
	async sendKeys() {
		return false;
	}
	async kill() {
		return false;
	}
	async capture() {
		return "";
	}
	async listWindowsRaw() {
		return execTmux(["list-windows", "-a", "-F", LIST_FORMAT]);
	}

	/* ---------- Controlled physical-key exits (gate 2 scan ③) ---------- */

	patch(): TabRecord | undefined {
		return undefined;
	}

	aliveTabIds(): Set<string> {
		return new Set();
	}

	aliveBySessionId(): boolean {
		return false;
	}

	indexOf(): number | undefined {
		return undefined;
	}

	indexByName(): number | undefined {
		return undefined;
	}

	async focus() {
		return false;
	}

	async swapWithTarget() {
		return false;
	}

	async screenState() {
		return "unknown" as const;
	}

	async aliveHandle() {
		return false;
	}

	isAliveKey(): boolean {
		return false;
	}

	unmanagedPublic(): Array<{ name: string; index: number; currentCommand: string; currentPath: string }> {
		return [];
	}

	selfRow(): TabRecord | undefined {
		return undefined;
	}

	nameOfKey(): string | undefined {
		return undefined;
	}
}

let currentOverride: TmuxAdapter | undefined;

let realSingleton: TmuxAdapter | undefined;

/** adapter() — production entry: real tmux singleton unless overridden by
 *  withAdapter(). In test env without an explicit injection the default is an
 *  empty FakeAdapter (isolation by construction). Production behavior unchanged. */
export function adapter(): TmuxAdapter {
	if (currentOverride) return currentOverride;
	if (isTestEnv()) return new SealedAdapter();
	realSingleton ??= new RealTmuxAdapter();
	return realSingleton;
}

/** True while a withAdapter()/withAdapterAsync() scope is active — lets
 *  consumer-side seals (board cachedLivenessView test seal) distinguish an
 *  injected adapter from the default. */
export function adapterInjected(): boolean {
	return currentOverride !== undefined;
}

/** Explicit injection (tests/diagnostics). Restores when the scope ends — sync
 *  form awaits fn if it returns a promise, so the override survives the whole
 *  async scope. */
export function withAdapter<A>(a: TmuxAdapter, fn: () => A): A {
	currentOverride = a;
	const reset = (): void => {
		currentOverride = undefined;
	};
	let r: A;
	try {
		r = fn();
	} catch (e) {
		reset(); // sync throw: restore before rethrow
		throw e;
	}
	if (r instanceof Promise) {
		// Async scope: the override must survive awaits INSIDE the injected fn —
		// reset only when its promise settles.
		return r.finally(reset) as unknown as A;
	}
	reset();
	return r;
}

/** Async form (board assembly chains are async). */
export async function withAdapterAsync<A>(a: TmuxAdapter, fn: () => Promise<A>): Promise<A> {
	currentOverride = a;
	try {
		return await fn();
	} finally {
		currentOverride = undefined;
	}
}

/* ------------------------------------------------------------------ */
/* Board/reconcile wiring helpers (one hop from the old execTmux sites) */
/* ------------------------------------------------------------------ */

/** list-windows via the current adapter (production = execTmux; injection =
 *  fake). Same exit-code semantics as execTmux (code != 0 = unavailable). */
export function listWindowsViaAdapter(): Promise<{ code: number; stdout: string; stderr: string }> {
	return adapter().listWindowsRaw();
}

/** Live window id set via the current adapter — the ONE sanctioned window-id
 *  read outside the adapter file itself (the physical key never escapes the
 *  protocol layer; this returns the set as a fact bundle, not a handle). Empty
 *  set on tmux failure (caller must treat it as "no fact beat", not "no windows"). */
export async function liveWindowIdsViaAdapter(): Promise<Set<string>> {
	const r = await adapter().listWindowsRaw();
	if (r.code !== 0) return new Set();
	return new Set(parseListWindows(r.stdout).map((w) => w.windowId));
}

/** rename-window via the current adapter (read-compare-write; callers must
 *  declare the current name they based their decision on — design §7). */
export function renameViaAdapter(windowId: string, name: string, expectedCurrent?: string): Promise<RenameOutcome> {
	return adapter().rename(toHandle(windowId), name, expectedCurrent);
}

// Local spawn plumbing (moved with the executor core; pure builders stay in
// infra/tabs.ts, the thin async wrapper lives here next to the runner it feeds).
async function spawnTabOf(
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
