/**
 * Batch session migration: move session files from one or more legacy
 * session directories into a target project's session directory, rewriting
 * header cwd and parentSession links. Pure fs logic on top of the same
 * storage-layout primitives used by the in-place switch (inplace.ts).
 *
 * Safety rules (hard-won, see pi-session-move skill history):
 * - Never rename files (basename preserved; it encodes creation time + id).
 * - Only the first line of a .jsonl is ever rewritten; non-session headers
 *   are skipped with a warning.
 * - The live session file is NEVER moved (moving it races with the harness
 *   appending the current turn's records and loses the tool result). If it
 *   already lives in the target dir, its header is fixed in place as the
 *   last operation — session writes are path-based per-event appends, so a
 *   read-modify-write of line 0 between events is safe.
 * - Idempotent: files already in the target dir are only header-fixed;
 *   repeated calls are no-ops.
 */

import {
	readdirSync,
	mkdirSync,
	renameSync,
	readFileSync,
	writeFileSync,
	realpathSync,
	existsSync,
	rmdirSync,
} from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { encodeSessionDir } from "../infra/inplace.ts";

export interface MigrateReport {
	target: string;
	targetDir: string;
	sources: string[];
	moved: string[];
	headersFixed: string[];
	parentsRewritten: number;
	activeFile: { action: "header-fixed" | "left-in-place" | "none"; note: string };
	removedEmptyDirs: string[];
	warnings: string[];
	dryRun: boolean;
}

export interface MigrateOptions {
	targetProject: string;
	/** Project paths or literal encoded dir names ("--…--"). */
	sources: string[];
	sessionsRoot: string;
	/** This process's live session file, if persisted. */
	activeSessionFile?: string;
	/** Single-session mode: only this basename is considered. */
	onlyFile?: string;
	dryRun?: boolean;
}

/** Storage root for this process: parent of the active session's dir, else default. */
export function sessionsRootFor(sessionFile: string): string {
	if (sessionFile) return dirname(dirname(sessionFile));
	return join(homedir(), ".pi/agent/sessions");
}

/** Accept a project path (realpath + encode) or a literal encoded dir name. */
export function resolveSourceDir(entry: string, sessionsRoot: string): string | null {
	const dir =
		entry.startsWith("--") && entry.endsWith("--")
			? join(sessionsRoot, entry)
			: join(sessionsRoot, encodeSessionDir(realpathSync(entry)));
	return existsSync(dir) ? dir : null;
}

function readSessionHeader(file: string): { cwd?: string; parentSession?: string } | null {
	try {
		const first = readFileSync(file, "utf8").split("\n")[0];
		const header = JSON.parse(first) as { type?: string; cwd?: string; parentSession?: string };
		return header.type === "session" ? header : null;
	} catch {
		return null;
	}
}

/** Rewrite line 0 in place with a patched header. Returns true if changed. */
function writeSessionHeader(file: string, header: Record<string, unknown>): boolean {
	const lines = readFileSync(file, "utf8").split("\n");
	lines[0] = JSON.stringify(header);
	writeFileSync(file, lines.join("\n"));
	return true;
}

/** Patch header cwd + parentSession dir segments; returns parent rewrites done. */
function patchHeader(
	file: string,
	targetReal: string,
	dirReplacements: [string, string][],
): { changed: boolean; parentsRewritten: number } {
	const header = readSessionHeader(file);
	if (!header) return { changed: false, parentsRewritten: 0 };
	let changed = false;
	let parentsRewritten = 0;
	if (header.cwd && header.cwd !== targetReal) {
		header.cwd = targetReal;
		changed = true;
	}
	if (header.parentSession) {
		let ps = header.parentSession;
		for (const [from, to] of dirReplacements) {
			if (ps.includes(from)) {
				ps = ps.replaceAll(from, to);
				changed = true;
				parentsRewritten += 1;
			}
		}
		header.parentSession = ps;
	}
	if (changed) writeSessionHeader(file, header as Record<string, unknown>);
	return { changed, parentsRewritten };
}

/** Self-check after touching the live session file. Throws on corruption. */
export function verifySessionFileIntact(file: string): void {
	const lines = readFileSync(file, "utf8").split("\n");
	JSON.parse(lines[0]);
	const last = lines.filter((l) => l.trim() !== "").pop();
	if (last) JSON.parse(last);
}

