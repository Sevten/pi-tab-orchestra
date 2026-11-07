/**
 * Dispatch contract / report templates and tool registration copy.
 * Text is final per DESIGN.md §5.1 / §7.2 — generic scaffolding is English;
 * user-relayed content (kickoff/briefing body, report body) follows the
 * user's language.
 */

export const BREADCRUMB_LEAVE = "project-switch-leave";
export const BREADCRUMB_ENTER = "project-switch-enter";

export type OnComplete = "return" | "stay";
export type SwitchMode = "auto" | "adopt" | "clean" | "carry";

/** Default dispatch policy per mode (DESIGN.md §7.1). "auto" must be resolved to a concrete mode first. */
export function defaultOnComplete(mode: SwitchMode): OnComplete {
	switch (mode) {
		case "adopt":
			return "return";
		case "clean":
		case "carry":
		case "auto":
			return "stay";
	}
}

export const DEFAULT_COMPLETION_CRITERIA =
	"task goal achieved and results committed or verified";

/** Contract appended to the kickoff/briefing when onComplete = "return". */
export function contractReturn(
	originProject: string,
	criteria?: string,
): string {
	return `---- Dispatch contract: This task was dispatched from a session in project "${originProject}". Completion criteria: ${
		criteria ?? DEFAULT_COMPLETION_CRITERIA
	}. On completion, call return_project with a report; if blocked on a user decision, likewise return and state the blocker. If you lack information, ask the user with ask_user — the question reaches them in the dispatching session and the answer comes back here as a [steer from dispatcher] message (ask in this session instead only if the user is working here directly); do not return just to retrieve information. The report must include: outcome, changed files, commit hash, open items; if returning with uncommitted work, also include the output of \`git diff --stat\`.`;
}

/** Contract appended to the kickoff/briefing when onComplete = "stay". */
export function contractStay(): string {
	return `---- Dispatch contract: This task runs in this session. When finished, stay in this session and wait for user instructions; do not call return_project. If a report is needed, output it directly in this session. If you need a decision from the user who dispatched this work, call ask_user: the question reaches the dispatching session and the answer comes back here as a [steer from dispatcher] message.`;
}

/** Report skeleton shown in the return_project tool description. */
export const REPORT_SKELETON = `[RETURN REPORT | complete | blocked | needs-decision | cancelled | deviation]
Outcome: <one line>
Changes: <file list, commit hash>
Open items: <"none" if empty>
(deviation only) Reason for deviating: <why the default policy was overridden>`;

/** Handoff repo-state line (human-style dispatch context): mechanical facts
 * stated in the briefing itself — no hidden ledger. Returns "" for non-git
 * projects (nothing to state). */
export function repoStateLine(state: { head: string; dirty: string[] } | null): string {
	if (!state) return "";
	const dirtyPart = state.dirty.length
		? `${state.dirty.length} uncommitted file${state.dirty.length > 1 ? "s" : ""} (${state.dirty.join("; ")}); avoid touching unrelated uncommitted work`
		: "clean tree";
	return `---- Repo state at handoff: HEAD ${state.head}, ${dirtyPart}. Commit your work so changes are attributable.`;
}

/** Full kickoff message injected into the target session. */
export function buildKickoff(body: string, contract: string, stateLine = ""): string {
	const head = stateLine ? `${stateLine}\n\n` : "";
	return `${head}${body}\n\n${contract}`;
}

/* ------------------------------------------------------------------ */
/* Tool registration copy (English, final per DESIGN-v2.md §5)        */
/* ------------------------------------------------------------------ */

export const LIST_SESSIONS_DESCRIPTION = `List persisted sessions of a project directory. Returns sessionId, name (if set), first-message excerpt, message count, and last-modified time. Use this before switch_project with mode "adopt" to find the session that matches the task you were asked to continue.`;

export const LIST_TABS_DESCRIPTION = `List the live background tabs managed by this extension. Returns window id, label, project, whether it was dispatched with a report contract, and when it was created. Read-only: closing tabs is a user action (/tabs).`;

export const SWITCH_PROJECT_DESCRIPTION = `Open the target project in a new background tab — an independent pi process in its own tmux window with the target project's context loaded natively. The tab starts working on the given task; this session continues undisturbed (dispatch is immediate, no need to end your turn). Switch focus anytime with the /tabs command.

When NOT to dispatch: for quick read-only or one-off operations in another directory, use absolute paths with your existing tools instead. Dispatch only when the task belongs in the target project's context and is worth a separate session.

Modes:
- clean: create a new session in the target project (briefing required). For a new task unrelated to the current conversation.
- adopt: resume an existing session in the target project (sessionId required). For continuing that project's previous task.
- carry: fork the full current conversation into a new session in the target project. Expensive; only when explicitly requested or when the current discussion must carry over (e.g. research → implementation).
- auto: adopt if sessionId is given, otherwise clean.

onComplete:
- "return" (default for adopt): a dispatch contract is appended to the injected message. When the task reaches a terminal state — complete, blocked on a user decision, or scope exceeding the mandate — the tab calls return_project and its report is delivered back to this session automatically. Ask the user in the tab for missing facts; do not return just to retrieve information.
- "stay" (default for clean/carry): the tab finishes and stays there; report results in place.
The contract is a default, not a cage: if the newest user instruction or your findings make returning (or staying) wrong, follow the user and state the reason in the report.

kickoff/briefing: relay the user's instruction (in the user's language) plus any context from this conversation that the target session lacks. briefing must be self-contained: goal, constraints, file paths, definition of done.

Same-repo concurrency (guard 20): if another live tab already holds the target repo, the dispatch is rejected unless you pass branch="<branch-or-worktree declaration>" stating the isolation; prefer dispatching a branch/worktree path instead.

Multiple tabs may be dispatched in parallel within limits; list_tabs shows current ones.`;

export const TAB_STEER_DESCRIPTION = `Steer a managed background tab mid-run over its ctl socket: inject a message the tab's agent sees in its current turn (like interrupting a colleague with a correction). The message is prefixed with a [steer from dispatcher] source marker so humans and models can tell machine instructions from human input. Only works on managed tabs (in the registry); if the tab's control plane is unreachable, report that honestly instead of retrying blindly.`;

export const TAB_ABORT_DESCRIPTION = `Abort a managed background tab's current run over its ctl socket: stop the in-flight turn and clear queued messages. The process and window stay alive — the user can still switch to it and continue talking (abort is not close; closing tabs is a user action). Only works on managed tabs.`;

export const ASK_USER_DESCRIPTION = `Ask the user a question through the session that dispatched this work, without giving up control: the question is delivered there as a card (it does not trigger their agent), and the answer comes back to this session as a [steer from dispatcher] message. Only valid in a tab dispatched via switch_project (the origin is resolved from the session's breadcrumb).

Non-blocking by design: after calling it, end this turn or keep working on something that does not depend on the answer — never poll or wait for it in the same turn. Use it for facts only the user has or decisions you cannot make yourself; use return_project when the whole task is blocked or done.

Ask one decision per call; a multiple-choice framing ("A or B?", with the trade-off) gets faster answers.`;

export const RETURN_PROJECT_DESCRIPTION = `Mail a report from this dispatched tab back to the session that dispatched this work; it is injected there as a follow-up user message (delivered when that session's current turn ends). Only valid in a tab dispatched via switch_project — the origin is resolved from the session's breadcrumb.

report must follow the skeleton: ${REPORT_SKELETON}

Write report content in the user's language.`;
