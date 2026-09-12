/**
 * Switch/return pipeline (DESIGN.md §4, §7.1).
 *
 * Tools cannot call ctx.switchSession mid-turn, so the tool handler queues a
 * followUp command; the command handler runs after the turn (waitForIdle)
 * and performs the actual session replacement.
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { unlinkSync, writeFileSync } from "node:fs";
import {
	buildKickoff,
	contractReturn,
	contractStay,
	type OnComplete,
	type SwitchMode,
} from "./templates.ts";
import {
	findLastEnter,
	isPrunableRelay,
	resolveChain,
	writeEnter,
	writeLeave,
} from "./breadcrumbs.ts";

/** Context subset the pipeline needs (the real ExtensionCommandContext). */
export interface PipelineCtx {
	cwd: string;
	sessionManager: {
		getSessionFile(): string | undefined;
		getSessionId(): string;
		getEntries(): unknown[];
		appendCustomEntry(type: string, data?: unknown): unknown;
	};
	switchSession(
		sessionPath: string,
		options?: {
			withSession?: (ctx: unknown) => Promise<void>;
		},
	): Promise<{ cancelled?: boolean }>;
	ui: {
		notify?: (msg: string, level?: string) => void;
		setStatus?: (key: string, text: string) => void;
	};
	waitForIdle(): Promise<void>;
}

export interface SwitchPlan {
	mode: SwitchMode; // concrete: "adopt" | "clean" | "carry"
	targetCwd: string;
	adoptFile?: string;
	kickoff?: string;
	briefing?: string;
	onComplete: OnComplete;
	name?: string;
	reason?: string;
}

export interface SwitchOutcome {
	ok: boolean;
	message: string;
	cancelled?: boolean;
}

export function buildContract(
	plan: SwitchPlan,
	originProject: string,
): string {
	return plan.onComplete === "return"
		? contractReturn(originProject)
		: contractStay();
}

/** Full kickoff message for the target session (body + contract). */
export function buildDispatchMessage(plan: SwitchPlan, originProject: string): string {
	const body =
		plan.mode === "adopt"
			? (plan.kickoff ?? "")
			: plan.mode === "clean"
				? (plan.briefing ?? "")
				: `Switched to ${plan.targetCwd}. The conversation above is the research-phase context; continue with the implementation.`;
	return buildKickoff(body, buildContract(plan, originProject));
}

