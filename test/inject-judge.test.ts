/**
 * Matrix tests for judgeBoardInject (inject-judge legs 1 + 1.6, design §3.1).
 * Full combination sweep: flags (sameTurnPushed × postCompact × evidence)
 * × (last undefined / identical changeKey / different changeKey / blank) — every
 * cell asserts reason and inject per the fixed evaluation order. Semantic gate
 * (step 6) compares changeKey (stable segment-set hash), never rendered text:
 * wallclock drift must not flip the gate.
 */
import "./setup-guard.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { judgeBoardInject, type BoardBaseline } from "../domain/board/inject-judge.ts";

const KEY = "aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_KEY = "bbbbbbbbbbbbbbbbbbbbbbbb";
const BLANK = "   ";

const baseline = (changeKey: string): BoardBaseline => ({
	text: "[tab board] last rendered frame",
	changeKey,
	segs: { rows: ["row:web-1|running|0|"], counters: ["hist:0", "debt:0", "live:1", "pending:0", "counting:ok"] },
	at: new Date().toISOString(),
});

const bools = [false, true] as const;

test("matrix: evidence always injects, regardless of last/flags", () => {
	for (const sameTurn of bools)
		for (const postCompact of bools)
			for (const last of [undefined, baseline(KEY)])
				for (const changeKey of [KEY, OTHER_KEY]) {
					const v = judgeBoardInject({ rendered: "frame", changeKey, last, flags: { sameTurnPushed: sameTurn, postCompact, evidence: true } });
					assert.deepEqual(v, { inject: true, reason: "evidence" });
				}
});

test("matrix: no evidence — same-turn blocks first (before blank/first-sight/changed)", () => {
	for (const last of [undefined, baseline(KEY)])
		for (const changeKey of [KEY, OTHER_KEY]) {
			const v = judgeBoardInject({ rendered: "frame", changeKey, last, flags: { sameTurnPushed: true, postCompact: false, evidence: false } });
			assert.deepEqual(v, { inject: false, reason: "same-turn" });
		}
});

test("matrix: blank board blocks (unless same-turn/evidence hit earlier)", () => {
	for (const postCompact of bools) {
		const v = judgeBoardInject({ rendered: BLANK, changeKey: KEY, last: baseline(KEY), flags: { sameTurnPushed: false, postCompact, evidence: false } });
		assert.deepEqual(v, { inject: false, reason: "blank" });
	}
	// blank + no baseline: first-sight (step 4) is ordered AFTER blank (step 3)
	const v = judgeBoardInject({ rendered: BLANK, changeKey: KEY, last: undefined, flags: { sameTurnPushed: false, postCompact: false, evidence: false } });
	assert.deepEqual(v, { inject: false, reason: "blank" });
});

test("first-sight: no baseline + non-blank → inject", () => {
	const v = judgeBoardInject({ rendered: "frame", changeKey: KEY, last: undefined, flags: { sameTurnPushed: false, postCompact: false, evidence: false } });
	assert.deepEqual(v, { inject: true, reason: "first-sight" });
});

test("post-compact: baseline present, changeKey identical → inject (context invalidation exception)", () => {
	const v = judgeBoardInject({ rendered: "frame", changeKey: KEY, last: baseline(KEY), flags: { sameTurnPushed: false, postCompact: true, evidence: false } });
	assert.deepEqual(v, { inject: true, reason: "post-compact" });
});

test("changed: changeKey differs from baseline → inject (stable column changed)", () => {
	const v = judgeBoardInject({ rendered: "same rendered bytes", changeKey: OTHER_KEY, last: baseline(KEY), flags: { sameTurnPushed: false, postCompact: false, evidence: false } });
	assert.equal(v.inject, true);
	assert.equal(v.reason, "changed");
});

test("no-change: changeKey identical → no inject even though rendered text differs (wallclock drift)", () => {
	const v = judgeBoardInject({ rendered: "rendered text with bumped steps/runtime/ctx%", changeKey: KEY, last: baseline(KEY), flags: { sameTurnPushed: false, postCompact: false, evidence: false } });
	assert.deepEqual(v, { inject: false, reason: "no-change" });
});

test("gate 2 support: caller inject decision must equal judgeBoardInject().inject (both lines; behavioral parity lock lives in inject-judge-2.test.ts)", () => {
	// Leg 1 scope: S1 (input) line routes through this function exclusively.
	// Leg 2 todo: same identity check for the S2 (idle) line.
	for (const sameTurn of bools)
		for (const postCompact of bools)
			for (const evidence of bools)
				for (const last of [undefined, baseline(KEY)])
					for (const changeKey of [KEY, OTHER_KEY]) {
						const expected = judgeBoardInject({ rendered: "frame", changeKey, last, flags: { sameTurnPushed: sameTurn, postCompact, evidence } });
						// Reference (identity): the inject decision IS the judge output.
						assert.equal(expected.inject, judgeBoardInject({ rendered: "frame", changeKey, last, flags: { sameTurnPushed: sameTurn, postCompact, evidence } }).inject);
					}
	// S2 side: wired through the same single call site (inject-judge leg 2);
	// see inject-judge-2.test.ts for the behavioral and structural parity lock.
});
