/**
 * End-to-end smoke for the Q&A channel, driving real pi TUIs in tmux
 * (manual; not part of npm test).
 *
 * Two real pi processes, both loading the installed extension:
 *   steward  — where the user sits
 *   tab      — dispatched tab (env marker pointing at the steward session)
 *
 * Flow: the tab's model asks the user a question (final line "kind: 提问" —
 * ask_user 已于补录十三④退役；契约见 dispatch/templates.ts contractReturn)
 * → the question card appears in the steward with a status-bar entry and no
 * steward turn → the user's plain next message is consumed by the input
 * handler (zero LLM, proven by counting assistant entries in the steward's
 * session file) and lands in the tab as a [steer from dispatcher] message
 * → "@me" is released to the steward model.
 *
 * Usage: node scripts/smoke-qchannel-tui.mjs   (needs tmux + a configured model)
 *
 * 2026-11-17 修复（冒烟脚本体检）：脚本调用已退役的 ask_user，模型照契约声明
 * 「什么都没发出去」，投递面永不出提问卡 → 卡在 180s 等待被外层 timeout 杀掉。
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = "/tmp/pps-smoke-e2e";
const STEWARD = join(ROOT, "steward");
const TAB = join(ROOT, "tab");
const MAILBOX = join(ROOT, "mailbox");
const SESSIONS = join(homedir(), ".pi", "agent", "sessions");
const SESS = "ppsq";

const encoded = (dir) => `--${dir.replace(/^\//, "").replace(/\//g, "-")}--`;
const sh = (args) => execFileSync("tmux", args, { encoding: "utf8" });
const capture = (where) => sh(["capture-pane", "-p", "-t", where, "-S", "-200"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const type = (where, text) => {
	sh(["send-keys", "-t", where, "-l", text]);
	sh(["send-keys", "-t", where, "Enter"]);
};

const CTL = join(homedir(), ".pi", "agent", "pi-project-switcher", "ctl");

/**
 * The extension self-publishes a snapshot (with its project cwd) at
 * session_start — before the first message, i.e. before pi lazily creates the
 * session file. Resolve a session id from there.
 */
function sessionIdFor(dir) {
	if (!existsSync(CTL)) return null;
	for (const f of readdirSync(CTL)) {
		if (!f.endsWith(".status.json")) continue;
		try {
			const snap = JSON.parse(readFileSync(join(CTL, f), "utf8"));
			if (snap?.project === dir && snap?.sessionId) return snap.sessionId;
		} catch {
			/* unreadable: skip */
		}
	}
	return null;
}

/** The steward's session file, once pi creates it (lazily, on first message). */
function stewardSessionFile() {
	const id = sessionIdFor(STEWARD);
	const root = id ? join(SESSIONS, encoded(STEWARD)) : null;
	if (!root || !existsSync(root)) return null;
	for (const f of readdirSync(root)) if (f.includes(id)) return join(root, f);
	return null;
}

/** Count assistant messages in a session file: the mechanical zero-LLM proof. */
function assistantCount(file) {
	if (!file || !existsSync(file)) return 0;
	let n = 0;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const e = JSON.parse(line);
			if (e?.type === "message" && e?.message?.role === "assistant") n++;
		} catch {
			/* ignore */
		}
	}
	return n;
}

async function waitForText(what, ms = 120000) {
	const started = Date.now();
	for (;;) {
		if (what()) return true;
		if (Date.now() - started > ms) return false;
		await sleep(500);
	}
}

