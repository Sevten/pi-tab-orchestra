/**
 * publish-github — the ONLY sanctioned way to reach the `github` remote.
 *
 * Publication model (2026-12-10 ruling): github = a FILTERED PUBLISH MIRROR.
 * Private documents (hub-canonical docs: ARCHITECTURE / BACKLOG / DESIGN-*
 * / TASKBOOK-* / FORENSIC-* / WINID audit / archive/**) must never appear in
 * the GitHub history; yor (origin) keeps every commit SHA intact.
 *
 * Mechanics (option B, no history rewrite of the local repo or origin):
 *   1. `git clone --mirror` the local repo into a temp dir
 *   2. run `git filter-repo --invert-paths` there with the private path list
 *      (enumerated from the historical add-face of docs/, renames included)
 *   3. delete remote refs on github that the filtered set no longer has
 *   4. force-push all refs (and tags) to github
 *   5. verify from a FRESH clone that the private paths have no history
 *   6. print the rewritten refs
 *
 * The local `pre-push` hook refuses direct pushes to `github` unless
 * PI_PPS_PUBLISH_OK=1 — which only this script sets. It blocks the CHANNEL,
 * never a docs/ directory.
 *
 * Honest limits: GitHub keeps unreachable objects until its own GC; old
 * commits may remain reachable by SHA for a while and in existing
 * clones/forks. A support request to GitHub is the user's call.
 *
 * Usage: node --experimental-strip-types scripts/publish-github.ts [--dry-run]
 * Requires `git filter-repo` on PATH. IRREVERSIBLE on the github remote.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DRY = process.argv.includes("--dry-run");
const GITHUB_REMOTE = "github";
const LOCAL = process.cwd();

/** Historical private paths under docs/ (add-face enumeration; renames resolved). */
const PRIVATE_PATHS = [
	"docs/ARCHITECTURE.md",
	"docs/BACKLOG.md",
	"docs/DESIGN-final.md",
	"docs/FORENSIC-20261209-worker-report-loss.md",
	"docs/TASKBOOK-identity-key-closure.md",
	"docs/WINID-SURFACE-AUDIT.md",
	"docs/BOARD-ASSEMBLY-DIAGNOSIS.md",
	"docs/BOARD-RESTRUCTURE-DESIGN.md",
	"docs/RESTRUCTURE-S1S2-REDTEST-TRIAGE.md",
	"docs/archive/",
];

function git(dir: string, args: string[], env?: Record<string, string>): string {
	// PATH must include ~/.local/bin: git-filter-repo is a pip --user install,
	// not on every process's default PATH.
	const path = `${process.env["HOME"]}/.local/bin:${process.env["PATH"] ?? ""}`;
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: path, ...(env ?? {}) } });
}

function main(): void {
	if (!existsSync(join(LOCAL, ".git"))) throw new Error("run from the repo root");
	const remoteUrl = git(LOCAL, ["remote", "get-url", GITHUB_REMOTE]).trim();
	console.log(`github remote: ${remoteUrl}`);

	// 1. Mirror clone
	const tmp = mkdtempSync(join(tmpdir(), "pps-publish-"));
	console.log("mirror clone:", tmp);
	git(tmp.replace(/[^/]*$/, ""), ["clone", "--mirror", LOCAL, tmp]);

	// 2. Strip private paths (renames already folded into the list above)
	if (!DRY) {
		git(tmp, ["filter-repo", "--invert-paths", "--force", ...PRIVATE_PATHS.flatMap((p) => ["--path", p])]);
	} else {
		console.log("[dry-run] would filter-repo:", PRIVATE_PATHS.join(" "));
	}

	// 3. Refs after filtering vs remote refs
	const filteredRefs = git(tmp, ["for-each-ref", "--format=%(refname)"]).trim().split("\n").filter(Boolean);
	console.log(`filtered refs: ${filteredRefs.length}`);
	if (DRY) {
		console.log("[dry-run] would force-push --all + --tags and prune remote refs not in the filtered set");
		rmSync(tmp, { recursive: true, force: true });
		return;
	}

	// 3b. Delete remote branches not in the filtered set
	const remoteRefs = git(LOCAL, ["ls-remote", "--heads", GITHUB_REMOTE]).trim().split("\n")
		.map((l) => l.split("\t")[1] ?? "")
		.filter(Boolean);
	const filteredHeads = new Set(filteredRefs.filter((r) => r.startsWith("refs/heads/")));
	for (const ref of remoteRefs) {
		if (!filteredHeads.has(ref)) {
			console.log("delete remote ref (not in filtered set):", ref);
			git(tmp, ["push", GITHUB_REMOTE, "--delete", ref.replace("refs/heads/", "")]);
		}
	}

	// 4. Force-push everything (env opens the pre-push channel; the hook in
	// the mirror is fresh anyway, but keep the contract explicit).
	git(tmp, ["push", "--force", "--all", GITHUB_REMOTE], { PI_PPS_PUBLISH_OK: "1" });
	git(tmp, ["push", "--force", "--tags", GITHUB_REMOTE], { PI_PPS_PUBLISH_OK: "1" });

	// 5. Fresh-clone verification
	const verify = mkdtempSync(join(tmpdir(), "pps-publish-verify-"));
	git(verify.replace(/[^/]*$/, ""), ["clone", remoteUrl, verify]);
	const leaked: string[] = [];
	for (const p of PRIVATE_PATHS) {
		const out = git(verify, ["log", "--all", "--oneline", "--", p]);
		if (out.trim()) leaked.push(p);
	}
	if (leaked.length) {
		console.error("PRIVATE PATH HISTORY STILL PRESENT:", leaked.join(", "));
		process.exitCode = 1;
	} else {
		console.log("verify OK: no private-path history in the fresh clone");
	}
	console.log("rewritten refs:");
	for (const r of filteredRefs) console.log(" ", r);

	// cleanup
	rmSync(tmp, { recursive: true, force: true });
	rmSync(verify, { recursive: true, force: true });
}

main();
