/**
 * Tests for batch session migration (pure fs logic on temp dirs).
 */

import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join, basename } from "node:path";
import { tmpdir, homedir } from "node:os";
import { encodeSessionDir } from "../infra/inplace.ts";
import {
	formatReport,
	locateSessionFile,
	migrateSessions,
	sessionsRootFor,
	verifySessionFileIntact,
} from "../infra/migrate.ts";

function sessionJsonl(id: string, cwd: string, parent?: string): string {
	return (
		JSON.stringify({ type: "session", version: 3, id, cwd, ...(parent ? { parentSession: parent } : {}) }) +
		"\n" +
		JSON.stringify({ type: "message", id: "m1" }) +
		"\n"
	);
}

function makeFixture() {
	const root = mkdtempSync(join(tmpdir(), "switcher-migrate-"));
	const oldProject = mkdtempSync(join(tmpdir(), "switcher-oldproj-"));
	const otherProject = mkdtempSync(join(tmpdir(), "switcher-otherproj-"));
	const targetProject = mkdtempSync(join(tmpdir(), "switcher-targetproj-"));
	const oldDir = join(root, encodeSessionDir(oldProject));
	const otherDir = join(root, encodeSessionDir(otherProject));
	const targetDir = join(root, encodeSessionDir(targetProject));
	mkdirSync(oldDir, { recursive: true });
	mkdirSync(otherDir, { recursive: true });
	writeFileSync(join(oldDir, "2026-01-01T00-00-00Z_a.jsonl"), sessionJsonl("a", oldProject));
	writeFileSync(
		join(oldDir, "2026-01-02T00-00-00Z_b.jsonl"),
		sessionJsonl("b", oldProject, join(oldDir, "2026-01-01T00-00-00Z_a.jsonl")),
	);
	writeFileSync(join(otherDir, "2026-01-03T00-00-00Z_c.jsonl"), sessionJsonl("c", otherProject));
	return { root, oldProject, otherProject, oldDir, otherDir, targetProject, targetDir };
}

function cleanup(root: string) {
	rmSync(root, { recursive: true, force: true });
}

test("sessionsRootFor derives root from a session file path", () => {
	assert.equal(
		sessionsRootFor("/home/u/.pi/agent/sessions/--opt-workspace-x--/2026-01-01T00-00-00Z_a.jsonl"),
		"/home/u/.pi/agent/sessions",
	);
	assert.equal(sessionsRootFor(""), join(homedir(), ".pi/agent/sessions"));
});

test("batch migration moves files, fixes headers and parentSession links", () => {
	const fx = makeFixture();
	const report = migrateSessions({
		targetProject: fx.targetProject,
		sources: [fx.oldProject],
		sessionsRoot: fx.root,
	});
	assert.equal(report.moved.length, 2, formatReport(report));
	const a = JSON.parse(readFileSync(join(fx.targetDir, "2026-01-01T00-00-00Z_a.jsonl"), "utf8").split("\n")[0]);
	assert.equal(a.cwd, fx.targetProject);
	const b = JSON.parse(readFileSync(join(fx.targetDir, "2026-01-02T00-00-00Z_b.jsonl"), "utf8").split("\n")[0]);
	assert.equal(b.parentSession, join(fx.targetDir, "2026-01-01T00-00-00Z_a.jsonl"));
	assert.ok(existsSync(join(fx.targetDir, "2026-01-01T00-00-00Z_a.jsonl")));
	assert.ok(!existsSync(join(fx.oldDir, "2026-01-01T00-00-00Z_a.jsonl")));
	assert.ok(report.removedEmptyDirs.includes(basename(fx.oldDir)));
	assert.deepEqual(report.warnings, []);
	cleanup(fx.root);
});

test("multiple sources migrate in one call; untouched dirs remain", () => {
	const fx = makeFixture();
	const report = migrateSessions({
		targetProject: fx.targetProject,
		sources: [fx.oldProject, fx.otherProject],
		sessionsRoot: fx.root,
	});
	assert.equal(report.moved.length, 3, formatReport(report));
	assert.ok(existsSync(join(fx.targetDir, "2026-01-03T00-00-00Z_c.jsonl")));
	cleanup(fx.root);
});

test("live session file in a source dir is left in place, others migrate", () => {
	const fx = makeFixture();
	const liveFile = join(fx.oldDir, "2026-01-04T00-00-00Z_live.jsonl");
	writeFileSync(liveFile, sessionJsonl("live", fx.oldProject));
	const report = migrateSessions({
		targetProject: fx.targetProject,
		sources: [fx.oldProject],
		sessionsRoot: fx.root,
		activeSessionFile: liveFile,
	});
	assert.equal(report.moved.length, 2, formatReport(report));
	assert.equal(report.activeFile.action, "left-in-place");
	assert.ok(existsSync(liveFile));
	const liveHeader = JSON.parse(readFileSync(liveFile, "utf8").split("\n")[0]);
	assert.equal(liveHeader.cwd, fx.oldProject, "live header untouched while in old dir");
	// source dir not removed (still holds the live file)
	assert.ok(existsSync(fx.oldDir));
	cleanup(fx.root);
});

