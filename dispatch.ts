/**
 * Dispatch orchestration (DESIGN-v2.md §4).
 *
 * One pipeline: guard → ownership check → session preparation (which file
 * the tab opens) → tmux spawn → readiness wait → inject briefing+contract
 * → breadcrumbs → registry. The origin session is never replaced: dispatch
 * is immediate and the origin turn continues undisturbed.
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { utimesSync, writeFileSync } from "node:fs";
import {
	buildKickoff,
	contractReturn,
	repoStateLine,
	type SwitchMode,
} from "./templates.ts";
import {
	findLastEnter,
	writeEnter,
	writeLeave,
	type EntryLike,
} from "./breadcrumbs.ts";
export type { EntryLike };
import { TAB_ENV_VAR, type Tmux } from "./tabs.ts";
import { policyClause, type ToolPolicy } from "./policy.ts";
import { projectHolder } from "./guards.ts";

/** P6: policy 走独立 env（所有派遣都受限，契约已统一为 return） */
export const POLICY_ENV_VAR = "PI_PROJECT_SWITCHER_POLICY";
import type { TabRegistry, TabRecord } from "./ownership.ts";
import { MAILBOX_DIR, writeMail } from "./mailbox.ts";
import {
	buildKickoffEnv,
	KICKOFF_ENV_VAR,
	writeKickoffMail,
} from "./kickoff.ts";
import {
	captureRepoState,
	collectEvidence,
	execGit,
	type Evidence,
	type GitRunner,
} from "./evidence.ts";

export interface DispatchPlan {
	mode: "adopt" | "clean" | "carry";
	targetCwd: string;
	adoptFile?: string;
	kickoff?: string;
	briefing?: string;
	name?: string;
	reason?: string;
	toolPolicy?: ToolPolicy;
	/** 护栏 20：同仓并发时的显式 branch/worktree 隔离声明（记录入 registry）。 */
	branch?: string;
	/** Tab 模型选择：透传为 `pi --model <spec>`（model.ts 机制说明）。 */
	model?: string;
}

export interface DispatchOutcome {
	ok: boolean;
	message: string;
	windowId?: string;
	label?: string;
}

export function buildContract(_plan: DispatchPlan, originProject: string): string {
	// B3 收编（2026-11-08）：stay 分支删除，所有派遣一律 return 契约。
	return contractReturn(originProject);
}

/**
 * First message injected into the tab (body + contract). Manual tabs have
 * no body — nothing is injected, the user types after switching. The tool
 * path always has a body: the tab has no context of this conversation and
 * needs a trigger message.
 */
export function buildDispatchMessage(
	plan: DispatchPlan,
	originProject: string,
	repoState: { head: string; dirty: string[] } | null = null,
): string {
	const body =
		plan.mode === "adopt"
			? (plan.kickoff ?? "")
			: plan.mode === "clean"
				? (plan.briefing ?? "")
				: `Switched to ${plan.targetCwd}. The conversation above is the research-phase context; continue with the implementation.`;
	if (!body.trim()) return "";
	return buildKickoff(
		body,
		buildContract(plan, originProject) + policyClause(plan.toolPolicy),
		repoStateLine(repoState),
	);
}

export function projectName(cwd: string): string {
	const norm = cwd.replace(/\/+$/, "");
	return (norm.split("/").pop() || norm) || "/";
}

/* ------------------------------------------------------------------ */
/* Session preparation                                                 */
/* ------------------------------------------------------------------ */

export interface PreparedSession {
	file: string;
	/** Display label for the tab window. */
	label: string;
	/** Session id when known (clean/carry create fresh ones). */
	sessionId?: string;
}

/**
 * Prepare the session file the tab will open. `pi --session <file>` makes
 * this deterministic — no most-recent-session guesswork.
 */
