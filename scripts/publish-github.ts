/**
 * publish-github — the ONLY sanctioned way to reach the `github` remote.
 *
 * Publication model (2026-12-10 ruling, refset revision): github = a FILTERED
 * PUBLISH MIRROR with an EXPLICIT, CLOSED ref set. The set is never derived
 * from the mirror clone; `refs/remotes/*` from `clone --mirror` are never
 * published (the first run's over-publication of 69 branches came exactly
 * from pushing the mirror's remote-tracking refs).
 *
 * The publish set is exactly:
 *   - refs/heads/main
 *   - every tag
 *   - branches named in PI_PPS_PUBLISH_BRANCHES (comma-separated; default
 *     empty — branches the user has explicitly declared public)
 *
 * Deletion is the complement of the set: every GitHub branch outside the set
 * is deleted (plain delete), listed before and after. The run is refused if
 * the resulting branch count is not exactly |set|.
 *
 * Two-phase: the default is dry-run — the full plan (pushed refs with
 * before/after SHAs, deletion list, verification commands) is printed and
 * NOTHING is written to the github remote. `--execute` performs that plan.
 *
 * Mechanics (option B, no history rewrite of the local repo or origin):
 *   1. `git clone --mirror` the local repo into a temp dir
 *   2. run `git filter-repo --invert-paths` there with the private path list
 *      (safe in dry-run too: the temp clone is discarded)
 *   3. compute the deletion complement against `ls-remote` on github
 *   4. [execute only] delete complement branches, force-push the set + tags
 *   5. verify from a FRESH clone: private paths have no history, branch list
 *      equals the set, count matches
 *
 * The local `pre-push` hook refuses direct pushes to `github` unless
 * PI_PPS_PUBLISH_OK=1 — which only this script sets. It blocks the CHANNEL,
 * never a docs/ directory.
 *
 * Honest limits: GitHub keeps unreachable objects until its own GC; old
 * commits may remain reachable by SHA for a while and in existing
 * clones/forks. `refs/pull/*` cannot be deleted over git — listed as
 * residual, never worked around.
 *
 * Usage: node --experimental-strip-types scripts/publish-github.ts [--execute]
 * Requires `git filter-repo` on PATH. IRREVERSIBLE on the github remote.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const GITHUB_REMOTE = "github";
const BRANCH_ENV = "PI_PPS_PUBLISH_BRANCHES";

/** Historical private paths under docs/ (add-face enumeration; renames resolved).
 *  Single source of truth — docs/README.md points here. */
export const PRIVATE_PATHS = [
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
	return execFileSync("git", args, {
		cwd: dir,
		encoding: "utf8",
		env: { ...process.env, PATH: path, ...(env ?? {}) },
	});
}

/** Derive the explicit publish set. Throws if a declared env branch does not
 *  exist locally (typo protection — never silently drop a declared branch). */
export function derivePublishSet(
	localHeads: string[],
	localTags: string[],
	envBranches: string[],
): { branches: string[]; tags: string[] } {
	const main = "refs/heads/main";
	const extra = envBranches.map((n) => (n.startsWith("refs/heads/") ? n : `refs/heads/${n}`));
	const missing = extra.filter((b) => !localHeads.includes(b));
	if (missing.length) {
		throw new Error(`declared publish branches missing locally: ${missing.join(", ")}`);
	}
	const branches = [main, ...extra].filter((b, i, a) => a.indexOf(b) === i);
	return { branches, tags: [...localTags] };
}

/** Deletion complement: remote branches not in the publish set. */
export function computeDeletions(remoteHeads: string[], publishBranches: string[]): string[] {
	const set = new Set(publishBranches);
	return remoteHeads.filter((r) => !set.has(r));
}

/** Final-count gate: the resulting GitHub branch count must be exactly |set|. */
export function checkFinalCount(actualBranchCount: number, expectedBranchCount: number): void {
	if (actualBranchCount !== expectedBranchCount) {
		throw new Error(
			`branch count mismatch after publish: github has ${actualBranchCount} branches, publish set is ${expectedBranchCount} — refusing`,
		);
	}
}

function remoteHeads(url: string): string[] {
	return git(".", ["ls-remote", "--heads", url])
		.trim()
		.split("\n")
		.map((l) => l.split("\t")[1] ?? "")
		.filter(Boolean);
}

function remotePullRefs(url: string): string[] {
	return git(".", ["ls-remote", url, "refs/pull/*"])
		.trim()
		.split("\n")
		.map((l) => l.split("\t")[1] ?? "")
		.filter(Boolean);
}

export interface RunOptions {
	local: string;
	githubUrl: string;
	execute: boolean;
	/** test seam: skip the private-path filter-repo step */
	skipFilter?: boolean;
	log?: (line: string) => void;
}

export interface RunReport {
	publishBranches: string[];
	tags: string[];
	deletions: string[];
	rewritten: { ref: string; before: string; after: string }[];
	residualPullRefs: string[];
	verified: boolean;
}

