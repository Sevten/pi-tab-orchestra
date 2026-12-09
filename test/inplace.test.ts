/**
 * Tests for in-place switch helpers (pure fs logic on temp dirs).
 */

import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeSessionDir, migrateSessionFile, validateSwitchInput } from "../infra/inplace.ts";

function makeFakeSessionsRoot(): { root: string; oldProject: string; sessionFile: string } {
	const root = mkdtempSync(join(tmpdir(), "switcher-inplace-"));
	const oldProject = mkdtempSync(join(tmpdir(), "switcher-oldproj-"));
	const oldDir = join(root, encodeSessionDir(oldProject));
	mkdirSync(oldDir, { recursive: true });
	const sessionFile = join(oldDir, "2026-01-01T00-00-00Z_test.jsonl");
	writeFileSync(
		sessionFile,
		JSON.stringify({ type: "session", id: "test", cwd: oldProject }) + "\n",
	);
	return { root, oldProject, sessionFile };
}

test("encodeSessionDir matches pi's storage layout", () => {
	assert.equal(encodeSessionDir("/opt/workspace/foo"), "--opt-workspace-foo--");
	assert.equal(encodeSessionDir("/a:b/c"), "--a-b-c--");
});

test("migrateSessionFile moves the file and rewrites header cwd", () => {
	const { root, sessionFile } = makeFakeSessionsRoot();
	const target = mkdtempSync(join(tmpdir(), "switcher-newproj-"));
	const result = migrateSessionFile(sessionFile, target);
	assert.ok(result.ok, JSON.stringify(result));
	const header = JSON.parse(readFileSync(result.newPath, "utf8").split("\n")[0]);
	assert.equal(header.cwd, target);
	assert.ok(existsSync(result.newPath));
	assert.ok(!existsSync(sessionFile));
	assert.ok(result.newPath.startsWith(root));
	rmSync(root, { recursive: true, force: true });
});

test("migrateSessionFile rejects a session file outside a project session dir", () => {
	const loose = mkdtempSync(join(tmpdir(), "switcher-loose-"));
	const f = join(loose, "x.jsonl");
	writeFileSync(f, JSON.stringify({ type: "session", id: "x", cwd: loose }) + "\n");
	const target = mkdtempSync(join(tmpdir(), "switcher-tgt-"));
	const result = migrateSessionFile(f, target);
	assert.equal(result.ok, false);
	rmSync(loose, { recursive: true, force: true });
	rmSync(target, { recursive: true, force: true });
});

test("validateSwitchInput guards relative paths and ephemeral sessions", () => {
	assert.ok(validateSwitchInput("relative/path", "/tmp/x.jsonl")?.ok === false);
	assert.ok(validateSwitchInput("/abs", undefined)?.ok === false);
	assert.equal(validateSwitchInput("/abs", "/tmp/x.jsonl"), undefined);
});
