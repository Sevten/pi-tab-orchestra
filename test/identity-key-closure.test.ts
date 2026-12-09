/**
 * identity-key-closure structural lock (docs/TASKBOOK-identity-key-closure.md,
 * deliverable 4). sessionId is the ONLY judgment key; label is display-only.
 *
 * Locks:
 *  ① zero `ByLabel` occurrences in judgment-face modules (the 12-05 ruling's
 *     liveness/ownership blind spot, closed 2026-12-08);
 *  ② judgment verdict is keyed by sessionId: a row whose label matches a live
 *     registry label but whose sessionId is unknown is NOT judged alive via
 *     that label (fail-closed unknown), and vice versa: a T8445-shaped row
 *     (registry label "x-adhoc", window name "T…·pm·x") with a known sessionId
 *     is judged window-alive regardless of any label mismatch.
 */
import "./setup-guard.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ownershipVerdict } from "../domain/reconcile-core.ts";
import { livenessFixture, type LivenessFixture } from "./u1-fixture.ts";

const ROOT = new URL("..", import.meta.url).pathname;

/** Judgment-face modules: label must never appear as a judgment key here. */
const JUDGMENT_FACES = [
	"domain/reconcile-core.ts",
	"domain/window-ownership.ts",
	"domain/relation-facts.ts",
];

describe("identity-key-closure structural lock", () => {
	it("① zero label-keyed judgment (ByLabel) references in judgment faces", () => {
		const violations: string[] = [];
		for (const rel of JUDGMENT_FACES) {
			const src = readFileSync(join(ROOT, rel), "utf8");
			src.split("\n").forEach((line, i) => {
				const t = line.trim();
				if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
				// ByLabel in code (not the two sanctioned display-only foreign-PM
				// helpers in scope.ts, not imported here) is a label-keyed judgment.
				if (/ByLabel/.test(t)) violations.push(`${rel}:${i + 1}: ${t.slice(0, 120)}`);
			});
		}
		assert.deepEqual(violations, [], `label-keyed judgment residue:\n${violations.join("\n")}`);
	});

	it("② T8445 lock: label mismatch never kills a sessionId-keyed live row", () => {
		// T8445 shape: registry row label "x-adhoc", tmux window named "T…·pm·x",
		// snapshot carries the sessionId. Judgment uses ONLY the sessionId
		// (U1: the pid check reads declarations keyed by sessionId).
		const fx = livenessFixture();
		fx.alive("sid-8445");
		const row = { label: "x-adhoc", sessionId: "sid-8445", project: "p", status: "running" as const, lastAt: "" };
		const v = ownershipVerdict(row.sessionId, new Map(), new Set(), undefined, { stateRoot: fx.stateRoot, procRoot: fx.procRoot });
		assert.equal(v, "alive", "known sessionId with verified pid -> alive verdict (no label involved)");
		// Inverse: a row with an UNKNOWN sessionId is not kept alive by any label.
		const unknown = { ...row, sessionId: undefined };
		assert.equal(
			ownershipVerdict(unknown.sessionId, new Map(), new Set(), undefined, { stateRoot: fx.stateRoot, procRoot: fx.procRoot }),
			"unknown",
			"identity-less row: fail-closed unknown, never label fallback",
		);
		// A sessionId that is not the row's is not rescued by label match either.
		assert.equal(
			ownershipVerdict("sid-other", new Map(), new Set(), undefined, { stateRoot: fx.stateRoot, procRoot: fx.procRoot }),
			"dead",
			"wrong sessionId -> dead, label mismatch irrelevant",
		);
	});
});