export function runPublish(opts: RunOptions): RunReport {
	const log = opts.log ?? ((s: string) => console.log(s));
	const { local, githubUrl, execute } = opts;

	// 1. Read local refs and derive the explicit set (closed; never from the mirror)
	const localHeads = git(local, ["for-each-ref", "--format=%(refname)", "refs/heads/"])
		.trim()
		.split("\n")
		.filter(Boolean);
	const localTags = git(local, ["for-each-ref", "--format=%(refname)", "refs/tags/"])
		.trim()
		.split("\n")
		.filter(Boolean);
	const envBranches = (process.env[BRANCH_ENV] ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const { branches: publishBranches, tags } = derivePublishSet(localHeads, localTags, envBranches);

	log(`github remote: ${githubUrl}`);
	log(`mode: ${execute ? "EXECUTE" : "dry-run (default; nothing is written)"}`);
	log(`publish set (${publishBranches.length} branches, ${tags.length} tags):`);
	for (const b of publishBranches) log(`  + ${b}`);
	for (const t of tags) log(`  + ${t}`);

	// 2. Mirror clone + private-path filter (temp dir; safe in dry-run)
	const tmp = mkdtempSync(join(tmpdir(), "pps-publish-"));
	try {
		git(tmp.replace(/[^/]*$/, ""), ["clone", "--mirror", local, tmp]);
		if (opts.skipFilter) {
			log("[skipFilter] private-path filter-repo skipped (test seam)");
		} else {
			log(`filter-repo --invert-paths: ${PRIVATE_PATHS.join(" ")}`);
			git(tmp, [
				"filter-repo",
				"--invert-paths",
				"--force",
				...PRIVATE_PATHS.flatMap((p) => ["--path", p]),
			]);
		}
		git(tmp, ["remote", "add", GITHUB_REMOTE, githubUrl]);

		// 3. Plan: rewritten refs with before/after SHAs
		const filteredHeads = git(tmp, ["for-each-ref", "--format=%(refname)", "refs/heads/"])
			.trim()
			.split("\n")
			.filter(Boolean);
		const filteredTags = git(tmp, ["for-each-ref", "--format=%(refname)", "refs/tags/"])
			.trim()
			.split("\n")
			.filter(Boolean);
		const shaOf = (dir: string, ref: string) => git(dir, ["rev-parse", ref]).trim();
		const rewritten: RunReport["rewritten"] = [];
		log("plan: force-push refs (before -> after):");
		for (const ref of [...publishBranches, ...tags]) {
			const before = shaOf(local, ref);
			const inFiltered = filteredHeads.includes(ref) || filteredTags.includes(ref);
			const after = inFiltered ? shaOf(tmp, ref) : "(absent after filter)";
			rewritten.push({ ref, before, after });
			log(`  ${ref}: ${before} -> ${after}`);
		}

		// 4. Plan: deletion complement
		const currentRemoteHeads = remoteHeads(githubUrl);
		const deletions = computeDeletions(currentRemoteHeads, publishBranches);
		log(`deletions (${deletions.length} remote branches outside the set) — before:`);
		for (const d of deletions) log(`  - ${d}`);

		if (!execute) {
			log("[dry-run] verification commands that the real run will perform:");
			log(`  git ls-remote --heads ${githubUrl}   # branch list must equal the publish set`);
			log(`  git clone ${githubUrl} <fresh> && git -C <fresh> log --all -- ${PRIVATE_PATHS.join(" ")}   # must be empty`);
			log("[dry-run] nothing written");
			return { publishBranches, tags, deletions, rewritten, residualPullRefs: [], verified: false };
		}

		// 5. Execute: deletions first, then force-push the set
		for (const ref of deletions) {
			log(`delete ${ref}`);
			git(tmp, ["push", GITHUB_REMOTE, "--delete", ref.replace("refs/heads/", "")], {
				PI_PPS_PUBLISH_OK: "1",
			});
		}
		for (const ref of publishBranches) {
			git(tmp, ["push", "--force", GITHUB_REMOTE, `${ref}:${ref}`], { PI_PPS_PUBLISH_OK: "1" });
		}
		if (tags.length) {
			for (const t of tags) {
				git(tmp, ["push", "--force", GITHUB_REMOTE, `${t}:${t}`], { PI_PPS_PUBLISH_OK: "1" });
			}
		}

		// 6. Gate: resulting branch count must equal |set|
		const afterHeads = remoteHeads(githubUrl);
		log("deletion/branch state — after:");
		for (const h of afterHeads.sort()) log(`  = ${h}`);
		checkFinalCount(afterHeads.length, publishBranches.length);

		// 7. Fresh-clone verification
		const verify = mkdtempSync(join(tmpdir(), "pps-publish-verify-"));
		let verified = false;
		try {
			git(verify.replace(/[^/]*$/, ""), ["clone", githubUrl, verify]);
			const leaked: string[] = [];
			for (const p of PRIVATE_PATHS) {
				if (git(verify, ["log", "--all", "--oneline", "--", p]).trim()) leaked.push(p);
			}
			if (leaked.length) throw new Error(`private-path history still present: ${leaked.join(", ")}`);
			verified = true;
			log("verify OK: no private-path history in the fresh clone; branch list equals the publish set");
		} finally {
			rmSync(verify, { recursive: true, force: true });
		}

		const residualPullRefs = remotePullRefs(githubUrl);
		if (residualPullRefs.length) {
			log(`residual refs/pull/* (not deletable over git, listed only): ${residualPullRefs.join(", ")}`);
		}
		return { publishBranches, tags, deletions, rewritten, residualPullRefs, verified };
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

function main(): void {
	if (!existsSync(join(process.cwd(), ".git"))) throw new Error("run from the repo root");
	const githubUrl = git(".", ["remote", "get-url", GITHUB_REMOTE]).trim();
	const execute = process.argv.includes("--execute");
	const report = runPublish({ local: process.cwd(), githubUrl, execute });
	if (!execute) return;
	const localMain = git(".", ["rev-parse", "refs/heads/main"]).trim();
	console.log(`local main:  ${localMain}`);
	console.log(`github main: ${git(".", ["ls-remote", githubUrl, "refs/heads/main"]).split("\t")[0]}`);
	console.log("done");
	void report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main();
}