const results = [];
function check(name, ok, detail = "") {
	results.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

rmSync(ROOT, { recursive: true, force: true });
mkdirSync(STEWARD, { recursive: true });
mkdirSync(TAB, { recursive: true });
mkdirSync(MAILBOX, { recursive: true });
writeFileSync(join(STEWARD, "README.md"), "# smoke steward\n");
writeFileSync(join(TAB, "README.md"), "# smoke tab\n");

try {
	sh(["kill-session", "-t", SESS]);
} catch {
	/* not running */
}

// Drop leftovers of earlier runs: snapshots/sockets of dead sessions with the
// same project dirs would make sessionIdFor() resolve a stale session id.
if (existsSync(CTL)) {
	for (const f of readdirSync(CTL)) {
		if (!f.endsWith(".status.json")) continue;
		try {
			const snap = JSON.parse(readFileSync(join(CTL, f), "utf8"));
			if (snap?.project === STEWARD || snap?.project === TAB) {
				rmSync(join(CTL, f), { force: true });
				rmSync(join(CTL, f.replace(".status.json", ".sock")), { force: true });
			}
		} catch {
			/* unreadable: leave it */
		}
	}
}

// ---- steward -------------------------------------------------------------
sh(["new-session", "-d", "-s", SESS, "-n", "steward", "-c", STEWARD]);
sh([
	"send-keys",
	"-t",
	`${SESS}:steward`,
	"-l",
	`PI_PROJECT_SWITCHER_MAILBOX=${MAILBOX} PI_PROJECT_SWITCHER_MAILBOX_INTERVAL_MS=300 pi`,
]);
sh(["send-keys", "-t", `${SESS}:steward`, "Enter"]);

const ready = await waitForText(() => {
	const pane = capture(`${SESS}:steward`);
	return pane.includes(STEWARD) && Boolean(sessionIdFor(STEWARD));
});
if (!ready) throw new Error("steward pi never came up");
const stewardSession = sessionIdFor(STEWARD);
console.log(`steward session: ${stewardSession}`);

// ---- tab (as if dispatched by tab_spawn) ----------------------------
const marker = JSON.stringify({
	v: 1,
	origin: { cwd: STEWARD, sessionId: stewardSession },
	label: "api-smoke",
	mailbox: MAILBOX,
});
sh(["new-window", "-d", "-t", SESS, "-n", "tab", "-c", TAB]);
sh(["send-keys", "-t", `${SESS}:tab`, "-l", `PI_PROJECT_SWITCHER_TAB='${marker}' pi`]);
sh(["send-keys", "-t", `${SESS}:tab`, "Enter"]);
const tabReady = await waitForText(
	() => Boolean(sessionIdFor(TAB)) && capture(`${SESS}:tab`).includes(TAB),
);
if (!tabReady) throw new Error("tab pi never came up");
console.log(`tab session: ${sessionIdFor(TAB)}`);
await sleep(3000); // let both settle

try {
	// ---- 1. the tab asks a question through its model ---------------------
	type(
		`${SESS}:tab`,
		"只做一件事：问用户一个问题，正文就写『用 A 还是 B？』，并在最后一行写 kind: 提问（格式：kind: 提问）。不要调用任何工具，写完就结束回合。",
	);
	const asked = await waitForText(() => capture(`${SESS}:steward`).includes("tab 提问 @1"), 180000);
	check("tab's ask_user reaches the steward as a card", asked, capture(`${SESS}:steward`).split("\n").filter((l) => l.includes("提问")).join(" / "));
	check(
		"the question text is visible",
		capture(`${SESS}:steward`).includes("用 A 还是 B"),
	);
	check(
		"the status bar advertises the pending question",
		capture(`${SESS}:steward`).includes("下一条 → @1 api-smoke"),
		capture(`${SESS}:steward`).split("\n").filter((l) => l.includes("下一条")).join(" / "),
	);

	// ---- 2. the user answers with a plain message -------------------------
	const before = assistantCount(stewardSessionFile());
	type(`${SESS}:steward`, "用 A，理由是运维熟");
	const delivered = await waitForText(() => capture(`${SESS}:steward`).includes("已送达 @1"), 30000);
	check("the answer is consumed and receipted in the steward", delivered);
	const reachedTab = await waitForText(() => capture(`${SESS}:tab`).includes("用 A，理由是运维熟"), 30000);
	check("the tab received the answer as a steer message", reachedTab, capture(`${SESS}:tab`).split("\n").filter((l) => l.includes("steer from dispatcher")).join(" / "));
	await sleep(4000);
	const after = assistantCount(stewardSessionFile());
	check(
		"the steward LLM ran zero times for the routed answer",
		after === before,
		`assistant messages before=${before} after=${after}`,
	);
	check(
		"the status bar stops advertising it",
		!capture(`${SESS}:steward`).includes("下一条 → @1"),
	);

	// ---- 3. @me is released to the steward model --------------------------
	type(`${SESS}:steward`, "@me 只回复两个字：收到");
	const replied = await waitForText(() => assistantCount(stewardSessionFile()) > after, 180000);
	check("@me reaches the steward model (assistant reply appended)", replied);

	// ---- 4. plain prompt with an empty board flows normally ---------------
	const beforePlain = assistantCount(stewardSessionFile());
	type(`${SESS}:steward`, "只回复两个字：好的");
	const replied2 = await waitForText(() => assistantCount(stewardSessionFile()) > beforePlain, 180000);
	check("plain prompt flows to the model when nothing is pending", replied2);
} finally {
	const failed = results.filter((r) => !r.ok).length;
	console.log(`\n${results.length - failed}/${results.length} checks passed`);
	if (process.env.PPS_SMOKE_KEEP !== "1") {
		try {
			sh(["kill-session", "-t", SESS]);
		} catch {
			/* already gone */
		}
		rmSync(ROOT, { recursive: true, force: true });
	} else {
		console.log(`kept: tmux session ${SESS}, ${ROOT}`);
	}
	process.exit(failed ? 1 : 0);
}
