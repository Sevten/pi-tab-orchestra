/**
 * U4 structural locks + case-table locks (DESIGN-SESSION-IDENTITY §4, §6).
 *
 * I1: one sessionId at most one row (registry write face + reconcile read face).
 * I2: the seat token fills an EMPTY row once.
 * I3: grep lock - rowByPhysicalKey/windowKeyOf call sites whitelisted to the
 *     action/display surface only; the session_start and /role identity paths
 *     never touch a window key.
 * I4: worker /new does not inherit (row untouched + tab-offline event).
 * I5: PM /new inherits with a new T number; the old T number reports terminated.
 * I6: every identification writes an event (seat-filled / inherited / tab-offline).
 *
 * Case rows: S3 (worker /new, contract open), S6 (same session, new window),
 * S7 (same window, different session), S13 (windowless session), S16 (empty
 * seat never filled), S20 (in-flight delivery readdress on PM /new),
 * S22 (PM demoted by --force then /new = rule 4), S23 (residual token never read).
 */

import "./setup-guard.ts";
import { test, describe, after as afterAll } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { productionStateRoot } from "../core/test-guard.ts";

const TMP = mkdtempSync(join(tmpdir(), "pps-u4-"));

const ENV_KEYS = [
	"PI_TAB_ORCHESTRA_REGISTRY",
	"PI_TAB_ORCHESTRA_STATE_ROOT",
	"PI_TAB_ORCHESTRA_MAILBOX",
	"PI_PPS_EVENTS_PROJECT",
	"PI_TAB_ORCHESTRA_SEAT",
	"PI_PPS_PROC_ROOT",
] as const;
const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
afterAll(() => {
	for (const [k, v] of saved) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmSync(TMP, { recursive: true, force: true });
});

interface Rig {
	stateRoot: string;
	registryFile: string;
	mailbox: string;
	cleanup(): void;
}

