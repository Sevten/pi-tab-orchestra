/**
 * Report mailbox (DESIGN-v2.md §4.2/§4.3).
 *
 * A tab's pi cannot hand its report to the origin process directly; it
 * writes a mail file named after the origin session. Every pi process
 * running this extension polls for its own session id and injects mail as
 * a followUp user message (queued until the current turn ends — streaming
 * is never interrupted). Files make delivery durable: if the origin
 * process died, the report is picked up when that session resumes.
 */

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { formatEvidence, type Evidence } from "./evidence.ts";

export const MAILBOX_DIR = join(
	homedir(),
	".pi",
	"agent",
	"pi-project-switcher",
	"mailbox",
);

export interface Mail {
	/** Unique id (also the file basename without .json). */
	id: string;
	/** Session id of the origin — the mailbox "address". */
	originSessionId: string;
	/** Sending tab identification, for the injected prefix line. */
	from: { label: string; project: string };
	report: string;
	at: string;
}

function sanitizeId(id: string): string {
	return id.replace(/[^A-Za-z0-9._-]+/g, "_");
}

/* ------------------------------------------------------------------ */
/* Write (tab side)                                                    */
/* ------------------------------------------------------------------ */

export function writeMail(dir: string, mail: Omit<Mail, "id">, now = Date.now()): Mail {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const id = `${sanitizeId(mail.originSessionId)}-${now}-${randomBytes(4).toString("hex")}`;
	const full: Mail = { ...mail, id };
	writeFileSync(join(dir, `${id}.json`), JSON.stringify(full, null, "\t"));
	return full;
}

/* ------------------------------------------------------------------ */
/* Read / drain (origin side)                                          */
/* ------------------------------------------------------------------ */

export function listMailFor(dir: string, sessionId: string): Mail[] {
	if (!existsSync(dir)) return [];
	const prefix = `${sanitizeId(sessionId)}-`;
	const out: Mail[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as Mail;
			if (parsed && parsed.report && parsed.originSessionId === sessionId) {
				out.push(parsed);
			}
		} catch {
			unlinkSync(join(dir, name)); // unreadable mail: drop rather than block
		}
	}
	return out;
}

export function deleteMail(dir: string, id: string): void {
	try {
		unlinkSync(join(dir, `${id}.json`));
	} catch {
		// already gone — delivery must be idempotent
	}
}

/** Drop mail older than ttl. Called opportunistically during polling. */
export function cleanExpired(dir: string, ttlMs: number, now = Date.now()): number {
	if (!existsSync(dir)) return 0;
	let removed = 0;
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const path = join(dir, name);
		try {
			if (now - statSync(path).mtimeMs > ttlMs) {
				unlinkSync(path);
				removed++;
			}
		} catch {
			// vanished meanwhile
		}
	}
	return removed;
}

/* ------------------------------------------------------------------ */
/* Polling loop (origin side)                                          */
/* ------------------------------------------------------------------ */

export interface PollingOptions {
	dir?: string;
	intervalMs?: number;
	ttlMs?: number;
	/** Current session id; consulted fresh on every tick. */
	getSessionId(): string | undefined;
	onMail(mail: Mail): void;
	/** Injected for tests; defaults to global setInterval. */
	setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
}

export interface PollingHandle {
	stop(): void;
}

export function startPolling(opts: PollingOptions): PollingHandle {
	const dir = opts.dir ?? MAILBOX_DIR;
	const interval = opts.intervalMs ?? 3000;
	const ttl = opts.ttlMs ?? 7 * 24 * 3600 * 1000;
	const setTimer = opts.setTimer ?? setInterval;

	const tick = () => {
		const sessionId = opts.getSessionId();
		if (!sessionId) return;
		try {
			for (const mail of listMailFor(dir, sessionId)) {
				opts.onMail(mail);
				deleteMail(dir, mail.id);
			}
			cleanExpired(dir, ttl);
		} catch {
			// mailbox dir missing / transient error: try again next tick
		}
	};

	const timer = setTimer(tick, interval);
	// Do not keep the pi process alive just for polling.
	timer.unref?.();
	tick(); // immediate first sweep
	return {
		stop() {
			clearInterval(timer);
		},
	};
}

/** Format an injected message from a mail: report narrative + P1 evidence block. */
export function formatReportMessage(mail: Mail): string {
	const evidence =
		mail.evidence === undefined ? "" : `\n\n${formatEvidence(mail.evidence)}`;
	return `[report from tab ${mail.from.label} (${mail.from.project})]\n\n${mail.report}${evidence}`;
}
