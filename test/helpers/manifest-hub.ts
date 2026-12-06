/**
 * Shared test fixture: a declared project hub in a temp dir.
 *
 * project-manifest leg 2 (PM decision 2026-12-06): the judgment layer uses
 * projectOf() strictly — no fallback for undeclared hubs. Tests therefore
 * build DECLARED hub fixtures (mkdtemp + AGENTS.md front-matter) instead of
 * fake path literals like /proj/x: an undeclared path is FOREIGN by design.
 * This is the standard fixture technique, not a guard bypass.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface HubFixture {
	/** Hub root (declared project). */
	root: string;
	/** Declared member dir: <root>/code/ */
	code: string;
	cleanup(): void;
}

/** Create a temp hub with a pi-project members declaration covering code/ and worktrees/*. */
export function makeHubFixture(prefix = "manifest-hub-"): HubFixture {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "code"), { recursive: true });
	mkdirSync(join(root, "worktrees", "wt-a"), { recursive: true });
	writeFileSync(
		join(root, "AGENTS.md"),
		"---\npi-project:\n  members:\n    - code/\n    - worktrees/*\n---\n\n# test hub\n",
	);
	return {
		root,
		code: join(root, "code"),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}
