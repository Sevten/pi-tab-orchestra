/**
 * Dispatch contract / report templates and tool registration copy.
 * Text is final per DESIGN.md §5.1 / §7.2 — generic scaffolding is English;
 * user-relayed content (kickoff/briefing body, report body) follows the
 * user's language.
 */

export { BREADCRUMB_ENTER, BREADCRUMB_LEAVE } from "../core/breadcrumbs.ts";

/** Dispatch contracts always carry return semantics (B3 收编 2026-11-08:
 * stay 分支删除，所有派遣统一 return——有身份、有面包屑、有回程路由)。 */
export const DEFAULT_COMPLETION_CRITERIA =
	"task goal achieved and results committed or verified";

/** Dispatch contracts (U1 rewrite of the R1 delivery copy: workers have
 * no sending permission since pull-mode leg B 3f9abb2 - the report lives in
 * the session file; the deliverable is the branch commit + push, and the PM
 * pulls via tab_history(label) / reads the branch. End the turn normally.) */
export function contractReturn(
	originProject: string,
	criteria?: string,
): string {
	return `---- Dispatch contract: dispatched from project "${originProject}" (completion criteria: ${
		criteria ?? DEFAULT_COMPLETION_CRITERIA
	}). Deliverable = your branch commit + push (the manager pulls it). Workers have no sending permission: your final reply stays in this session file and is NOT delivered anywhere - the manager reads it via tab_history(label) or the branch diff. End your turn normally after pushing: that IS the delivery, and a question is a turn whose final line is "kind: 提问" (the manager sees it when pulling). If you used tab_urgent (紧急唤醒) during this task, your final report MUST post-mortem each wake: state the reason code and the fact (乱报留痕可见).`;
}

/** 紧急唤醒通道②（2026-11-12）：不可逆操作红线清单段（派遣方状态声明，随任务书
 *  注入；tab 命中即调 tab_urgent + reason:"irreversible-half-open" 落事件）。无声明
 *  返回 ""（不占任务书版面）。 */
export function irreversibleSection(ops: string[] | undefined): string {
	if (!ops || ops.length === 0) return "";
	const lines = ops.map((o) => `- ${o}`).join("\n");
	return (
		"\n\n---- 不可逆操作红线清单（派遣方声明）：执行以下任一操作前若需停下等待确认，" +
		"必须调用 tab_urgent（reason: irreversible-half-open）附一句话事实，进入高风险等待态——" +
		"不要静默攔着一扇半开的门等看板间接唤醒。\n" +
		lines
	);
}

export type SwitchMode = "auto" | "adopt" | "clean" | "carry";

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

/** 源会话坐标行（2026-11-17 拍板「无条件附加」）：派遣任务书尾部机械追加，
 *  定位坐标不靠 PM 记性。sessionId/file/turn 字段取不到时如实省略该字段
 *  （降级不抛错）；at 恒在。纯函数，便于单测。 */
export function sourceCoordsLine(
	origin: { sessionId?: string; file?: string },
	turn: number | null,
	at: Date = new Date(),
): string {
	const parts = [
		...(origin.sessionId ? [`sessionId=${origin.sessionId}`] : []),
		...(origin.file ? [`file=${origin.file}`] : []),
		...(turn != null && Number.isFinite(turn) ? [`turn=${turn}`] : []),
		`at=${at.toISOString()}`,
	];
	return `[源会话坐标·机械附] ${parts.join(" ")}`;
}

/** Full kickoff message injected into the target session. */
export function buildKickoff(body: string, contract: string, stateLine = ""): string {
	const head = stateLine ? `${stateLine}\n\n` : "";
	return `${head}${body}\n\n${contract}`;
}

/* ------------------------------------------------------------------ */
/* Handoff (Phase 8, §2.6) templates                                  */
/* ------------------------------------------------------------------ */

/** 交接简报的来源标注（区别于 [steer from dispatcher]：接管期间时间线里
 *  机器注入可辨识；注入本身即一轮 turn 起点）。 */
