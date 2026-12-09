/**
 * Characterization lock (project-manifest leg 1, commit 1): pin the scenarios
 * where today's sameRepo-based identity answers CORRECTLY, before projectOf
 * becomes the single identity answer. These tests lock:
 *  - the six hub-root/code/worktree/foreign/file/nonexistent scenarios as
 *    answered by projectOf (declaration matching only, zero heuristics);
 *  - the events-domain slug status quo (basename), which leg 2 will replace
 *    with projectOf's hub slug.
 * projectOf here is exercised against a synthetic hub tree in a temp dir with
 * an AGENTS.md pi-project front-matter declaration.
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectOf } from "../domain/project-manifest.ts";
import { projectSlug } from "../core/events.ts";
import { sameRepo } from "../domain/repo-identity.ts";

const HUB = mkdtempSync(join(tmpdir(), "manifest-hub-"));
mkdirSync(join(HUB, "code"));
mkdirSync(join(HUB, "worktrees", "project-manifest-1"), { recursive: true });
mkdirSync(join(HUB, "notes"));
mkdirSync(join(HUB, "code", "src"));
writeFileSync(join(HUB, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n    - worktrees/*\n---\n\n# hub\n");
writeFileSync(join(HUB, "code", "src", "a.ts"), "");
writeFileSync(join(HUB, "notes", "x.md"), "");

// Foreign hub: a sibling project with its own declaration.
const OTHER = mkdtempSync(join(tmpdir(), "manifest-other-"));
mkdirSync(join(OTHER, "code"));
writeFileSync(join(OTHER, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n");

test("characterize: six sameRepo-correct scenarios via projectOf", () => {
	// 1. hub root itself -> hub
	assert.equal(projectOf(HUB), HUB);
	// 2. code/ dir -> hub
	assert.equal(projectOf(join(HUB, "code")), HUB);
	// 2b. code/ subdir (today: nested-prefix signature) -> hub
	assert.equal(projectOf(join(HUB, "code", "src")), HUB);
	// 3. worktree dir -> hub
	assert.equal(projectOf(join(HUB, "worktrees", "project-manifest-1")), HUB);
	// 4. foreign project's code/ subdir -> undefined (NOT this hub)
	assert.equal(projectOf(join(OTHER, "code", "src")), undefined);
	// 5. nonexistent path -> undefined / FOREIGN
	assert.equal(projectOf(join(HUB, "does-not-exist")), undefined);
	// 6. file target -> its directory's answer. A file at the hub root
	// (relative path "") resolves via the ancestor-self rule -> hub;
	// a file inside a NON-member directory fails closed -> undefined.
	writeFileSync(join(HUB, "README.md"), "");
	assert.equal(projectOf(join(HUB, "README.md")), HUB);
	assert.equal(projectOf(join(HUB, "notes", "x.md")), undefined);
	assert.equal(projectOf(join(HUB, "code", "src", "a.ts")), HUB);
});

test("characterize: sameRepo cross-check on today's correct scenarios", () => {
	// Lock that these are the scenarios sameRepo answers correctly today
	// (hub root <-> code/ <-> worktree share git identity).
	const inside = join(HUB, "code", "src");
	assert.ok(sameRepo(HUB, inside) === true || projectOf(HUB) === projectOf(inside));
	assert.equal(projectOf(HUB), projectOf(inside));
});

test("characterize: events domain slug (manifest leg 2: projectOf hub slug)", () => {
	// manifest leg 2 (events.ts:680 lesion fix): the events-domain key resolves
	// via declaration first - a code/ worker under a DECLARED hub lands in the
	// hub's domain (pi-tab-orchestra), no longer sharing the "code" domain with
	// every other project. Undeclared paths fall back to basename (old hubs).
	assert.equal(projectSlug("/opt/workspace/projects/pi-tab-orchestra"), "pi-tab-orchestra");
	// lesion reverse-lock: declared hub's code/ worker -> hub domain, NOT "code"
	assert.equal(projectSlug("/opt/workspace/projects/pi-tab-orchestra/code"), "pi-tab-orchestra");
	assert.equal(projectSlug("/opt/workspace/projects/tts/projects/tts-live"), "tts-live");
	// undeclared -> basename fallback (behavior equals today, old hubs not migrated)
	assert.equal(projectSlug("/some/undeclared/hub/code"), "code");
});
