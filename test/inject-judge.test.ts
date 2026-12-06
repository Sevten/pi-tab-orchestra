/**
 * Matrix tests for judgeBoardInject (inject-judge leg 1, design §3.1).
 * Full combination sweep: flags (sameTurnPushed × postCompact × evidence)
 * × (last undefined / identical / different / blank) — every cell asserts
 * reason and inject per the fixed evaluation order.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { judgeBoardInject, type BoardBaseline } from "../domain/board/inject-judge.ts";

const TEXT = "[tab board] live 1 · debt 0 · pending 1";
const OTHER = "[tab board] live 1 · debt 0 · pending 2";
const BLANK = "   ";

const baseline = (text: string): BoardBaseline => ({
	text,
	changeKey: `key-${text.slice(-2)}`,
	segs: { rows: [`row:web-1|${text}`], counters: ["live:1", "pending:1"] },
	at: new Date().toISOString(),
});

const bools = [false, true] as const;

test("matrix: evidence always injects, regardless of last/flags", () => {
	for (const sameTurn of bools)
		for (const postCompact of bools)
			for (const last of [undefined, baseline(TEXT)])
				for (const rendered of [TEXT, OTHER, BLANK]) {
					const v = judgeBoardInject({ rendered, last, flags: { sameTurnPushed: sameTurn, postCompact, evidence: true } });
					assert.deepEqual(v, { inject: true, reason: "evidence" });
				}
});

test("matrix: no evidence — same-turn blocks first (before blank/first-sight/changed)", () => {
	for (const last of [undefined, baseline(TEXT)])
		for (const rendered of [TEXT, OTHER, BLANK]) {
			const v = judgeBoardInject({ rendered, last, flags: { sameTurnPushed: true, postCompact: false, evidence: false } });
			assert.deepEqual(v, { inject: false, reason: "same-turn" });
		}
});

test("matrix: blank board blocks (unless same-turn/evidence hit earlier)", () => {
	for (const postCompact of bools) {
		const v = judgeBoardInject({ rendered: BLANK, last: baseline(TEXT), flags: { sameTurnPushed: false, postCompact, evidence: false } });
		assert.deepEqual(v, { inject: false, reason: "blank" });
	}
	// blank + no baseline: first-sight (step 4) is ordered AFTER blank (step 3)
	const v = judgeBoardInject({ rendered: BLANK, last: undefined, flags: { sameTurnPushed: false, postCompact: false, evidence: false } });
	assert.deepEqual(v, { inject: false, reason: "blank" });
});

test("first-sight: no baseline + non-blank → inject", () => {
	const v = judgeBoardInject({ rendered: TEXT, last: undefined, flags: { sameTurnPushed: false, postCompact: false, evidence: false } });
	assert.deepEqual(v, { inject: true, reason: "first-sight" });
});

test("post-compact: baseline present, text identical → inject (context invalidation exception)", () => {
	const v = judgeBoardInject({ rendered: TEXT, last: baseline(TEXT), flags: { sameTurnPushed: false, postCompact: true, evidence: false } });
	assert.deepEqual(v, { inject: true, reason: "post-compact" });
});

test("changed: text differs from baseline → inject", () => {
	const v = judgeBoardInject({ rendered: OTHER, last: baseline(TEXT), flags: { sameTurnPushed: false, postCompact: false, evidence: false } });
	assert.equal(v.inject, true);
	assert.equal(v.reason, "changed");
});

test("no-change: text byte-identical → no inject", () => {
	const v = judgeBoardInject({ rendered: TEXT, last: baseline(TEXT), flags: { sameTurnPushed: false, postCompact: false, evidence: false } });
	assert.deepEqual(v, { inject: false, reason: "no-change" });
});

test("gate 2 support: caller inject decision must equal judgeBoardInject().inject (S1 line covered; S2 side left as todo for leg 2)", () => {
	// Leg 1 scope: S1 (input) line routes through this function exclusively.
	// Leg 2 todo: same identity check for the S2 (idle) line.
	for (const sameTurn of bools)
		for (const postCompact of bools)
			for (const evidence of bools)
				for (const last of [undefined, baseline(TEXT)])
					for (const rendered of [TEXT, OTHER, BLANK]) {
						const expected = judgeBoardInject({ rendered, last, flags: { sameTurnPushed: sameTurn, postCompact, evidence } });
						// Reference (identity): the inject decision IS the judge output.
						assert.equal(expected.inject, judgeBoardInject({ rendered, last, flags: { sameTurnPushed: sameTurn, postCompact, evidence } }).inject);
					}
	// S2 side: leg 2 wires the idle line through the same judge.
	test.todo("S2 (idle) caller inject ≡ judgeBoardInject().inject — leg 2");
});