export function handoffMarker(originProject: string): string {
	return `[handoff from dispatcher ${originProject}]`;
}

/** 交接简报骨架：机械部分零 LLM（registry/board 台账 + 最后回复摘要），
 *  User notes 由发起者补（用户经 /handoff 确认时可编辑，模型经 tab_handoff
 *  时由模型写 userNotes 参数）。 */
export function buildHandoffBrief(facts: {
	originProject: string;
	label: string;
	project: string;
	branch?: string;
	board?: { status: string; outcome?: string; openItems?: string; lastAt?: string };
	lastReply?: string;
	userNotes?: string;
}): string {
	const lines: string[] = [
		`Handoff from ${facts.originProject}: the user is switching to this tab and will drive it directly.`,
		`Tab: ${facts.label} (${facts.project}${facts.branch ? `, branch/worktree: ${facts.branch}` : ""}).`,
	];
	if (facts.board) {
		const parts = [`status ${facts.board.status}`];
		if (facts.board.outcome) parts.push(`last outcome: ${facts.board.outcome}`);
		if (facts.board.openItems) parts.push(`open items: ${facts.board.openItems}`);
		lines.push(`Ledger: ${parts.join(" · ")}${facts.board.lastAt ? ` (as of ${facts.board.lastAt})` : ""}.`);
	} else {
		lines.push("Ledger: no board record for this tab (recently spawned or not dispatched).");
	}
	if (facts.lastReply?.trim()) {
		lines.push(`Where it left off (last reply):\n${facts.lastReply.trim()}`);
	}
	lines.push(
		facts.userNotes?.trim()
			? `User notes for this task:\n${facts.userNotes.trim()}`
			: "User notes: none given — ask the user directly if context is missing.",
	);
	lines.push(
		"You are now in the foreground: the user is talking to you, not to the dispatcher. Delivery stays mechanical (settle 自动投递): end-of-turn replies are mailed to the dispatcher with a kind marker line as usual.",
	);
	return lines.join("\n\n");
}

/** 切回回执头部：机械生成的增量摘要（tab_history sinceTurn+1 起读），
 *  不依赖 tab 自述。正文由 index.ts 用 renderHistory 压缩生成。 */
export function buildReceiptHeader(record: {
	label: string;
	project: string;
	sinceStep: number;
	at: string;
	turns: number;
}): string {
	return `[handoff receipt] ${record.label} (${record.project}) — handed over at ${record.at} (sinceStep ${record.sinceStep}); ${record.turns} step(s) since then:`;
}

export const TAB_HANDOFF_DESCRIPTION = `Switch the foreground to a managed background tab with a handoff brief: mechanically build the brief from ledger state (tab goal/status, last reply) plus your userNotes (recent user preferences/constraints relevant to this task — minimal, only what the tab lacks), inject it into the tab over its ctl socket with a [handoff from dispatcher] marker, record the sinceStep checkpoint, then swap tmux window slots so the user faces the tab. Afterwards the user is driving that tab directly. When they come back, /handoff back (or /handoff with no argument) in the origin mechanically generates a receipt from the tab's history since the checkpoint.`;

/* ------------------------------------------------------------------ */
/* Tool registration copy (English, final per DESIGN-v2.md §5)        */
/* ------------------------------------------------------------------ */

export const LIST_SESSIONS_DESCRIPTION = `List persisted sessions of a project directory. Returns sessionId, name (if set), first-message excerpt, message count, and last-modified time. Use this before tab_spawn with mode "adopt" to find the session that matches the task you were asked to continue.`;

export const LIST_TABS_DESCRIPTION = `List the live background tabs managed by this extension. Returns window id, label, project, whether it was dispatched with a report contract, and when it was created. Read-only; use tab_close to close a tab when you own the disposition decision.`;

