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
	}. On completion, call return_project with a report; if blocked on a user decision, likewise return and state the blocker. If you lack information, ask the user in this session first — do not return just to retrieve information. The report must include: outcome, changed files, commit hash, open items.`;
}

/** Contract appended to the kickoff/briefing when onComplete = "stay". */
export function contractStay(): string {
	return `---- Dispatch contract: This task runs in this session. When finished, stay in this session and wait for user instructions; do not call return_project. If a report is needed, output it directly in this session.`;
}

/** Report skeleton shown in the return_project tool description. */
export const REPORT_SKELETON = `[RETURN REPORT | complete | blocked | needs-decision | cancelled | deviation]
Outcome: <one line>
Changes: <file list, commit hash>
Open items: <"none" if empty>
(deviation only) Reason for deviating: <why the default policy was overridden>`;

/** Full kickoff message injected into the target session. */
export function buildKickoff(body: string, contract: string): string {
	return `${body}\n\n${contract}`;
}

/* ------------------------------------------------------------------ */
/* Tool registration copy (English, final per DESIGN.md §5.1)          */
/* ------------------------------------------------------------------ */

export const LIST_SESSIONS_DESCRIPTION = `List persisted sessions of a project directory. Returns sessionId, name (if set), first-message excerpt, message count, and last-modified time. Use this before switch_project with mode "adopt" to find the session that matches the task you were asked to continue.`;

export const SWITCH_PROJECT_DESCRIPTION = `Switch the active session to another project directory (or another session in the current project). The target project's context (AGENTS.md, skills, extensions, settings) is loaded natively, and work continues automatically after the switch.

When NOT to switch: for quick read-only or one-off operations in another directory, use absolute paths with your existing tools instead. Switching rebuilds the project context and makes the first request cache-cold; switch only when the work belongs in the target project's context.

Modes:
- adopt: resume an existing session in the target project (sessionId required). For continuing that project's previous task.
- clean: create a new session in the target project (briefing required). For a new task unrelated to the current conversation.
- carry: fork the full current conversation into a new session in the target project. Expensive; only when explicitly requested or when the current discussion must carry over (e.g. research → implementation).
- auto: adopt if sessionId is given, otherwise clean.

onComplete:
- "return" (default for adopt): a dispatch contract is appended. When the task reaches a terminal state — complete, blocked on a user decision, or scope exceeding the mandate — call return_project with a report. Ask the user in-session for missing facts; do not return just to retrieve information.
- "stay" (default for clean/carry): finish in the target session and wait for the user; report results in place.
The contract is a default, not a cage: if the newest user instruction or your findings make returning (or staying) wrong, follow the user and state the reason in the report.

kickoff/briefing: relay the user's instruction (in the user's language) plus any context from this conversation that the target session lacks. briefing must be self-contained: goal, constraints, file paths, definition of done.

The switch executes after your current turn ends. Wrap up cleanly; do not elaborate further work in this session.`;

export const RETURN_PROJECT_DESCRIPTION = `Return from a dispatched session to the session that dispatched this work, injecting a report there as the first message. Only valid in a session entered via switch_project (or a manual /switch-project) — the origin is resolved from the session's breadcrumb.

report must follow the skeleton: ${REPORT_SKELETON}

Write report content in the user's language.

to: "immediate" (default) returns one hop up the dispatch chain; "root" returns to the first session of the chain (use when intermediate hops were only relays).`;

export const SWITCH_QUEUED_RESULT =
	"Switch queued. End your current turn; do not elaborate further work here. The switch will run as soon as the agent is idle.";