function freshRig(name: string): Rig {
	const stateRoot = join(TMP, `${name}-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(stateRoot, { recursive: true });
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = stateRoot;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(stateRoot, "tabs.json");
	const mailbox = join(stateRoot, "mailbox");
	process.env.PI_TAB_ORCHESTRA_MAILBOX = mailbox;
	process.env.PI_PPS_EVENTS_PROJECT = "u4-test";
	delete process.env.PI_TAB_ORCHESTRA_SEAT;
	return {
		stateRoot,
		registryFile: join(stateRoot, "tabs.json"),
		mailbox,
		cleanup() {
			rmSync(stateRoot, { recursive: true, force: true });
		},
	};
}

async function loadRegistry() {
	return await import("../domain/registry.ts");
}

function eventsOf(rig: Rig): Array<Record<string, unknown>> {
	const eventsDir = join(rig.stateRoot, "events");
	const out: Array<Record<string, unknown>> = [];
	try {
		for (const slug of listSlugs(eventsDir)) {
			const file = join(eventsDir, slug, "events.jsonl");
			try {
				for (const line of readFileSync(file, "utf8").split("\n")) {
					if (line.trim()) out.push(JSON.parse(line));
				}
			} catch { /* no file */ }
		}
	} catch { /* no dir */ }
	return out;
}

function listSlugs(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

const row = (over: Record<string, unknown>) => ({
	windowId: "@x",
	label: "row",
	project: "/p",
	createdAt: new Date().toISOString(),
	...over,
});

/* ------------------------------------------------------------------ */
/* I1: sessionId-keyed registry                                        */
/* ------------------------------------------------------------------ */

describe("u4 I1 registry keyed by sessionId", () => {
	test("upsert refuses a second row with the same sessionId", async () => {
		const rig = freshRig("i1");
		try {
			const { openRegistry } = await loadRegistry();
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "a", sessionId: "sess-A" }));
			assert.throws(
				() => reg.upsert(row({ windowId: "@2", label: "b", sessionId: "sess-A" })),
				/I1 refusal/,
				"second row with the same sessionId is refused",
			);
			assert.equal(reg.load().length, 1);
		} finally {
			rig.cleanup();
		}
	});

	test("patch refuses anchoring a second row to a claimed sessionId", async () => {
		const rig = freshRig("i1p");
		try {
			const { openRegistry } = await loadRegistry();
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "a", sessionId: "sess-A" }));
			reg.upsert(row({ windowId: "@2", label: "b" }));
			assert.throws(() => reg.patch("@2", { sessionId: "sess-A" }), /I1 refusal/);
		} finally {
			rig.cleanup();
		}
	});

	test("duplicateSessionIds reports duplicates (reconcile anomaly)", async () => {
		const { duplicateSessionIds } = await loadRegistry();
		const rows = [
			row({ windowId: "@1", label: "a", sessionId: "dup" }),
			row({ windowId: "@2", label: "b", sessionId: "dup" }),
			row({ windowId: "@3", label: "c", sessionId: "solo" }),
		] as never[];
		const dupes = duplicateSessionIds(rows);
		assert.equal(dupes.size, 1);
		assert.ok(dupes.has("dup"));
	});
});

/* ------------------------------------------------------------------ */
/* I2/I6/S9/S23: seat token rules                                      */
/* ------------------------------------------------------------------ */

describe("u4 rule 2 seat token", () => {
	test("token fills an empty row once (seat-filled by=token)", async () => {
		const rig = freshRig("tok");
		try {
			const { openRegistry, claimSeat } = await loadRegistry();
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "spawned", tabId: "T50" }));
			const res = claimSeat(reg, "T50", "sess-B", "/f/sess-B.jsonl", rig.stateRoot);
			assert.equal(res.reason, "claimed");
			const filled = reg.load()[0]!;
			assert.equal(filled.sessionId, "sess-B");
			assert.equal(filled.sessionFile, "/f/sess-B.jsonl");
			const ev = eventsOf(rig).find((e) => e["subtype"] === "seat-filled");
			assert.ok(ev, "seat-filled event written");
			assert.equal(ev!["by"], "token");
		} finally {
			rig.cleanup();
		}
	});

	test("I2: token on an occupied row is ignored (occupied)", async () => {
		const rig = freshRig("tok2");
		try {
			const { openRegistry, claimSeat } = await loadRegistry();
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "spawned", tabId: "T51", sessionId: "sess-old" }));
			const res = claimSeat(reg, "T51", "sess-B", undefined, rig.stateRoot);
			assert.equal(res.reason, "occupied");
			assert.equal(reg.load()[0]!.sessionId, "sess-old", "occupied row untouched");
		} finally {
			rig.cleanup();
		}
	});

	test("I2: after a claim the session takes rule 1 (token spent, never re-read)", async () => {
		const rig = freshRig("tok3");
		try {
			const { openRegistry, claimSeat } = await loadRegistry();
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "spawned", tabId: "T52" }));
			claimSeat(reg, "T52", "sess-B", undefined, rig.stateRoot);
			// A second claim (simulating a residual token in a restarted process)
			const res2 = claimSeat(reg, "T52", "sess-B", undefined, rig.stateRoot);
			assert.equal(res2.reason, "occupied");
			assert.equal(reg.load().length, 1, "no duplicate row");
		} finally {
			rig.cleanup();
		}
	});

	test("S23: identifySession with a residual token goes rule 1 first (token never read)", async () => {
		const rig = freshRig("tok4");
		try {
			const { openRegistry } = await loadRegistry();
			const { identifySession } = await import("../domain/session-identity.ts");
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "spawned", tabId: "T60", sessionId: "sess-me" }));
			process.env.PI_TAB_ORCHESTRA_SEAT = "T999"; // residual token for another seat
			const res = identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-me", sessionFile: undefined, pid: 1, cwd: "/p" },
			);
			delete process.env.PI_TAB_ORCHESTRA_SEAT;
			assert.equal(res.rule, 1, "rule 1 hits; the token is never read");
			assert.equal(reg.load().length, 1);
		} finally {
			rig.cleanup();
		}
	});
});

/* ------------------------------------------------------------------ */
/* Rules 3/4: same-process rotation                                     */
/* ------------------------------------------------------------------ */

describe("u4 rules 3/4 /new rotation", () => {
	test("I5: PM /new inherits the row with a NEW tabId; the old T number is terminated", async () => {
		const rig = freshRig("pmnew");
		try {
			const { openRegistry } = await loadRegistry();
			const { identifySession } = await import("../domain/session-identity.ts");
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "pm", tabId: "T70", role: "pm", sessionId: "sess-old" }));
			const res = identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-new", sessionFile: "/f/new.jsonl", pid: 2, cwd: "/p", prevSessionId: "sess-old" },
			);
			assert.equal(res.rule, 3);
			if (res.rule !== 3) return;
			assert.notEqual(res.newTabId, "T70", "new T number issued");
			const rows = reg.load();
			assert.equal(rows.length, 1, "same row continues");
			const r = rows[0]!;
			assert.equal(r.sessionId, "sess-new");
			assert.equal(r.role, "pm", "role kept");
			assert.equal(r.label, "pm", "label kept");
			assert.equal(r.project, "/p", "project kept");
			// Old T number addressing must report terminated (rule 5 of tab-id).
			const { resolveTabAddress } = await import("../domain/tab-address.ts");
			const addr = resolveTabAddress("T70", rows as never[]);
			assert.equal(addr.ok, false);
			assert.match((addr as { error: string }).error, /已终止|terminated/);
			const ev = eventsOf(rig).find((e) => e["subtype"] === "inherited");
			assert.ok(ev, "inherited event written (I6)");
		} finally {
			rig.cleanup();
		}
	});

	test("S20: PM /new readdresses in-flight deliveries prev -> new", async () => {
		const rig = freshRig("pmreaddr");
		try {
			const { writeDownlink } = await import("../delivery/downlink.ts");
			writeDownlink(rig.mailbox, {
				targetSessionId: "sess-old",
				sender: { label: "x", project: "/p" },
				text: "in-flight task book",
				task: true,
				at: new Date().toISOString(),
			});
			const { readdressDeliveries } = await import("../domain/session-identity.ts");
			const n = readdressDeliveries("sess-old", "sess-new", rig.stateRoot);
			assert.equal(n, 1);
			const { listDownlinksFor } = await import("../delivery/downlink.ts");
			const moved = listDownlinksFor(rig.mailbox, "sess-new");
			assert.equal(moved.length, 1, "delivery now addressed to the new session");
			assert.equal(listDownlinksFor(rig.mailbox, "sess-old").length, 0);
		} finally {
			rig.cleanup();
		}
	});

	test("I4/S3: worker /new = tab-offline, row untouched; the new session self-claims (rule 5)", async () => {
		const rig = freshRig("wknew");
		try {
			const { openRegistry } = await loadRegistry();
			const { identifySession } = await import("../domain/session-identity.ts");
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "wk", tabId: "T80", role: "worker", sessionId: "sess-old-wk" }));
			const res = identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-new-wk", sessionFile: undefined, pid: 3, cwd: "/p", prevSessionId: "sess-old-wk", windowName: "wk-new" },
			);
			assert.equal(res.rule, 4);
			const oldRow = reg.load().find((r) => r.tabId === "T80")!;
			assert.equal(oldRow.sessionId, "sess-old-wk", "row untouched (I4)");
			// The new session self-claims a fresh worker row (S3 third clause).
			const res2 = identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-new-wk", sessionFile: undefined, pid: 3, cwd: "/p", windowName: "wk-new" },
			);
			assert.equal(res2.rule, 5);
			assert.notEqual((res2 as { row: { tabId?: string } }).row.tabId, "T80");
			const ev = eventsOf(rig).find((e) => e["subtype"] === "tab-offline");
			assert.ok(ev, "tab-offline event written (I6)");
			assert.equal(ev!["reason"], "user-new");
		} finally {
			rig.cleanup();
		}
	});

	test("S22: a PM demoted to worker by --force then /new = rule 4 (no PM inherit)", async () => {
		const rig = freshRig("demoted");
		try {
			const { openRegistry } = await loadRegistry();
			const { identifySession } = await import("../domain/session-identity.ts");
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "was-pm", tabId: "T85", role: "worker", sessionId: "sess-d1" }));
			const res = identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-d2", sessionFile: undefined, pid: 4, cwd: "/p", prevSessionId: "sess-d1" },
			);
			assert.equal(res.rule, 4, "worker semantics after demotion");
			assert.equal(reg.load().find((r) => r.tabId === "T85")!.sessionId, "sess-d1");
		} finally {
			rig.cleanup();
		}
	});
});

/* ------------------------------------------------------------------ */
/* Rules 1/5 and case rows                                             */
/* ------------------------------------------------------------------ */

describe("u4 rules 1/5 and case rows", () => {
	test("S1/S5/S6: rule 1 identifies the session on resume / window move (windowId cache refreshed)", async () => {
		const rig = freshRig("r1");
		try {
			const { openRegistry } = await loadRegistry();
			const { identifySession } = await import("../domain/session-identity.ts");
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@old", label: "moved", tabId: "T90", role: "worker", sessionId: "sess-m" }));
			const res = identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-m", sessionFile: undefined, pid: 5, cwd: "/p", tmuxWindowId: "@new-window" },
			);
			assert.equal(res.rule, 1);
			assert.equal(reg.load()[0]!.windowId, "@new-window", "window cache refreshed; identity unchanged");
			assert.equal(reg.load()[0]!.tabId, "T90", "keeps its number across windows (P1)");
		} finally {
			rig.cleanup();
		}
	});

	test("S7: a second pi in the same window with NO token self-claims a NEW row", async () => {
		const rig = freshRig("s7");
		try {
			const { openRegistry } = await loadRegistry();
			const { identifySession } = await import("../domain/session-identity.ts");
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "foreign", tabId: "T91", role: "worker", sessionId: "sess-foreign" }));
			const res = identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-stranger", sessionFile: undefined, pid: 6, cwd: "/p", tmuxWindowId: "@1", windowName: "stranger" },
			);
			assert.equal(res.rule, 5, "no token, no prev: self-claim");
			assert.equal(reg.load().length, 2, "the foreign row is NOT stolen (T8436 case)");
			assert.equal(reg.load().find((r) => r.tabId === "T91")!.sessionId, "sess-foreign");
		} finally {
			rig.cleanup();
		}
	});

	test("S13: a windowless session (sessiond host) identifies by rule 1, no tmux input", async () => {
		const rig = freshRig("s13");
		try {
			const { openRegistry } = await loadRegistry();
			const { identifySession } = await import("../domain/session-identity.ts");
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "", label: "host", tabId: "T92", role: "worker", sessionId: "sess-host" }));
			const res = identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-host", sessionFile: undefined, pid: 7, cwd: "/p" },
			);
			assert.equal(res.rule, 1);
		} finally {
			rig.cleanup();
		}
	});

	test("S16: an empty seat that never got filled is not claimable by a foreign pi; sweep releases it", async () => {
		const rig = freshRig("s16");
		try {
			const { openRegistry, planEmptySeatSweep } = await loadRegistry();
			const { identifySession } = await import("../domain/session-identity.ts");
			const reg = openRegistry(rig.registryFile);
			reg.upsert(row({ windowId: "@1", label: "empty-seat", tabId: "T93" }));
			// A foreign pi in that window WITHOUT the token: self-claims its own row.
			const res = identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-bystander", sessionFile: undefined, pid: 8, cwd: "/p", tmuxWindowId: "@1" },
			);
			assert.equal(res.rule, 5);
			assert.equal(reg.load().find((r) => r.tabId === "T93")!.sessionId, undefined, "the empty seat stays empty");
			// Sweep: the empty seat never declared a pid; past the age rule it is released.
			const old = { ...row({ windowId: "@9", label: "stale", tabId: "T97" }), createdAt: new Date(Date.now() - 31 * 60 * 1000).toISOString() };
			reg.upsert(old);
			const plan = planEmptySeatSweep(reg.load(), { nowMs: Date.now() });
			assert.ok(plan.some((r) => r.tabId === "T97"), "never-declared + over 30m -> released");
			assert.equal(reg.load().length, 3, "planning does not write");
			openRegistry(rig.registryFile).removeByTabIds(plan.map((r) => r.tabId));
			assert.equal(reg.load().some((r) => r.tabId === "T97"), false, "released");
		} finally {
			rig.cleanup();
		}
	});

	test("empty seat with a declared DEAD pid is released; a LIVE pid never is (decision 2026-12-11)", async () => {
		const rig = freshRig("piddead");
		try {
			const { openRegistry, planEmptySeatSweep } = await loadRegistry();
			const reg = openRegistry(rig.registryFile);
			// Dead pid: this process's parent is typically gone; use a pid that cannot exist.
			reg.upsert(row({ windowId: "@1", label: "dead-pid", tabId: "T95", pid: 2_147_000_000 }));
			// Live pid: this test process itself.
			reg.upsert(row({ windowId: "@2", label: "live-pid", tabId: "T96", pid: process.pid }));
			const plan = planEmptySeatSweep(reg.load(), { nowMs: Date.now() });
			assert.ok(plan.some((r) => r.tabId === "T95"), "dead pid -> released regardless of age");
			assert.ok(!plan.some((r) => r.tabId === "T96"), "live pid -> never released");
		} finally {
			rig.cleanup();
		}
	});

	test("I6: rule 5 self-claim writes a seat-filled event (no event, no identification)", async () => {
		const rig = freshRig("i6");
		try {
			const { openRegistry } = await loadRegistry();
			const { identifySession } = await import("../domain/session-identity.ts");
			const reg = openRegistry(rig.registryFile);
			identifySession(
				{ registry: reg, stateRoot: rig.stateRoot },
				{ sessionId: "sess-self", sessionFile: undefined, pid: 9, cwd: "/p", tmuxWindowId: "@1", windowName: "manual" },
			);
			const ev = eventsOf(rig).find((e) => e["subtype"] === "seat-filled");
			assert.ok(ev, "seat-filled event written");
			assert.equal(ev!["by"], "self-claim");
		} finally {
			rig.cleanup();
		}
	});
});

/* ------------------------------------------------------------------ */
/* I3: grep lock - identity paths never touch a window key             */
/* ------------------------------------------------------------------ */

describe("u4 I3 grep lock", () => {
	const ROOT = process.cwd();

	test("identity paths (session-identity, registry identity face) are window-key blind", () => {
		const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
		const files = ["domain/session-identity.ts"];
		for (const f of files) {
			const src = strip(readFileSync(join(ROOT, f), "utf8"));
			assert.doesNotMatch(src, /rowByPhysicalKey|windowKeyOf/, `${f} must be window-key blind`);
		}
	});

	test("whitelist: rowByPhysicalKey/windowKeyOf appear only on action/display faces", () => {
		const out = execFileSync("git", ["grep", "-l", "rowByPhysicalKey\\|windowKeyOf", "--", ":!test", ":!node_modules"], { cwd: ROOT, encoding: "utf8" });
		const allowed = new Set([
			"domain/registry.ts", // Layer-1 door definition
			"core/tab-env.ts", // physical-key extraction primitive
			"infra/tmux-adapter.ts", // tmux protocol layer (action face)
			"core/spawn-version-check.ts", // window alive probes (action face)
			"domain/convocation-action.ts", // hands-on action guard (row -> window target)
			"domain/role.ts", // windowDisplayForm / translateWindowIdsInMessage (display)
			"domain/tab-address.ts", // retired-form error receipt (fail-closed display)
			"domain/tab-id.ts", // aliasHintFor (retired-form display only)
			"domain/window-name-refresher.ts", // window-name refresh (display)
			"domain/role-identity-backfill.ts", // renameOwnWindowToLabel (display adoption)
			"board/reconcile.ts", // bare-window-name refresh (display)
			"tools/board.ts", // unmanaged projection (display)
			"context.ts", // tab-ref / terminated resolution (display/alias face)
			"tools/communication.ts", // pane index maps for receipts (display)
			"tools/lifecycle.ts", // handoff record window key (action surface)
			"tools/route.ts", // window-key resolution for focus (action)
			"tools/spawn.ts", // window alive sets (action)
			"tools/supervision.ts", // receipt translation (display)
		]);
		const seen = out.split("\n").filter(Boolean);
		const violations = seen.filter((f) => !allowed.has(f));
		assert.deepEqual(violations, [], `window-key usage outside the action/display whitelist:\n${violations.join("\n")}`);
	});

	test("identity face call sites: handlers session_start uses identifySession; /role resolves by sessionId", () => {
		const handlers = readFileSync(join(ROOT, "handlers.ts"), "utf8");
		assert.match(handlers, /identifySession\(/, "session_start wires the five-rule identity face");
		const commands = readFileSync(join(ROOT, "commands.ts"), "utf8");
		assert.match(commands, /targetRef = implicitSelf \? "self" : parts\[0\]!/, "/role implicit self targets by session identity");
		const role = readFileSync(join(ROOT, "domain/role.ts"), "utf8");
		assert.match(role, /rowBySessionId\(tabs, deps\.ownSessionId\)/, "/role identity path resolves by sessionId");
	});

	test("incident lock: registry path derives from the state root; a test-env override may never point at production", async () => {
		const rig = freshRig("incident");
		try {
			const { registryPath } = await loadRegistry();
			// No override: the path IS <stateRoot>/tabs.json (derived), so an
			// isolated-state-root test process can never touch production tabs.json.
			assert.equal(registryPath(), join(rig.stateRoot, "tabs.json"), "registry derives from the state root");
			// Override pointing at the production root: refused outright.
			const prod = productionStateRoot();
			process.env.PI_TAB_ORCHESTRA_REGISTRY = join(prod, "tabs.json");
			assert.throws(() => registryPath(), /test-guard|pps-test-guard/, "production-root override refused in test env");
			// Override inside production root (subdirectory): refused too.
			process.env.PI_TAB_ORCHESTRA_REGISTRY = join(prod, "events", "x", "tabs.json");
			assert.throws(() => registryPath(), /pps-test-guard/, "production-subdir override refused");
		} finally {
			rig.cleanup();
		}
	});

	test("incident lock: the registry write face refuses the production state root in test env", async () => {
		const rig = freshRig("incident-save");
		try {
			const { openRegistry } = await loadRegistry();
			const prod = productionStateRoot();
			const reg = openRegistry(join(prod, "tabs.json"));
			assert.throws(
				() => reg.upsert(row({ windowId: "@x", label: "leak" })),
				/pps-test-guard/,
				"saveTo refuses the production root even when the caller resolved that path",
			);
		} finally {
			rig.cleanup();
		}
	});

	test("incident lock: the shared test bootstrap strips the real window identity (TMUX/TMUX_PANE/seat token)", async () => {
		const src = readFileSync(join(ROOT, "test/setup-guard.ts"), "utf8");
		assert.match(src, /delete process\.env\["TMUX"\]/, "TMUX stripped");
		assert.match(src, /delete process\.env\["TMUX_PANE"\]/, "TMUX_PANE stripped");
		assert.match(src, /delete process\.env\["PI_TAB_ORCHESTRA_SEAT"\]/, "seat token stripped");
	});
});