export const TAB_SPAWN_DESCRIPTION = `Spawn a new background tab for the target project — an independent pi process in its own tmux window with the target project's context loaded natively. Lifecycle and delivery are split (§2.1): this tool creates the window/session and registers the parent→child breadcrumb, then hands the task brief to the same generic downlink queue used by tab_message — nothing is pasted. Spawning is NOT switching your current session — this session continues undisturbed, and focus changes only via /tabs (for resuming a session without a task, use tab_reopen instead). Use tab_message to append a task to an already-existing tab without re-dispatching.

When NOT to spawn: for quick read-only or one-off operations in another directory, use absolute paths with your existing tools instead. Spawn only when the task belongs in the target project's context and is worth a separate session.

Modes:
- clean: create a new session in the target project (briefing required). For a new task unrelated to the current conversation.
- adopt: resume an existing session in the target project (sessionId required). For continuing that project's previous task.
- carry: fork the full current conversation into a new session in the target project. Expensive; only when explicitly requested or when the current discussion must carry over (e.g. research → implementation).
- auto: adopt if sessionId is given, otherwise clean.

The tab receives only a minimal task brief (补录十三): it works the task. Delivery is mechanical (通信架构 v2): at every turn end the tab's extension mails its final reply to this session and it is rendered directly to you-as-user as a card (origin context untouched until the user's next message lazily injects it). Envelopes carry a kind (结论/提问/中间叙述, unmarked = 结论). To ask the user for missing facts, end your turn with the question as your final message marked "kind: 提问" — their answer comes back as a [steer from dispatcher] message. return_project and ask_user are retired; do not call them.
The contract is a default, not a cage: if the newest user instruction or your findings make stopping early wrong, keep working and narrate with kind: 中间叙述 deliveries.

kickoff/briefing: relay the user's instruction (in the user's language) plus any context from this conversation that the target session lacks. briefing must be self-contained: goal, constraints, file paths, definition of done.

Same-repo concurrency (guard 20): if another live tab already holds the target repo, the spawn is rejected unless you pass branch="<branch-or-worktree declaration>" stating the isolation; prefer spawning a branch/worktree path instead.

Manager-only dispatch (补录五十四): a worker dispatch (with briefing/kickoff) to a project that has ANY live role is rejected — route the task through that project's manager (route / tab_message) instead. Exemptions: role:"pm" role creation, or the project has no live role at all.

Explicit PM-role creation (role:"pm", 2026-11-18): clean spawn WITHOUT a task book that records role:"pm" — the way to create/replace a project's project-manager role on the user's behalf. If the project already has a live PM role, it is demoted to worker (role:"worker") in the same action; one project holds one PM role. Cannot be combined with a task book (briefing/kickoff).

Multiple tabs may be spawned in parallel within limits; list_tabs shows current ones.`;

/** 补录十四命名决策：v2 收窄后此工具只派生新子 tab，不再"切换"；`switch_project`
 *  保留一个版本作为废弃别名（同 handler，逐参数一致，将移除）。 */
export const SWITCH_PROJECT_DESCRIPTION = `Deprecated alias of tab_spawn (same handler and parameters; will be removed). Use tab_spawn instead. It spawns a new background tab for the target project and registers the parent→child breadcrumb; the task brief travels as a downlink message (not pasted), and spawning is NOT switching your current session — focus changes via /tabs.`;

export const TAB_STEER_DESCRIPTION = `Steer a managed background tab mid-run over its ctl socket: inject a message the tab's agent sees in its current turn (like interrupting a colleague with a correction). NOTE: when the tab is mid tool call, the injection lands only after that call ends — the receipt tells you which state applied (injected vs queued, based on the tab's activity snapshot), so do not treat a delayed injection or missing session-file traces as delivery failure. The message is prefixed with a [steer from dispatcher] source marker so humans and models can tell machine instructions from human input. Only works on managed tabs (dispatched, or manually-opened windows the user attached via /attach); if the tab's control plane is unreachable, report that honestly instead of retrying blindly.`;

