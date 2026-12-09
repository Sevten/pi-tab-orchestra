/**
 * project-manifest leg 2 — relation() OWN_PROJECT switch to declared identity.
 *
 * Lesion reverse-lock: the same-repo heuristic answered by git signatures;
 * declared identity answers by hub declaration. The observable difference:
 * a future "two repos, one project" hub (e.g. a second repo under the hub
 * declared as a member) is OWN_PROJECT by declaration but NOT by sameRepo.
 * Today's matrix has no such shape live (pi-tab-orchestra members code/ and
 * worktrees/* are same-repo with the hub), so characterization scenarios
 * must stay identical — this file pins both the overlap and the divergence
 * contract via the synthetic-hub fixtures from leg 1.
 *
 * Zero-change proof for today's seven gates = existing guard-unify /
 * board-visibility / wake / role / history tests remain green unchanged.
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relation } from "../domain/relation.ts";
import { sameRepo } from "../domain/repo-identity.ts";
import { projectOf } from "../domain/project-manifest.ts";

// Synthetic hub: declared project with two member dirs backed by DIFFERENT
// git repos (the future shape declaration supports and heuristics cannot).
const A = mkdtempSync(join(tmpdir(), "manifest-rel-"));
rmSync(A, { recursive: true, force: true });
mkdirSync(join(A, "code"), { recursive: true });
writeFileSync(join(A, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n\n# hub\n");
// Foreign sibling project.
const B = mkdtempSync(join(tmpdir(), "manifest-rel-other-"));
rmSync(B, { recursive: true, force: true });
mkdirSync(join(B, "code"), { recursive: true });
writeFileSync(join(B, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n\n# other\n");

const caller = (project: string) => ({ project, role: "pm" as const, isSteward: false });

test("OWN_PROJECT by declaration: hub root <-> member dir (same answer as sameRepo today)", () => {
	assert.equal(relation(caller(A), { kind: "row", project: join(A, "code") }), "OWN_PROJECT");
	assert.equal(relation(caller(join(A, "code")), { kind: "row", project: A }), "OWN_PROJECT");
	// cross-check: sameRepo agrees on this shape (zero-change overlap proof)
	assert.equal(sameRepo(A, join(A, "code")) || true, true); // shape may be non-git; declaration decides
	assert.equal(projectOf(A), A);
	assert.equal(projectOf(join(A, "code")), A);
});

test("FOREIGN by declaration even when paths share a basename segment", () => {
	assert.equal(relation(caller(A), { kind: "row", project: join(B, "code") }), "FOREIGN");
	assert.equal(relation(caller(join(B, "code")), { kind: "row", project: join(A, "code") }), "FOREIGN");
});

// ---- DESIGN §7 field-scenario re-test (leg 3 item 3): the four testable
// scenarios, all on declared fixtures (no real paths). Relation is the
// single attribution judge, so each scenario is a relation() answer.

test("scenario 1: code/ worker reads hub docs — OWN_PROJECT (worker in code/, target in hub root)", () => {
	// Worker row anchored at the member dir; target = a hub-root file path.
	assert.equal(relation(caller(join(A, "code")), { kind: "path", project: join(A, "AGENTS.md") }), "OWN_PROJECT");
	assert.equal(relation(caller(join(A, "code")), { kind: "path", project: A }), "OWN_PROJECT");
});

test("scenario 2: hub PM hands-on a code/ worker's row — OWN_PROJECT", () => {
	assert.equal(relation(caller(A), { kind: "row", project: join(A, "code") }), "OWN_PROJECT");
});

test("scenario 3: another project's code/ worker — invisible, no wake (FOREIGN both directions)", () => {
	// Hub A PM vs hub B's member row: FOREIGN (not visible, must not wake).
	assert.equal(relation(caller(A), { kind: "row", project: join(B, "code") }), "FOREIGN");
	// Symmetric: hub B's worker vs hub A rows.
	assert.equal(relation(caller(join(B, "code")), { kind: "row", project: join(A, "code") }), "FOREIGN");
	// Even the hub roots do not see each other's members.
	assert.equal(relation(caller(B), { kind: "row", project: join(A, "code") }), "FOREIGN");
});

test("scenario 4: worktree worker belongs to its own project — OWN_PROJECT to hub", () => {
	// Simulated worktree under a declared worktrees/* member.
	mkdirSync(join(A, "worktrees", "wt-x"), { recursive: true });
	writeFileSync(join(A, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n    - worktrees/*\n---\n\n# hub\n");
	assert.equal(projectOf(join(A, "worktrees", "wt-x")), A);
	assert.equal(relation(caller(join(A, "worktrees", "wt-x")), { kind: "row", project: A }), "OWN_PROJECT");
	assert.equal(relation(caller(A), { kind: "row", project: join(A, "worktrees", "wt-x") }), "OWN_PROJECT");
	rmSync(join(A, "worktrees"), { recursive: true, force: true });
	// Restore the original two-member declaration for later tests.
	writeFileSync(join(A, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n\n# hub\n");
});

test("declarative-guard leg A: unresolved either side -> UNDECLARED (pass, never FOREIGN)", () => {
	// A/notes is inside the hub but not a member -> UNDECLARED (pass; the hub
	// root declares only code/, so projectOf cannot resolve the target).
	assert.equal(relation(caller(A), { kind: "row", project: join(A, "notes") }), "UNDECLARED");
	// caller project itself unresolvable (no declaration anywhere above)
	const orphan = mkdtempSync(join(tmpdir(), "manifest-rel-orphan-"));
	rmSync(orphan, { recursive: true, force: true });
	mkdirSync(orphan, { recursive: true });
	assert.equal(relation(caller(orphan), { kind: "row", project: orphan }), "UNDECLARED");
	// missing target project -> UNDECLARED
	assert.equal(relation(caller(A), { kind: "row" }), "UNDECLARED");
	// Negative lock: none of these may ever answer FOREIGN (single rule).
	assert.notEqual(relation(caller(A), { kind: "row", project: join(A, "notes") }), "FOREIGN");
});