test("live session file already in target dir gets its header fixed in place", () => {
	const fx = makeFixture();
	const targetDir = fx.targetDir;
	mkdirSync(targetDir, { recursive: true });
	const liveFile = join(targetDir, "2026-01-04T00-00-00Z_live.jsonl");
	writeFileSync(liveFile, sessionJsonl("live", fx.oldProject)); // stale header
	const report = migrateSessions({
		targetProject: fx.targetProject,
		sources: [fx.oldProject],
		sessionsRoot: fx.root,
		activeSessionFile: liveFile,
	});
	assert.equal(report.activeFile.action, "header-fixed", formatReport(report));
	const header = JSON.parse(readFileSync(liveFile, "utf8").split("\n")[0]);
	assert.equal(header.cwd, fx.targetProject);
	assert.doesNotThrow(() => verifySessionFileIntact(liveFile));
	cleanup(fx.root);
});

test("dry run changes nothing", () => {
	const fx = makeFixture();
	const report = migrateSessions({
		targetProject: fx.targetProject,
		sources: [fx.oldProject],
		sessionsRoot: fx.root,
		dryRun: true,
	});
	assert.equal(report.moved.length, 2);
	assert.ok(report.dryRun);
	assert.ok(existsSync(join(fx.oldDir, "2026-01-01T00-00-00Z_a.jsonl")));
	assert.ok(!existsSync(fx.targetDir));
	cleanup(fx.root);
});

test("idempotent: second call is a no-op", () => {
	const fx = makeFixture();
	const opts = {
		targetProject: fx.targetProject,
		sources: [fx.oldProject],
		sessionsRoot: fx.root,
	};
	migrateSessions(opts);
	const second = migrateSessions(opts);
	assert.equal(second.moved.length, 0, formatReport(second));
	assert.equal(second.headersFixed.length, 0);
	cleanup(fx.root);
});

test("fork parent outside the migration set produces a warning, not a failure", () => {
	const fx = makeFixture();
	const external = mkdtempSync(join(tmpdir(), "switcher-ext-"));
	const extDir = join(fx.root, encodeSessionDir(external));
	mkdirSync(extDir, { recursive: true });
	writeFileSync(join(extDir, "2026-01-05T00-00-00Z_ext.jsonl"), sessionJsonl("ext", external));
	writeFileSync(
		join(fx.oldDir, "2026-01-06T00-00-00Z_d.jsonl"),
		sessionJsonl("d", fx.oldProject, join(extDir, "2026-01-05T00-00-00Z_ext.jsonl")),
	);
	const report = migrateSessions({
		targetProject: fx.targetProject,
		sources: [fx.oldProject],
		sessionsRoot: fx.root,
	});
	assert.ok(report.warnings.some((w) => w.includes("outside migration set")), formatReport(report));
	cleanup(fx.root);
	cleanup(external);
});

test("single-session mode via onlyFile", () => {
	const fx = makeFixture();
	const report = migrateSessions({
		targetProject: fx.targetProject,
		sources: [fx.oldProject],
		sessionsRoot: fx.root,
		onlyFile: "2026-01-01T00-00-00Z_a.jsonl",
	});
	assert.deepEqual(report.moved, ["2026-01-01T00-00-00Z_a.jsonl"], formatReport(report));
	assert.ok(existsSync(join(fx.oldDir, "2026-01-02T00-00-00Z_b.jsonl")));
	cleanup(fx.root);
});

test("locateSessionFile finds across dirs by id", () => {
	const fx = makeFixture();
	assert.equal(
		basename(locateSessionFile("b", fx.root) ?? ""),
		"2026-01-02T00-00-00Z_b.jsonl",
	);
	assert.equal(locateSessionFile("nope", fx.root), null);
	cleanup(fx.root);
});

test("non-session jsonl is skipped with a warning", () => {
	const fx = makeFixture();
	writeFileSync(join(fx.oldDir, "2026-01-07T00-00-00Z_bad.jsonl"), "not json\n");
	const report = migrateSessions({
		targetProject: fx.targetProject,
		sources: [fx.oldProject],
		sessionsRoot: fx.root,
	});
	assert.ok(report.warnings.some((w) => w.includes("not a session file")), formatReport(report));
	assert.ok(existsSync(join(fx.oldDir, "2026-01-07T00-00-00Z_bad.jsonl")));
	cleanup(fx.root);
});

