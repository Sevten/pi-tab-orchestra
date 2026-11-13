/**
 * In-place project switch: migrate the current session file to another
 * project's session directory, rewrite its header cwd, then switch to it
 * within this process (no new tab, no restart). See the pi runtime's
 * switchSession(): services are rebuilt against the session header cwd.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/** Encode a project path into its session storage directory name. */
export function encodeSessionDir(projectRealPath: string): string {
	return (
		"--" +
		projectRealPath.replace(/^\//, "").replaceAll("/", "-").replaceAll(":", "-") +
		"--"
	);
}

/** Rewrite only the session header's cwd (first line) in place. */
export function rewriteHeaderCwd(sessionFile: string, newCwd: string): void {
	const lines = readFileSync(sessionFile, "utf8").split("\n");
	const header = JSON.parse(lines[0]) as { type?: string; cwd?: string };
	if (header.type !== "session") {
		throw new Error(`not a session file: ${sessionFile}`);
	}
	header.cwd = newCwd;
	lines[0] = JSON.stringify(header);
	writeFileSync(sessionFile, lines.join("\n"));
}

export interface MigrateResult {
	ok: true;
	newPath: string;
} 
export interface MigrateFailure {
	ok: false;
	error: string;
}

/** Move the session file into the target project's session dir, header fixed.
 * Storage root is derived from the current file's location (…/sessions/<encoded-old>/),
 * so custom sessionDir settings keep working. */
export function migrateSessionFile(
	sessionFile: string,
	targetProjectPath: string,
): MigrateResult | MigrateFailure {
	try {
		const targetReal = realpathSync(targetProjectPath);
		const oldDir = dirname(sessionFile);
		const base = oldDir.split("/").pop() ?? "";
		if (!(base.startsWith("--") && base.endsWith("--"))) {
			return { ok: false, error: `not a project session dir: ${oldDir}` };
		}
		const sessionsRoot = dirname(oldDir);
		const newDir = join(sessionsRoot, encodeSessionDir(targetReal));
		mkdirSync(newDir, { recursive: true });
		const newPath = join(newDir, sessionFile.split("/").pop() ?? "");
		rewriteHeaderCwd(sessionFile, targetReal);
		renameSync(sessionFile, newPath);
		return { ok: true, newPath };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/** Pure validation shared by the command handler and tests. */
export function validateSwitchInput(
	targetPath: string,
	sessionFile: string | undefined,
): MigrateFailure | undefined {
	if (!targetPath || !targetPath.startsWith("/")) {
		return { ok: false, error: "target project path must be absolute" };
	}
	if (!sessionFile) {
		return {
			ok: false,
			error: "current session is not persisted (ephemeral); nothing to migrate",
		};
	}
	return undefined;
}