export function prepareSession(plan: DispatchPlan, originCwd: string, originFile?: string): PreparedSession {
	switch (plan.mode) {
		case "adopt": {
			if (!plan.adoptFile) throw new Error("adopt mode requires a resolved session file");
			// Adopting a dormant session: its file must be the newest only for
			// /resume pickers; --session targets it explicitly, so no mtime
			// games are needed. Touch it anyway so /resume ordering stays sane.
			touch(plan.adoptFile);
			return {
				file: plan.adoptFile,
				label: plan.name ?? tabLabel(plan.adoptFile, plan.targetCwd),
			};
		}
		case "carry": {
			if (!originFile) throw new Error("carry requires the current session file");
			const forked = SessionManager.forkFrom(originFile, plan.targetCwd);
			if (plan.name) forked.appendSessionInfo(plan.name);
			const file = requireFile(forked);
			return { file, label: plan.name ?? tabLabel(file, plan.targetCwd) };
		}
		case "clean":
		default: {
			const bare = !plan.briefing?.trim();
			const created = SessionManager.create(plan.targetCwd);
			created.appendSessionInfo(
				plan.name ??
					(bare ? projectName(plan.targetCwd) : `${projectName(originCwd)} dispatch`),
			);
			// Force flush: pi's lazy persistence would leave the file missing
			// until an assistant message exists, and `pi --session` needs the
			// header on disk (v1 §9.1 lesson — still true for tab spawn).
			const file = flushSessionFile(created);
			return { file, label: plan.name ?? tabLabel(file, plan.targetCwd) };
		}
	}
}

function tabLabel(file: string, cwd: string): string {
	const id = file.split("/").pop()?.replace(/\.jsonl$/, "") ?? "tab";
	return `${projectName(cwd)}-${id.slice(0, 8)}`;
}

function touch(file: string): void {
	try {
		utimesSync(file, new Date(), new Date());
	} catch {
		// unreadable target is caught by the caller's existence checks
	}
}

function requireFile(sm: SessionManager): string {
	const file = sm.getSessionFile();
	if (!file) throw new Error("session has no file path");
	return file;
}

/**
 * Force-persist a freshly created SessionManager to disk in the documented
 * session format (header line + entry lines), so `pi --session <file>`
 * reads a well-formed file with the target cwd header.
 */
export function flushSessionFile(sm: SessionManager): string {
	const file = requireFile(sm);
	const header = sm.getHeader();
	const lines: string[] = [];
	if (header) lines.push(JSON.stringify(header));
	for (const e of sm.getEntries()) lines.push(JSON.stringify(e));
	writeFileSync(file, lines.join("\n") + "\n", { flag: "wx" });
	return file;
}

/* ------------------------------------------------------------------ */
/* Dispatch (spawn tab)                                                */
/* ------------------------------------------------------------------ */

export interface DispatchDeps {
	tmux: Tmux;
	registry: TabRegistry;
	/** Live registry snapshot, reconciled by the caller. */
	tabs: TabRecord[];
	mailboxDir?: string;
	/** Origin info for the breadcrumb and env marker. */
	origin: { cwd: string; sessionId: string; file?: string };
	/** Hard cap on managed tabs (DESIGN-v2 §7). */
	maxTabs: number;
	/** Git runner for the P1 evidence baseline; defaults to real git. */
	git?: GitRunner;
	/** B1: called right after a kickoff mail is deposited — the caller starts
	 *  the background watcher. Not awaited; never blocks dispatch. */
	onKickoff?: (info: {
		nonce: string;
		message: string;
		windowId: string;
		label: string;
		mailboxDir: string;
	}) => void;
	/** True for user-opened tabs: no env marker, no report routing. */
	manual?: boolean;
	/** 护栏 20 同仓并发防护钩子（注入便于单测；缺省直接用 guards.projectHolder）。 */
	holderOf?: typeof projectHolder;
}