export async function executeSwitch(
	ctx: PipelineCtx,
	plan: SwitchPlan,
): Promise<SwitchOutcome> {
	const originFile = ctx.sessionManager.getSessionFile();
	const originSessionId = ctx.sessionManager.getSessionId();
	const originCwd = ctx.cwd;
	if (!originFile) {
		return {
			ok: false,
			message:
				"current session is ephemeral (--no-session): carry/adopt return is unavailable; use clean mode",
		};
	}

	let targetFile: string;

	try {
		switch (plan.mode) {
			case "adopt": {
				if (!plan.adoptFile) {
					return { ok: false, message: "adopt mode requires a resolved session file" };
				}
				targetFile = plan.adoptFile;
				break;
			}
			case "carry": {
				// Fork full history into the target project (non-destructive).
				const forked = SessionManager.forkFrom(originFile, plan.targetCwd);
				targetFile = forked.getSessionFile() as string;
				if (plan.name) forked.appendSessionInfo(plan.name);
				break;
			}
			case "clean":
			default: {
				const created = SessionManager.create(plan.targetCwd);
				created.appendSessionInfo(
					plan.name ?? `${projectName(originCwd)} dispatch`,
				);
				// Force flush so switchSession reads a header with the target cwd.
				targetFile = flushSessionFile(created);
				break;
			}
		}
	} catch (err) {
		return {
			ok: false,
			message: `failed to prepare target session: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	// Leave breadcrumb in the departing session.
	writeLeave(
		ctx.sessionManager,
		{ cwd: plan.targetCwd, file: targetFile },
		plan.reason,
	);

	const dispatchMessage = buildDispatchMessage(plan, projectName(originCwd));

	const result = await ctx.switchSession(targetFile, {
		withSession: async (nctx: {
			sessionManager: { appendCustomEntry(t: string, d?: unknown): unknown };
			sendUserMessage(content: string): Promise<unknown>;
			ui: { setStatus?(k: string, t: string): void };
		}) => {
			// Enter breadcrumb in the entered session.
			writeEnter(nctx.sessionManager, {
				cwd: originCwd,
				sessionId: originSessionId,
				file: originFile,
			});
			if (plan.onComplete === "return") {
				nctx.ui.setStatus?.(
					"pi-project-switcher",
					`dispatched from ${projectName(originCwd)} — /return-project to report back`,
				);
			}
			await nctx.sendUserMessage(dispatchMessage);
		},
	});

	if (result.cancelled) {
		return {
			ok: false,
			cancelled: true,
			message: "switch cancelled (session_before_switch veto)",
		};
	}
	return { ok: true, message: `switched to ${targetFile}` };
}

function projectName(cwd: string): string {
	const norm = cwd.replace(/\/+$/, "");
	return (norm.split("/").pop() || norm) || "/";
}

/**
 * Force-persist a freshly created SessionManager to disk.
 * pi's own lazy persistence only flushes once an assistant message exists,
 * but ctx.switchSession opens the file eagerly; a missing file would make
 * the runtime fall back to the current process cwd for the new session
 * header. Writing the documented session format here avoids that.
 */
function flushSessionFile(sm: SessionManager): string {
	const file = sm.getSessionFile();
	if (!file) throw new Error("session has no file path");
	const header = sm.getHeader();
	const lines: string[] = [];
	if (header) lines.push(JSON.stringify(header));
	for (const e of sm.getEntries()) lines.push(JSON.stringify(e));
	writeFileSync(file, lines.join("\n") + "\n", { flag: "wx" });
	return file;
}

/* ------------------------------------------------------------------ */
/* Return pipeline                                                     */
/* ------------------------------------------------------------------ */

export interface ReturnOutcome {
	ok: boolean;
	message: string;
}

export async function executeReturn(
	ctx: PipelineCtx,
	report: string,
	to: "immediate" | "root",
	opts?: { prune?: boolean },
): Promise<ReturnOutcome> {
	const entries = ctx.sessionManager.getEntries() as never[];
	const enter = findLastEnter(entries as never[]);
	if (!enter || !enter.from.file) {
		return {
			ok: false,
			message:
				"this session has no dispatch breadcrumb: return_project only works in sessions entered via switch_project",
		};
	}

	let targetFile = enter.from.file;
	let pruned: string[] = [];
	// The departed session itself is the most common relay: it was dispatched,
	// relayed work onward, and holds nothing else. Delete it after switching
	// away (its content snapshot is `entries`, taken before the switch).
	const selfFile = ctx.sessionManager.getSessionFile();
	const selfIsRelay = isPrunableRelay(entries as never[]);
	if (to === "root") {
		const chain = await resolveChain(entries as never[], async (file) => {
			const sm = SessionManager.open(file);
			return sm.getEntries() as never[];
		});
		const root = chain[chain.length - 1];
		if (root) targetFile = root.file;

		// Prune relay-only intermediate origins (never the root, never the
		// current session). A relay session only contains the injected kickoff,
		// relay tool calls, and boilerplate — nothing worth keeping.
		if (opts?.prune && chain.length > 1) {
			for (const link of chain.slice(0, -1)) {
				try {
					const sm = SessionManager.open(link.file);
					if (isPrunableRelay(sm.getEntries() as never[])) {
						unlinkSync(link.file);
						pruned.push(link.file);
					}
				} catch {
					// unreadable or already gone: skip
				}
			}
		}
	}

	// Leave breadcrumb in the departing (dispatched) session.
	writeLeave(ctx.sessionManager, { cwd: enter.from.cwd, file: targetFile });

	let prunedSelf = false;
	const result = await ctx.switchSession(targetFile, {
		withSession: async (nctx: { sendUserMessage(c: string): Promise<unknown> }) => {
			if (opts?.prune && selfFile && selfIsRelay) {
				try {
					unlinkSync(selfFile);
					prunedSelf = true;
				} catch {
					// unreadable or already gone: keep it
				}
			}
			await nctx.sendUserMessage(report);
		},
	});

	if (result.cancelled) {
		return { ok: false, message: "return cancelled (session_before_switch veto)" };
	}
	const prunedCount = pruned.length + (prunedSelf ? 1 : 0);
	const pruneNote = prunedCount ? ` (pruned ${prunedCount} relay-only session(s))` : "";
	return { ok: true, message: `returned to ${targetFile}${pruneNote}` };
}
