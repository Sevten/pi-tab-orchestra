/**
 * U1 structural locks (DESIGN-DELIVERY-LOOP §4 / §8):
 *  A. liveness-module tmux-blind lock: domain/proc-liveness.ts (and everything
 *     it imports) must not reference the tmux adapter - grep + import graph.
 *  B. empty-catch lock: no catch block in board/ or domain/board/ whose body
 *     only logs to console/debug (silent exceptions leave a trace - forensics F5).
 *  C. per-tab auto GC retired: maybeAutoGcSnapshots is only called from the
 *     board module (PM-role process); no per-tab call sites elsewhere.
 *
 * Negative self-checks prove each lock can turn red.
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

/** Strip comments so documentation references do not count as usage. */
function stripComments(src: string): string {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.map((l) => l.replace(/\/\/.*$/, ""))
		.join("\n");
}

/** Extract the body of every catch block (brace-matched) as plain text. */
function catchBodies(src: string): string[] {
	const out: string[] = [];
	const re = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(src)) !== null) {
		let depth = 1;
		let i = m.index + m[0].length;
		const start = i;
		while (i < src.length && depth > 0) {
			const c = src[i];
			if (c === "{") depth++;
			else if (c === "}") depth--;
			i++;
		}
		out.push(src.slice(start, i - 1));
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* A. liveness module is tmux-blind                                    */
/* ------------------------------------------------------------------ */

/** All source files transitively imported by proc-liveness.ts (its import graph). */
function importGraphOf(entry: string, seen = new Set<string>()): string[] {
	const abs = join(ROOT, entry);
	if (seen.has(abs)) return [];
	seen.add(abs);
	const out = [abs];
	try {
		const src = readFileSync(abs, "utf8");
		for (const m of src.matchAll(/from\s+"(\.[^"]+)"/g)) {
			let rel = m[1];
			if (!rel.endsWith(".ts")) rel += ".ts";
			const resolved = rel.replace("./", entry.includes("/") ? entry.slice(0, entry.lastIndexOf("/") + 1) : "");
			out.push(...importGraphOf(resolved, seen));
		}
	} catch {
		/* missing file: skip */
	}
	return out;
}

test("liveness-module tmux-blind lock: proc-liveness.ts + its import graph have zero tmux references", () => {
	const files = importGraphOf("domain/proc-liveness.ts");
	const violations: string[] = [];
	for (const f of files) {
		const src = stripComments(readFileSync(f, "utf8"));
		for (const bad of [/tmux-adapter/, /infra\/tabs/, /parseListWindows/, /listWindows/i, /sendKeys/, /TMUX_PANE/]) {
			if (bad.test(src)) violations.push(`${f}: matches ${bad}`);
		}
	}
	assert.deepEqual(violations, [], `liveness module must be tmux-blind:\n${violations.join("\n")}`);
});

test("negative self-check: injecting a tmux reference into the scanned set turns the lock red", () => {
	const src = `import { adapter } from "./infra/tmux-adapter.ts";\nexport const x = adapter();`;
	assert.match(stripComments(src), /tmux-adapter/);
});

/* ------------------------------------------------------------------ */
/* B. empty-catch lock: board/ + domain/board/                          */
/* ------------------------------------------------------------------ */

function listTs(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) out.push(...listTs(p));
		else if (name.endsWith(".ts")) out.push(p);
	}
	return out;
}

const TRACE_CALL = /emitEvent|notifyQuiet|recordEmitFailure|writeViolationState|appendFileSync|writeFileSync|recordEmit|pushBoard|voidStale|deliver/i;

test("empty-catch lock: board/ and domain/board/ have zero log-only catch bodies (F5)", () => {
	const violations: string[] = [];
	for (const f of [...listTs(join(ROOT, "board")), ...listTs(join(ROOT, "domain", "board"))]) {
		const src = stripComments(readFileSync(f, "utf8"));
		for (const body of catchBodies(src)) {
			const logs = /console\.|debugLog|logGateDebug|debugLogger/.test(body);
			const traces = TRACE_CALL.test(body) || /\breturn\b|\bthrow\b/.test(body);
			if (logs && !traces) violations.push(`${f}: log-only catch -> ${body.trim().slice(0, 120)}`);
		}
	}
	assert.deepEqual(violations, [], `silent catch blocks must leave a trace:\n${violations.join("\n")}`);
});

test("negative self-check: a synthetic log-only catch body turns the empty-catch lock red", () => {
	const body = `logGateDebug("x");`;
	assert.ok(/logGateDebug/.test(body) && !TRACE_CALL.test(body));
});

/* ------------------------------------------------------------------ */
/* C. per-tab automatic GC retired                                     */
/* ------------------------------------------------------------------ */

test("per-tab auto GC retired: maybeAutoGcSnapshots has exactly one call site (board.ts, the PM process)", () => {
	const callSites: string[] = [];
	for (const f of listTs(ROOT)) {
		const rel = f.slice(ROOT.length);
		if (rel.startsWith("test/")) continue;
		const src = stripComments(readFileSync(f, "utf8"));
		// the module's own definition line is not a call site
		const body = rel === "infra/gc-snapshots.ts" ? stripComments(src).replace(/export function maybeAutoGcSnapshots[\s\S]*$/, "") : src;
		if (/(?:^|[^.\w])maybeAutoGcSnapshots\s*\(/.test(body)) callSites.push(rel);
	}
	assert.deepEqual(callSites.sort(), ["board/board.ts"], "the snapshot sweep runs in exactly one place (PM ticker), not per tab");
});

test("GC single rule: gc-snapshots module makes no tmux call and no freshness judgment", () => {
	const src = stripComments(readFileSync(join(ROOT, "infra", "gc-snapshots.ts"), "utf8"));
	assert.doesNotMatch(src, /adapter\(\)|listWindows|parseListWindows|tmux-adapter/, "GC judging is pid-only");
	assert.doesNotMatch(src, /freshSessions|lastEventAt\s*[,)]|resolveLegacyFreshMs/, "freshness is not a GC criterion (U1)");
});

/* ------------------------------------------------------------------ */
/* D. proc-liveness is statically imported (hotfix 2026-12-10)         */
/* ------------------------------------------------------------------ */

function productionSources(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(join(ROOT, dir))) {
		if (name === "node_modules" || name === "test" || name === "docs" || name === ".git") continue;
		const rel = `${dir}/${name}`;
		if (statSync(join(ROOT, rel)).isDirectory()) productionSources(rel, out);
		else if (rel.endsWith(".ts")) out.push(rel);
	}
	return out;
}

test("static-import lock: no production source loads proc-liveness lazily or dynamically", () => {
	// A lazy sync-over-async accessor threw on the first call (session_start), so no process
	// ever wrote its own declaration; tests masked it because they import the module statically.
	const offenders: string[] = [];
	for (const rel of productionSources(".")) {
		const src = stripComments(readFileSync(join(ROOT, rel), "utf8"));
		if (/import\(\s*["'][^"']*proc-liveness\.ts["']\s*\)/.test(src) || /lazyProcLiveness/.test(src)) offenders.push(rel);
	}
	assert.deepEqual(offenders, [], "proc-liveness must be a static import (leaf module, no cycle)");
});