export async function dispatchToTab(
	deps: DispatchDeps,
	plan: DispatchPlan,
): Promise<DispatchOutcome> {
	if (deps.tabs.length >= deps.maxTabs) {
		return {
			ok: false,
			message: `tab limit reached (${deps.maxTabs}); close an existing tab with /tabs before dispatching another`,
		};
	}

	const prepared = prepareSession(plan, deps.origin.cwd, deps.origin.file);

	// Single-writer rule: a session file may be held by one live tab only.
	const holder = deps.tabs.find((t) => t.sessionFile === prepared.file);
	if (holder) {
		return {
			ok: false,
			message: `session ${prepared.file} is already open in tab "${holder.label}" (${holder.windowId}); focus it with /tabs instead of opening a second writer`,
		};
	}

	// 护栏 20（同仓并发防护）：目标仓已被另一存活 tab 持有 → 拒绝，除非带显式
	// branch/worktree 隔离声明（记入 registry，机械判定零 LLM）。手动开窗是用户
	// 本人在场的选择，不拦。
	if (!deps.manual) {
		const repoHolder = (deps.holderOf ?? projectHolder)(deps.tabs, plan.targetCwd);
		if (repoHolder && !plan.branch?.trim()) {
			return {
				ok: false,
				message:
					`repo ${plan.targetCwd} is already held by live tab "${repoHolder.label}" (${repoHolder.windowId}); ` +
					"two tabs writing the same repo is a real corruption risk. Dispatch a branch/worktree path instead, " +
					'or re-dispatch with branch: "<branch-or-worktree declaration>" to state the isolation explicitly (it is recorded in the registry).',
			};
		}
	}

	// Handoff repo state, human-style: stated in the briefing itself (the
	// manager saying "repo is at X, two uncommitted files — don't touch them"),
	// not kept in a hidden ledger. Non-git projects simply get no line.
	const repoState = await captureRepoState(deps.git ?? execGit, plan.targetCwd);

	// Env marker: the tab-side extension reads it at session_start to write
	// the enter breadcrumb and route return_project through the mailbox.
	// Manual tabs carry no marker (B3 后所有派遣 tab 都有身份与回程路由)。
	const marker =
		!deps.manual && deps.origin.sessionId
			? JSON.stringify({
					v: 1,
					origin: {
						cwd: deps.origin.cwd,
						sessionId: deps.origin.sessionId,
						...(deps.origin.file ? { file: deps.origin.file } : {}),
					},
					label: prepared.label,
					mailbox: deps.mailboxDir ?? MAILBOX_DIR,
				})
			: undefined;

	// B1 unified path: the kickoff is mailed, not pasted — spawn returns in
	// milliseconds and the origin's turn is never blocked on readiness.
	const message = buildDispatchMessage(plan, projectName(deps.origin.cwd), repoState);
	const mailboxDir = deps.mailboxDir ?? MAILBOX_DIR;
	const kickoff = message ? buildKickoffEnv(mailboxDir) : null;

	const policyEnv = plan.toolPolicy ? JSON.stringify(plan.toolPolicy) : undefined;
	const spawn = await deps.tmux.spawnTab({
		cwd: plan.targetCwd,
		label: prepared.label,
		piArgs: [
			"--session",
			prepared.file,
			...(plan.model ? ["--model", plan.model] : []),
		],
		...(marker || kickoff || policyEnv
			? {
					envJson: {
						...(marker ? { [TAB_ENV_VAR]: marker } : {}),
						...(kickoff ? { [KICKOFF_ENV_VAR]: JSON.stringify(kickoff.env) } : {}),
						...(policyEnv ? { [POLICY_ENV_VAR]: policyEnv } : {}),
					},
				}
			: {}),
	});
	if (!spawn.ok || !spawn.windowId) {
		return { ok: false, message: spawn.message };
	}

	// Registration happens immediately: even if the rest fails, the window
	// exists and must not leak outside the registry.
	deps.registry.upsert({
		windowId: spawn.windowId,
		label: prepared.label,
		project: plan.targetCwd,
		sessionFile: prepared.file,
		...(deps.manual ? { manual: true } : {}),
		...(!deps.manual && marker && deps.origin.sessionId ? { originSessionId: deps.origin.sessionId } : {}),
		...(plan.branch?.trim() ? { branch: plan.branch.trim() } : {}),
		createdAt: new Date().toISOString(),
	});

	// Deposit the kickoff mail (tab claims it at session_start) and hand the
	// watching job to the caller — then return immediately.
	if (kickoff) {
		writeKickoffMail(kickoff.env.mailbox, {
			nonce: kickoff.nonce,
			label: prepared.label,
			message,
			at: new Date().toISOString(),
		});
		deps.onKickoff?.({
			nonce: kickoff.nonce,
			message,
			windowId: spawn.windowId,
			label: prepared.label,
			mailboxDir: kickoff.env.mailbox,
		});
	}

	return {
		ok: true,
		message:
			(message
				? `tab "${prepared.label}" (${spawn.windowId}) dispatched in ${plan.targetCwd}; the kickoff was mailed and will be self-picked once the tab's pi is ready (a watcher reports if it is not picked up or the window dies)`
				: `tab "${prepared.label}" (${spawn.windowId}) opened in ${plan.targetCwd}`) +
			(plan.branch?.trim() ? `; concurrent-repo declaration recorded: ${plan.branch.trim()}` : "") +
			(plan.model ? `; model pinned: ${plan.model}` : ""),
		windowId: spawn.windowId,
		label: prepared.label,
	};
}