export function migrateSessions(opts: MigrateOptions): MigrateReport {
	const targetReal = realpathSync(opts.targetProject);
	const sessionsRoot = opts.sessionsRoot;
	const targetDir = join(sessionsRoot, encodeSessionDir(targetReal));
	const report: MigrateReport = {
		target: targetReal,
		targetDir,
		sources: [],
		moved: [],
		headersFixed: [],
		parentsRewritten: 0,
		activeFile: { action: "none", note: "" },
		removedEmptyDirs: [],
		warnings: [],
		dryRun: opts.dryRun === true,
	};

	// Resolve source dirs.
	const sourceDirs: string[] = [];
	for (const entry of opts.sources) {
		const dir = resolveSourceDir(entry, sessionsRoot);
		if (!dir) {
			report.warnings.push(`source dir not found for "${entry}", skipped`);
			continue;
		}
		if (dir === targetDir) {
			report.warnings.push(`source "${entry}" is the target dir, skipped`);
			continue;
		}
		sourceDirs.push(dir);
	}
	report.sources = sourceDirs.map((d) => basename(d));

	// Live session file classification.
	const activeFile = opts.activeSessionFile ?? "";
	const activeDir = activeFile ? dirname(activeFile) : "";
	const activeInTarget = activeFile !== "" && activeDir === targetDir;
	const activeInSource = activeFile !== "" && sourceDirs.includes(activeDir);

	// Collect candidate files (never the live file).
	const dirReplacements: [string, string][] = sourceDirs.map((d) => [d + "/", targetDir + "/"]);
	const candidates: string[] = [];
	for (const dir of sourceDirs) {
		const names = readdirSync(dir).filter(
			(f) => f.endsWith(".jsonl") && join(dir, f) !== activeFile,
		);
		for (const name of names) {
			if (opts.onlyFile && name !== opts.onlyFile) continue;
			candidates.push(join(dir, name));
		}
	}
	// Single-session mode with no source: locate by basename across the root.
	if (opts.onlyFile && candidates.length === 0) {
		for (const entry of readdirSync(sessionsRoot)) {
			const dir = join(sessionsRoot, entry);
			const hit = join(dir, opts.onlyFile);
			if (entry.startsWith("--") && entry.endsWith("--") && existsSync(hit)) {
				if (hit !== activeFile && dir !== targetDir) candidates.push(hit);
			}
		}
	}

	// Fork-chain precheck: every parentSession should land in the migrated set
	// or already live in the target dir.
	const candidateNames = new Set(candidates.map((f) => basename(f)));
	for (const file of candidates) {
		const header = readSessionHeader(file);
		if (!header?.parentSession) continue;
		const parentPath = header.parentSession;
		const parentName = basename(parentPath);
		if (candidateNames.has(parentName)) continue;
		if (dirname(parentPath) === targetDir && existsSync(parentPath)) continue;
		const parentDir = dirname(parentPath);
		if (existsSync(parentPath)) {
			report.warnings.push(
				`fork parent of ${basename(file)} lives outside migration set (${parentDir}) — migrate that source too or the link stays stale`,
			);
		} else {
			report.warnings.push(`fork parent of ${basename(file)} is missing: ${parentPath}`);
		}
	}

	if (report.dryRun) {
		report.moved = candidates.map((f) => basename(f));
		report.activeFile = activeInSource
			? {
					action: "left-in-place",
					note: "live session file stays; finish with /switch-here or re-run after the session ends",
				}
			: activeInTarget
				? { action: "header-fixed", note: "live file already in target dir; header would be fixed in place" }
				: { action: "none", note: "" };
		return report;
	}

	// Ensure target dir exists.
	mkdirSync(targetDir, { recursive: true });

	for (const file of candidates) {
		const header = readSessionHeader(file);
		if (!header) {
			report.warnings.push(`not a session file, skipped: ${basename(file)}`);
			continue;
		}
		const { changed, parentsRewritten } = patchHeader(file, targetReal, dirReplacements);
		report.parentsRewritten += parentsRewritten;
		if (changed) report.headersFixed.push(basename(file));
		const dest = join(targetDir, basename(file));
		if (dirname(file) !== targetDir) {
			renameSync(file, dest);
			report.moved.push(basename(file));
		}
	}

	// Live file already in target: fix its header in place, as the last write.
	if (activeInTarget) {
		const { changed } = patchHeader(activeFile, targetReal, dirReplacements);
		if (changed) report.headersFixed.push(basename(activeFile));
		verifySessionFileIntact(activeFile);
		report.activeFile = {
			action: "header-fixed",
			note: "live session file header fixed in place and verified intact",
		};
	} else if (activeInSource) {
		report.activeFile = {
			action: "left-in-place",
			note: "live session file left in its source dir; finish with /switch-here or move it after the session ends",
		};
	}

	// Clean up emptied source dirs.
	for (const dir of sourceDirs) {
		const remaining = readdirSync(dir);
		const leftover = remaining.filter((f) => f !== basename(activeFile));
		if (leftover.length === 0 && remaining.length <= 1) {
			try {
				rmdirSync(dir);
				report.removedEmptyDirs.push(basename(dir));
			} catch {
				/* non-empty or raced with harness dir re-creation; harmless */
			}
		} else if (leftover.length > 0) {
			report.warnings.push(`${leftover.length} file(s) left in ${basename(dir)}`);
		}
	}

	return report;
}

/** Find a session file by sessionId across all session dirs in the root. */
export function locateSessionFile(sessionId: string, sessionsRoot: string): string | null {
	for (const entry of readdirSync(sessionsRoot)) {
		if (!(entry.startsWith("--") && entry.endsWith("--"))) continue;
		for (const name of readdirSync(join(sessionsRoot, entry))) {
			if (name.endsWith(`_${sessionId}.jsonl`)) return join(sessionsRoot, entry, name);
		}
	}
	return null;
}

/** Format a report as compact text for a tool result. */
export function formatReport(r: MigrateReport): string {
	const lines: string[] = [];
	lines.push(`${r.dryRun ? "DRY RUN" : "Migration complete"} → ${r.target}`);
	lines.push(`sources: ${r.sources.length ? r.sources.join(", ") : "(none)"}`);
	lines.push(`files ${r.dryRun ? "to move" : "moved"}: ${r.moved.length}`);
	lines.push(`headers fixed: ${r.headersFixed.length} (parentSession links rewritten: ${r.parentsRewritten})`);
	if (r.activeFile.note) lines.push(`active session: ${r.activeFile.action} — ${r.activeFile.note}`);
	if (r.removedEmptyDirs.length) lines.push(`removed empty dirs: ${r.removedEmptyDirs.join(", ")}`);
	for (const w of r.warnings) lines.push(`warning: ${w}`);
	return lines.join("\n");
}
