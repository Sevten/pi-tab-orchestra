import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	captureRepoState,
	collectEvidence,
	formatEvidence,
	parseHead,
	parseStatus,
	type GitRunner,
} from "../domain/evidence.ts";
import { repoStateLine } from "../dispatch/templates.ts";

const HEAD = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";

/** Fake runner keyed by joined args; null/undefined value → command failure. */
function fakeGit(map: Record<string, string | null>): GitRunner {
	return async (args) => {
		const out = map[args.join(" ")];
		return out == null ? null : { code: 0, stdout: out };
	};
}

/* parsers ------------------------------------------------------------- */

test("parseHead: accepts a hash line, rejects everything else", () => {
	assert.equal(parseHead(`${HEAD}\n`), HEAD);
	assert.equal(parseHead(HEAD.slice(0, 7)), HEAD.slice(0, 7));
	assert.equal(parseHead("HEAD"), null);
	assert.equal(parseHead("fatal: not a git repository"), null);
	assert.equal(parseHead(""), null);
	assert.equal(parseHead(undefined), null);
});

test("parseStatus: trims porcelain lines, drops empties", () => {
	assert.deepEqual(parseStatus(" M a.ts\n?? b.ts\n\n"), ["M a.ts", "?? b.ts"]);
	assert.deepEqual(parseStatus(""), []);
	assert.deepEqual(parseStatus(undefined), []);
});

/* captureRepoState (handoff line) -------------------------------------- */

test("captureRepoState: records head + dirty lines", async () => {
	const s = await captureRepoState(
		fakeGit({
			"rev-parse HEAD": `${HEAD}\n`,
			"status --porcelain": " M a.ts\n?? b.ts\n",
		}),
		"/proj",
	);
	assert.deepEqual(s, { head: HEAD, dirty: ["M a.ts", "?? b.ts"] });
});

test("captureRepoState: clean tree → empty dirty", async () => {
	const s = await captureRepoState(
		fakeGit({ "rev-parse HEAD": HEAD, "status --porcelain": "" }),
		"/proj",
	);
	assert.deepEqual(s?.dirty, []);
});

test("captureRepoState: non-git / failures → null (no line, no false clean)", async () => {
	assert.equal(await captureRepoState(fakeGit({ "status --porcelain": " M a" }), "/p"), null);
	assert.equal(await captureRepoState(fakeGit({ "rev-parse HEAD": HEAD }), "/p"), null);
	assert.equal(await captureRepoState(fakeGit({}), "/p"), null);
});

/* repoStateLine (the human channel) ------------------------------------ */

test("repoStateLine: clean tree", () => {
	assert.match(
		repoStateLine({ head: HEAD, dirty: [] }),
		new RegExp(`---- Repo state at handoff: HEAD ${HEAD}, clean tree\\.`),
	);
});

test("repoStateLine: dirty tree warns not to touch unrelated work", () => {
	const line = repoStateLine({ head: HEAD, dirty: ["M x.ts", "?? y.md"] });
	assert.match(line, /HEAD a1b2c3d4/);
	assert.match(line, /2 uncommitted files \(M x\.ts; \?\? y\.md\)/);
	assert.match(line, /avoid touching unrelated uncommitted work/);
});

test("repoStateLine: non-git → empty string (nothing stated)", () => {
	assert.equal(repoStateLine(null), "");
});

/* collectEvidence (return mail) ---------------------------------------- */

test("collectEvidence: head + dirty at report time", async () => {
	const ev = await collectEvidence(
		fakeGit({ "rev-parse HEAD": HEAD, "status --porcelain": " M a.ts\n" }),
		"/proj",
		() => "T1",
	);
	assert.deepEqual(ev, { head: HEAD, dirty: ["M a.ts"], at: "T1" });
});

test("collectEvidence: non-git → null", async () => {
	assert.equal(await collectEvidence(fakeGit({}), "/proj"), null);
});

test("collectEvidence: status failure → dirty null, head kept (no false clean)", async () => {
	const ev = await collectEvidence(fakeGit({ "rev-parse HEAD": HEAD }), "/proj");
	assert.equal(ev?.head, HEAD);
	assert.equal(ev?.dirty, null);
});

/* formatEvidence ------------------------------------------------------- */

test("formatEvidence: null → explicit none note", () => {
	assert.match(formatEvidence(null), /\[evidence\] none/i);
	assert.match(formatEvidence(null), /not a git repository/i);
});

test("formatEvidence: clean / dirty / degraded states", () => {
	assert.equal(
		formatEvidence({ head: HEAD, dirty: [], at: "T" }),
		`[evidence] head now ${HEAD}, clean`,
	);
	assert.match(
		formatEvidence({ head: HEAD, dirty: ["M a.ts"], at: "T" }),
		/dirty 1 files/,
	);
	assert.match(
		formatEvidence({ head: HEAD, dirty: null, at: "T" }),
		/status unavailable/,
	);
});
