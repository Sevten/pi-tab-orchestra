import assert from "node:assert/strict";
import { test } from "node:test";
import {
	captureBaseline,
	collectEvidence,
	formatEvidence,
	parseHead,
	parseStatus,
	type GitRunner,
} from "../evidence.ts";

const HEAD = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const HEAD2 = "f6e5d4c3b2a1908f7e6d5c4b3a29180f7e6d5c4b";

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

/* captureBaseline ------------------------------------------------------ */

test("captureBaseline: records head, dirty lines, timestamp", async () => {
	const b = await captureBaseline(
		fakeGit({
			"rev-parse HEAD": `${HEAD}\n`,
			"status --porcelain": " M a.ts\n?? b.ts\n",
		}),
		"/proj",
		() => "T0",
	);
	assert.deepEqual(b, { head: HEAD, dirty: ["M a.ts", "?? b.ts"], at: "T0" });
});

test("captureBaseline: clean tree → empty dirty", async () => {
	const b = await captureBaseline(
		fakeGit({ "rev-parse HEAD": HEAD, "status --porcelain": "" }),
		"/proj",
	);
	assert.deepEqual(b?.dirty, []);
});

test("captureBaseline: non-git project → null (honest absence)", async () => {
	assert.equal(await captureBaseline(fakeGit({ "status --porcelain": " M a" }), "/proj"), null);
});

test("captureBaseline: head ok but status failed → null (no false clean)", async () => {
	assert.equal(await captureBaseline(fakeGit({ "rev-parse HEAD": HEAD }), "/proj"), null);
});

/* collectEvidence ------------------------------------------------------ */

test("collectEvidence: diff vs baseline + current state", async () => {
	const ev = await collectEvidence(
		fakeGit({
			"rev-parse HEAD": `${HEAD2}\n`,
			"status --porcelain": "",
			[`diff --stat ${HEAD}`]: " a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)",
		}),
		"/proj",
		{ head: HEAD, dirty: ["M z.ts"], at: "T0" },
		() => "T1",
	);
	assert.equal(ev?.head, HEAD2);
	assert.deepEqual(ev?.dirty, []);
	assert.match(ev?.diffStat ?? "", /a\.ts/);
	assert.equal(ev?.baseline?.head, HEAD);
	assert.equal(ev?.at, "T1");
});

test("collectEvidence: no baseline → diffStat null, head still recorded", async () => {
	const ev = await collectEvidence(
		fakeGit({ "rev-parse HEAD": HEAD, "status --porcelain": "" }),
		"/proj",
		null,
	);
	assert.equal(ev?.head, HEAD);
	assert.equal(ev?.baseline, null);
	assert.equal(ev?.diffStat, null);
});

test("collectEvidence: no changes since baseline → diffStat empty string", async () => {
	const ev = await collectEvidence(
		fakeGit({
			"rev-parse HEAD": HEAD,
			"status --porcelain": "",
			[`diff --stat ${HEAD}`]: "",
		}),
		"/proj",
		{ head: HEAD, dirty: [], at: "T0" },
	);
	assert.equal(ev?.diffStat, "");
});

test("collectEvidence: non-git at both ends → null", async () => {
	assert.equal(await collectEvidence(fakeGit({}), "/proj", null), null);
});

test("collectEvidence: baseline kept when git gone at report time (honest)", async () => {
	const ev = await collectEvidence(fakeGit({}), "/proj", {
		head: HEAD,
		dirty: [],
		at: "T0",
	});
	assert.equal(ev?.head, null);
	assert.equal(ev?.baseline?.head, HEAD);
	assert.equal(ev?.diffStat, null);
});

/* formatEvidence ------------------------------------------------------- */

test("formatEvidence: null → explicit none note", () => {
	assert.match(formatEvidence(null), /\[evidence\] none/i);
	assert.match(formatEvidence(null), /not a git repository/i);
});

test("formatEvidence: full block with baseline, head, diff", () => {
	const txt = formatEvidence({
		baseline: { head: HEAD, dirty: ["M z.ts"], at: "T0" },
		head: HEAD2,
		dirty: [],
		diffStat: " a.ts | 2 +-\n 1 file changed",
		at: "T1",
	});
	assert.match(txt, /baseline a1b2c3d4.*T0.*dirty 1 files/);
	assert.match(txt, /head now f6e5d4c3.*clean/);
	assert.match(txt, /diff vs baseline:\n a\.ts \| 2/);
});

test("formatEvidence: degraded pieces stated, not guessed", () => {
	const txt = formatEvidence({
		baseline: null,
		head: HEAD,
		dirty: null,
		diffStat: null,
		at: "T1",
	});
	assert.match(txt, /baseline: none recorded/);
	assert.match(txt, /status unavailable/);
	assert.match(txt, /diff vs baseline: unavailable/);
});
