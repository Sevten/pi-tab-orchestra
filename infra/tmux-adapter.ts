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
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isTestEnv } from "../core/test-guard.ts";
import { makeTmux, LIST_FORMAT, parseListWindows, execTmux } from "./tabs.ts";
import type { WindowInfo } from "../core/tab-env.ts";
import { openRegistry, registryPath, type TabRecord } from "../domain/registry.ts";
import { ctlDir, sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";
import { buildLivenessView } from "../domain/liveness.ts";
import type { LivenessView, LiveFact } from "../domain/liveness.ts";

/* ------------------------------------------------------------------ */
/* Opaque Handle                                                       */
/* ------------------------------------------------------------------ */

/** Brand symbol（唯一窗 id 房间的私章）：运行时符号，模块内创建。 */
const HandleBrand = Symbol("tmux-adapter.handle");
export type Handle = { readonly [HandleBrand]: true; readonly tabId: string };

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
	rename(h: Handle, name: string): Promise<{ ok: boolean; stderr: string }>;
	/** Paste channel (bracketed paste + Enter); escapes live here, one place. */
	sendText(h: Handle, text: string, submit?: boolean): Promise<boolean>;
	/** Single key (Escape etc.). */
	sendKeys(h: Handle, key: string): Promise<boolean>;
	kill(h: Handle): Promise<boolean>;
	capture(h: Handle, lines?: number): Promise<string>;
	/** list-windows raw executor shape for board ownership refresh (same exit
	 *  code semantics as execTmux: code != 0 = unavailable). */
	listWindowsRaw(): Promise<{ code: number; stdout: string; stderr: string }>;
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

	rename(h: Handle, name: string) {
		return this.tmux.renameWindow(rawWindowId(h), name);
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
}

/* ------------------------------------------------------------------ */
/* FakeAdapter (test injection)                                        */
/* ------------------------------------------------------------------ */

export interface FakeWindow {
	/** Internal identity the fake resolves by (T-style; no raw window ids). */
	tabId: string;
	name: string;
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

	async rename(h: Handle, name: string) {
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
}

/* ------------------------------------------------------------------ */
/* Injection seam                                                      */
/* ------------------------------------------------------------------ */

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

/** rename-window via the current adapter. */
export function renameViaAdapter(windowId: string, name: string): Promise<{ ok: boolean; stderr: string }> {
	return adapter().rename(toHandle(windowId), name);
}