export const TAB_MESSAGE_DESCRIPTION = `Send a downlink message to an existing managed tab without re-dispatching it (COMM-ARCH-V2 §2.1): the message joins the same durable downlink queue the spawn task book uses, addressed to the tab's session id — the tab's extension picks it up immediately (session_start claim or ~3s poll) and injects it as a user message. Use this to append a follow-up task to an idle tab, or to hand a message to a running tab without interrupting its current turn (that is tab_steer's job). The message is prefixed with [downlink from dispatcher] (task books are injected verbatim). Per §8-9 the message is also rendered to the user as a card so the user sees every window-to-window instruction; the origin context only keeps the one-line envelope header. Only works on managed tabs (dispatched, or user-attached via /attach).`;

export const TAB_ABORT_DESCRIPTION = `Abort a managed background tab's current run over its ctl socket: stop the in-flight turn and clear queued messages. The process and window stay alive — the user can still switch to it and continue talking (abort is not close; use tab_close when the tab should actually be closed). Only works on managed tabs (dispatched, or user-attached via /attach).`;

export const TAB_REOPEN_DESCRIPTION = `Reopen a persisted session in a new background tab WITHOUT injecting any message (DESIGN 补录六): the window is staged for the user to browse/continue at their own pace — the agent sits at the initial prompt. Distinct from adopt: adopt resumes with a task (kickoff required); reopen is zero-message. Spawn uses pi --session <file> (resume semantics for an existing file). Params: sessionId (from list_sessions, id or absolute .jsonl path) + path (project directory). The tab is always registered (visible to supervision) with creator = this origin — closable by it — but carries NO report contract. Refuses sessions already held by a live tab (one pi process per session file).`;

export const TAB_REMODEL_DESCRIPTION = `Switch a live managed background tab's model at runtime over its ctl socket (DESIGN 补录五：tab 存活但模型供应商异常——额度耗尽/限流/服务抖动——时原地换家继续跑，不丢 tab 会话记忆）。The tab extension resolves the name against its own model catalog and calls pi's setModel (current session only; new-session default untouched). Accepts "id", "provider/id", or "name:thinking-level". Returns false-style errors honestly: unknown model name or provider without configured auth. Complements tab_spawn's model parameter (which pins the model before spawn).`;

export const TAB_COMPACT_DESCRIPTION = `Remotely compact a live managed background tab's context over its ctl socket (遥控压缩，2026-11-22 拍板单): the tab runs its own /unified pipeline — unified interception flag + ctx.compact — so the post-compaction context is the native /compact-style structured summary (same kernel as /compact) plus the live tab board appendix. HARD GATES: the tab refuses (E_BUSY) while mid-run — a manual compaction aborts the running turn and it will NOT resume, so never compact a running worker; concurrent compaction is refused (E_COMPACTING). The receipt reports only tokensBefore/estimatedTokensAfter/summaryLen/unified-flag. First version exposes no customInstructions.`;

export const TAB_CLOSE_DESCRIPTION = `Close a managed background tab's tmux window from the origin side (disposition surface, DESIGN-final 开放设计项 2026-11-08 拍板). Two grades: normal close (default) for tabs that are done — already reported or confirmed idle (graceful /quit); and force close (force: true) which kills the window even mid-run (session files are append-only, so nothing already written is lost). Every close is audited into the ledger (who, why, when) — reason is required. Hard limits: never the user's current foreground window, never your own window, never a tab your session did not create (close rights follow the creator fact: tabs created by you — spawn or reopen — are closable; user-created and unknown-creator tabs are protected, use /tabs for those). If a force-closed tab had unfinished work, it is recorded as an open item in the ledger for re-dispatch.`;

export const ASK_USER_DESCRIPTION = `Retired (补录十三 通信架构 v2): questions and conclusions share the same delivery pipeline. To ask the user, end your turn with the question as your final message, marked with a final line "kind: 提问" — it is delivered directly to the user as a card, and their answer comes back as a [steer from dispatcher] message. This tool remains only for schema compatibility during the transition and does nothing.`;

export const RETURN_PROJECT_DESCRIPTION = `Retired (U1 pull-mode copy): workers have no sending permission - the deliverable is the branch commit + push, and the manager pulls via tab_history(label) / reads the branch. End the turn normally after pushing; that IS the delivery. This tool remains only for schema compatibility and does nothing.`;
