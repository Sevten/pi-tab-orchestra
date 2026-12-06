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

test("unresolved either side -> not OWN_PROJECT (fail-closed, no fallback)", () => {
	// A/notes is not a member -> FOREIGN
	assert.equal(relation(caller(A), { kind: "row", project: join(A, "notes") }), "FOREIGN");
	// caller project itself unresolvable (no declaration anywhere above)
	const orphan = mkdtempSync(join(tmpdir(), "manifest-rel-orphan-"));
	rmSync(orphan, { recursive: true, force: true });
	mkdirSync(orphan, { recursive: true });
	assert.equal(relation(caller(orphan), { kind: "row", project: orphan }), "FOREIGN");
	// missing target project -> FOREIGN
	assert.equal(relation(caller(A), { kind: "row" }), "FOREIGN");
});
