/**
 * Kickoff delivery via mailbox self-pickup (DESIGN-final §7 B1, unified path).
 *
 * Every dispatch (return or stay contract) mails the kickoff instead of
 * blocking the origin's turn on readiness: spawn → mail → return in
 * milliseconds. The tab-side extension claims the mail at session_start and
 * injects it as the session's first message.
 *
 * A background watcher covers the cases where nobody claims the mail:
 *   claimed                     → done (silent success)
 *   window died                 → honest failure notification
 *   timeout + screen ready      → legacy paste fallback (old extension),
 *                                 then discard the mail
 *   timeout + dialog on screen  → ask the user to look (trust prompt)
 *   timeout + still shell/blank → ask the user to look
 *
 * The watcher runs in the extension's event loop — it never occupies an
 * origin turn; notifications travel as followUp.
 */

import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { emitEvent } from "../core/events.ts";

export const KICKOFF_ENV_VAR = "PI_TAB_ORCHESTRA_KICKOFF";

export interface KickoffEnv {
	nonce: string;
	mailbox: string;
}

export function buildKickoffEnv(
	mailbox: string,
	nonce = randomBytes(8).toString("hex"),
): { env: KickoffEnv; nonce: string } {
	return { env: { nonce, mailbox }, nonce };
}

export function parseKickoffEnv(raw: string | undefined): KickoffEnv | null {
	if (!raw) return null;
	try {
		const p = JSON.parse(raw) as KickoffEnv;
		if (p?.nonce && p?.mailbox) return p;
	} catch {
		// malformed: treat as absent
	}
	return null;
}

/* ------------------------------------------------------------------ */
/* Mail files                                                          */
/* ------------------------------------------------------------------ */

/**
 * Kickoff mails are `kick-<nonce>.json` in the mailbox dir. The `kick-`
 * prefix can never collide with origin-addressed report mails (those are
 * `<sessionId>-<ts>-<hex>.json` and session ids are hex without dashes).
 */
export interface KickoffMail {
	nonce: string;
	label: string;
	message: string;
	at: string;
}

function kickoffMailPath(dir: string, nonce: string): string {
	return join(dir, `kick-${nonce.replace(/[^A-Za-z0-9._-]+/g, "_")}.json`);
}

export function writeKickoffMail(dir: string, mail: KickoffMail): void {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(kickoffMailPath(dir, mail.nonce), JSON.stringify(mail, null, "\t"));
}

/** Tab side: claim = read + delete — the message is delivered exactly once. */
export function claimKickoffMail(dir: string, nonce: string): string | null {
	const path = kickoffMailPath(dir, nonce);
	try {
		const mail = JSON.parse(readFileSync(path, "utf8")) as KickoffMail;
		unlinkSync(path);
		return typeof mail.message === "string" ? mail.message : null;
	} catch {
		return null;
	}
}

export function kickoffMailPending(dir: string, nonce: string): boolean {
	return existsSync(kickoffMailPath(dir, nonce));
}

/** Fallback path only: drop an unclaimed mail after pasting its message. */
export function discardKickoffMail(dir: string, nonce: string): void {
	try {
		unlinkSync(kickoffMailPath(dir, nonce));
	} catch {
		// already gone — idempotent
	}
}

/* ------------------------------------------------------------------ */
/* 残留老化（§5 首验 backlog：watcher 放弃后的 kick 邮件堆积）        */
/* ------------------------------------------------------------------ */

/** kick 邮件老化 TTL env（毫秒）。 */
export const KICK_TTL_ENV_VAR = "PI_TAB_ORCHESTRA_KICK_TTL_MS";
/** 默认 24h：kick 只在派遣后的就绪窗内有效（watcher 超时 90s），24h 后必是残留。 */
export const DEFAULT_KICK_TTL_MS = 24 * 3600 * 1000;

export function resolveKickTtlMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[KICK_TTL_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_KICK_TTL_MS;
}

/**
 * 清理过期 kick 邮件（kick-<nonce>.json，mtime 早于 ttl）。独立于报告邮件的
 * 7 天 TTL：kick 是单次派遣的取件凭证，watcher 放弃/窗口死亡后即成残留；
 * 24h 老化既容忍跨夜排查，又保证有界。返回删除数。
 */
