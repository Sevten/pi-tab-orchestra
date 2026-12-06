/**
 * project-manifest gate 1 (DESIGN-PROJECT-MANIFEST §5, leg 2 deliverable 6):
 * source-level scan — no path-inference primitives in attribution judgment.
 *
 * Scanned for attribution use:
 *   - relation.ts / scope.ts / events.ts: `sameRepo(` and `basename(` = 0
 *     (display uses are whitelisted explicitly below).
 *   - delivery.ts / watchdog.ts: `sameRepo(` allowed ONLY as the sanctioned
 *     undeclared-hub fallback (taskbook item 5) — one occurrence each, in
 *     resolveDeliveryTarget / currentPmSessionId, both tagged with the
 *     gate-1-whitelist comment.
 *
 * Negative self-check: injecting a violation into the scanned set must turn
 * the scan red (asserted directly against the scan function, no disk writes).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

/** Files whose attribution judgment must be inference-free. */
const ZERO_INFERENCE_FILES = [
	"domain/relation.ts",
	"domain/scope.ts",
	"core/events.ts",
];

/** Files with the sanctioned sameRepo fallback (gate-1 whitelist). */
const FALLBACK_FILES: Record<string, number> = {
	"delivery/delivery.ts": 1,
	"watchdog/watchdog.ts": 1,
};

/** Same-repo call forms (sameRepoSafe is the declared-identity successor, not this). */
const SAME_REPO_CALL = /(?<![\w.])sameRepo\s*\(/;
/** basename used on a path argument (comment lines are stripped before scan). */
const BASENAME_CALL = /(?<![\w.])basename\s*\(/;

/** Strip comments so documentation references don't count as usage. */
function stripComments(src: string): string {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.map((l) => l.replace(/\/\/.*$/, ""))
		.join("\n");
}

function countMatches(src: string, re: RegExp): number {
	return (stripComments(src).match(new RegExp(re.source, "g")) ?? []).length;
}

test("gate 1: relation/scope/events attribution has zero sameRepo( and basename( (display whitelist: none needed)", () => {
	const violations: string[] = [];
	for (const rel of ZERO_INFERENCE_FILES) {
		const src = readFileSync(join(ROOT, rel), "utf8");
		const sr = countMatches(src, SAME_REPO_CALL);
		const bn = countMatches(src, BASENAME_CALL);
		if (sr > 0) violations.push(`${rel}: sameRepo( x${sr}`);
		if (bn > 0) violations.push(`${rel}: basename( x${bn}`);
	}
	assert.deepEqual(violations, [], `attribution files must be inference-free:\n${violations.join("\n")}`);
});

test("gate 1: delivery/watchdog sameRepo fallback occurs exactly once per file (whitelist)", () => {
	for (const [rel, allowed] of Object.entries(FALLBACK_FILES)) {
		const src = readFileSync(join(ROOT, rel), "utf8");
		const n = countMatches(src, SAME_REPO_CALL);
		assert.equal(n, allowed, `${rel}: sameRepo( fallback must appear exactly ${allowed} time(s), got ${n}`);
		// The fallback must carry the explicit whitelist tag.
		assert.match(src, /gate-1 whitelist/i, `${rel}: fallback must be tagged as the gate-1 whitelist`);
	}
});

test("gate 1 negative self-check: injecting a sameRepo( into a scanned file turns the scan red", () => {
	const fake = `const x = sameRepo(a, b); // attribution`;
	assert.equal(countMatches(fake, SAME_REPO_CALL), 1, "scan pattern must catch the injected violation");
	const fake2 = `const p = basename(somePath); // attribution`;
	assert.equal(countMatches(fake2, BASENAME_CALL), 1, "basename pattern must catch too");
	// sameRepoSafe (declared identity successor) is NOT a violation
	const safe = `const ok = sameRepoSafe(a, b);`;
	assert.equal(countMatches(safe, SAME_REPO_CALL), 0, "sameRepoSafe must not be flagged");
});
