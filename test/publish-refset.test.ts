import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	checkFinalCount,
	computeDeletions,
	derivePublishSet,
	PRIVATE_PATHS,
	runPublish,
} from "../scripts/publish-github.ts";

function sh(cwd: string, ...args: string[]): string {
	const [cmd, ...rest] = args;
	return execFileSync(cmd, rest, { cwd, encoding: "utf8" });
}

/** Two bare temp repos: `local` (with branches/tags) and `github` (the fake remote). */
function makeFixture(): { local: string; github: string; cleanup: () => void } {
	const base = mkdtempSync(join(tmpdir(), "pps-publish-test-"));
	const work = join(base, "work");
	const local = join(base, "local.git");
	const github = join(base, "github.git");
	sh(base, "git", "init", "--bare", local);
	sh(base, "git", "init", "--bare", github);
	sh(base, "git", "init", "-b", "main", work);
	sh(work, "git", "config", "user.email", "t@t");
	sh(work, "git", "config", "user.name", "t");
	sh(work, "git", "commit", "--allow-empty", "-m", "c1");
	sh(work, "git", "branch", "feat/a");
	sh(work, "git", "branch", "feat/b");
	sh(work, "git", "tag", "v1");
	// seed github with over-published branches (the incident shape)
	sh(work, "git", "remote", "add", "gh", github);
	sh(work, "git", "push", "gh", "--all");
	sh(work, "git", "push", "gh", "--tags");
	// seed the local bare with the same refs (runPublish reads refs from here)
	sh(work, "git", "remote", "add", "loc", local);
	sh(work, "git", "push", "loc", "--all");
	sh(work, "git", "push", "loc", "--tags");
	const cleanup = () => rmSync(base, { recursive: true, force: true });
	return { local, github, cleanup };
}

test("derivePublishSet: main + tags + env extras only; remotes never included", () => {
	const heads = ["refs/heads/main", "refs/heads/feat/a", "refs/heads/wip"];
	const tags = ["refs/tags/v1", "refs/tags/v2"];
	const { branches, tags: outTags } = derivePublishSet(heads, tags, ["feat/a"]);
	assert.deepEqual(branches, ["refs/heads/main", "refs/heads/feat/a"]);
	assert.deepEqual(outTags, tags);
});

test("derivePublishSet: default env empty = exactly main; declared-missing branch throws", () => {
	const heads = ["refs/heads/main"];
	assert.deepEqual(derivePublishSet(heads, [], []).branches, ["refs/heads/main"]);
	assert.throws(() => derivePublishSet(heads, [], ["nope"]));
});

test("computeDeletions: complement of the set", () => {
	const remote = ["refs/heads/main", "refs/heads/feat/a", "refs/heads/wip", "refs/heads/closeout/x"];
	const deletions = computeDeletions(remote, ["refs/heads/main", "refs/heads/feat/a"]);
	assert.deepEqual(deletions.sort(), ["refs/heads/closeout/x", "refs/heads/wip"]);
});

test("checkFinalCount: mismatch refuses", () => {
	assert.doesNotThrow(() => checkFinalCount(3, 3));
	assert.throws(() => checkFinalCount(4, 3));
	assert.throws(() => checkFinalCount(2, 3));
});

test("runPublish dry-run writes nothing; execute shrinks github to exactly the set", () => {
	const { local, github, cleanup } = makeFixture();
	try {
		const lines: string[] = [];
		const beforeHeads = sh(".", "git", "ls-remote", "--heads", github)
			.trim()
			.split("\n").length;

		// dry-run: plan printed, nothing written
		const report = runPublish({
			local,
			githubUrl: github,
			execute: false,
			skipFilter: true,
			log: (l) => lines.push(l),
		});
		assert.equal(report.verified, false);
		assert.deepEqual(report.deletions.sort(), ["refs/heads/feat/a", "refs/heads/feat/b"]);
		const afterDryHeads = sh(".", "git", "ls-remote", "--heads", github)
			.trim()
			.split("\n").length;
		assert.equal(afterDryHeads, beforeHeads, "dry-run must not touch the remote");

		// execute: deletions applied, final count gate passes
		const run = runPublish({ local, githubUrl: github, execute: true, skipFilter: true });
		assert.equal(run.verified, true);
		const finalHeads = sh(".", "git", "ls-remote", "--heads", github)
			.trim()
			.split("\n")
			.map((l) => l.split("\t")[1])
			.sort();
		assert.deepEqual(finalHeads, ["refs/heads/main"]);
		assert.equal(run.deletions.length, 2);
	} finally {
		cleanup();
	}
});

test("private path list is exported and doc-referenced (single source)", () => {
	assert.ok(PRIVATE_PATHS.length >= 10);
	assert.ok(PRIVATE_PATHS.every((p) => p.startsWith("docs/")));
});