export function cleanStaleKickMails(dir: string, ttlMs: number, now = Date.now()): number {
	if (!existsSync(dir)) return 0;
	let removed = 0;
	for (const name of readdirSync(dir)) {
		if (!name.startsWith("kick-") || !name.endsWith(".json")) continue;
		try {
			if (now - statSync(join(dir, name)).mtimeMs <= ttlMs) continue;
			unlinkSync(join(dir, name));
			removed++;
		} catch {
			// vanished meanwhile
		}
	}
	return removed;
}

/* ------------------------------------------------------------------ */
/* Watcher (origin side, background)                                   */
/* ------------------------------------------------------------------ */

export interface WatcherDeps {
	windowId: string;
	label: string;
	/** 该窗当前 registry 行的 T 号（winid-residue 单 2026-12-04：告警文案身份段；
	 *  缺号/未传 → 只写 label，窗 id 不示人）。 */
	tabId?: string;
	nonce: string;
	mailboxDir: string;
	message: string;
	/** Mail still waiting to be claimed. */
	pending(): boolean;
	/** Drop the unclaimed mail (fallback path). */
	discard(): void;
	windowAlive(): Promise<boolean>;
	probeScreen(): Promise<"ready" | "blocked" | "unknown" | "gone">;
	/** Legacy injection via tmux paste (old extension on the tab side). */
	paste(message: string): Promise<boolean>;
	/** followUp into the origin session. */
	notify(text: string): void;
	timeoutMs?: number;
	intervalMs?: number;
	sleep?: (ms: number) => Promise<void>;
}

export async function watchKickoff(deps: WatcherDeps): Promise<void> {
	const timeout = deps.timeoutMs ?? 90_000;
	const interval = deps.intervalMs ?? 15_000;
	const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
	const start = Date.now();

	// 软链消失单（2026-11-18，方向③）：fallback 只走 followUp 通知，零持久化——
	// 「tab 没自取 kickoff」是「新 tab 加载不到扩展」的唯一机器可读信号（典型根因：
	// 用户级软链被删）。fire-and-forget 写 system(subtype=kickoff-fallback) 事件，
	// 失败不响主流程（degraded 面 coverage）。
	const recordFallback = (subtype: string, detail: string) => {
		try {
			emitEvent({
				type: "system",
				subtype,
				tab: deps.label,
				by: "kickoff-watcher",
				detail,
			}, { text: detail });
		} catch {
			/* 事件面不可用：通知面仍走（不静默的底线在 notify） */
		}
	};

	// winid-residue 单（2026-12-04）：告警身份段 = T 号（无号只写 label）——这批文案
	// 会进 origin 模型上下文（followUp 注入），模型据此学寻址；窗 id 不再进入文案。
	const who = typeof deps.tabId === "string" && /^T\d+$/.test(deps.tabId)
		? `${deps.label} (${deps.tabId})`
		: deps.label;
	const died = () => {
		// 窗口已死：取件凭证永远无人认领，立即清掉（不再等 TTL 老化）。
		deps.discard();
		return deps.notify(
			`[kickoff] tab ${who} died before taking its kickoff; the task never started.`,
		);
	};

	while (true) {
		if (!deps.pending()) return; // claimed — silent success
		if (!(await deps.windowAlive())) return died();
		if (Date.now() - start >= timeout) break;
		await sleep(interval);
	}

	if (!deps.pending()) return; // claimed during the final probe race
	if (!(await deps.windowAlive())) return died();

	const screen = await deps.probeScreen();
	if (screen === "gone") return died();

	if (screen === "ready") {
		const ok = await deps.paste(deps.message);
		if (ok) {
			deps.discard();
			recordFallback(
				"kickoff-fallback",
				`tab ${who} did not self-pick its kickoff (likely old/missing extension on the tab side) — briefing pasted as fallback`,
			);
			deps.notify(
				`[kickoff] tab ${who} did not self-pick its kickoff (old extension?) — the briefing was pasted as a fallback; it is working now.`,
			);
		} else {
			recordFallback(
				"kickoff-fallback-failed",
				`tab ${who} did not self-pick and the fallback paste failed — manual attention required`,
			);
			deps.notify(
				`[kickoff] tab ${who} did not self-pick and the fallback paste failed — open it via /tabs and type the task manually.`,
			);
		}
		return;
	}

	if (screen === "blocked") {
		deps.notify(
			`[kickoff] tab ${who} appears stuck on a dialog (trust prompt?) — clear it via /tabs; if the task never starts, re-dispatch or type it manually.`,
		);
		return;
	}

	deps.notify(
		`[kickoff] tab ${who} has not become ready ${Math.round(timeout / 1000)}s after dispatch — take a look via /tabs; re-dispatch if it never starts.`,
	);
}