/* ------------------------------------------------------------------ */
/* Return (mailbox)                                                    */
/* ------------------------------------------------------------------ */

export interface ReturnDeps {
	/** Writes into the current (tab) session. */
	appendEntry(type: string, data?: unknown): void;
	/** cwd of the tab process (the reporting project). */
	tabCwd: string;
	mailboxDir?: string;
	/** Filled by the caller from the tab env marker. */
	tabMeta: TabMarker | null;
	/** Git runner for P1 evidence collection; defaults to real git. */
	git?: GitRunner;
}

/** Parsed PI_PROJECT_SWITCHER_TAB env marker. */
export interface TabMarker {
	v: number;
	origin: { cwd: string; sessionId: string; file?: string };
	label: string;
	mailbox: string;
}

export function parseTabMarker(raw: string | undefined): TabMarker | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as TabMarker;
		if (parsed?.origin?.sessionId && parsed.origin.cwd && parsed.label) return parsed;
	} catch {
		// malformed marker: treat as absent
	}
	return null;
}

export interface ReturnOutcome {
	ok: boolean;
	message: string;
}

/**
 * Return from a dispatched tab: breadcrumb + mailbox. Never switches the
 * session — the tab keeps running and the user may take over at any time.
 */
export async function returnFromTab(
	deps: ReturnDeps,
	getEntries: () => EntryLike[],
	report: string,
): Promise<ReturnOutcome> {
	// Origin comes from the enter breadcrumb (identity truth, DESIGN-v2 §6),
	// falling back to the env marker for robustness.
	const enter = findLastEnter(getEntries());
	const meta = deps.tabMeta;
	const origin =
		enter?.from.file && enter.from.sessionId
			? { cwd: enter.from.cwd, sessionId: enter.from.sessionId }
			: meta
				? meta.origin
				: null;

	if (!origin) {
		return {
			ok: false,
			message:
				"this session has no dispatch breadcrumb: return_project only works in a tab dispatched via switch_project",
		};
	}

	// Leave breadcrumb in the departing tab session.
	writeLeave(
		{ appendCustomEntry: deps.appendEntry },
		{ cwd: origin.cwd, ...(enter?.from.file ? { file: enter.from.file } : {}) },
		"return",
	);

	// P1 evidence: mechanical git state at report time (human-style: the
	// report's "here is the diff" companion, machine-collected). Always
	// written, null for non-git projects — absence is stated, not silent.
	const evidence = await collectEvidence(deps.git ?? execGit, deps.tabCwd);

	writeMail(deps.tabMeta?.mailbox ?? deps.mailboxDir ?? MAILBOX_DIR, {
		originSessionId: origin.sessionId,
		from: {
			label: deps.tabMeta?.label ?? "tab",
			project: projectName(deps.tabCwd),
		},
		report,
		evidence,
		at: new Date().toISOString(),
	});

	return {
		ok: true,
		message:
			"report mailed to the dispatching session (injected as a follow-up; it may take a few seconds). Stay available for follow-up questions or finish up in this tab.",
	};
}

/* ------------------------------------------------------------------ */
/* Tab-side startup (enter breadcrumb)                                 */
/* ------------------------------------------------------------------ */

/**
 * Called from the extension's session_start handler when the env marker is
 * present: writes the enter breadcrumb exactly once per marker.
 */
export function writeTabEnterBreadcrumb(
	deps: { appendEntry(type: string, data?: unknown): void },
	marker: TabMarker,
	getEntries: () => EntryLike[],
): boolean {
	const existing = findLastEnter(getEntries());
	if (existing) return false; // already entered (e.g. /reload): keep one marker
	writeEnter(
		{ appendCustomEntry: deps.appendEntry },
		{
			cwd: marker.origin.cwd,
			sessionId: marker.origin.sessionId,
			...(marker.origin.file ? { file: marker.origin.file } : {}),
		},
	);
	return true;
}

/** Resolve a concrete mode from tool params ("auto" included). */
export function resolveMode(
	mode: SwitchMode | undefined,
	hasSessionId: boolean,
): "adopt" | "clean" | "carry" {
	if (mode === "adopt" || mode === "clean" || mode === "carry") return mode;
	return hasSessionId ? "adopt" : "clean";
}

export { contractReturn };
