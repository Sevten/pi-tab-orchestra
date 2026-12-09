import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildNewWindowArgs,
	buildWindowCommand,
	insideTmux,
	parseListWindows,
	sanitizeLabel,
	unmanagedPiWindows,
	currentWindowId,
	shQuote,
} from "../infra/tabs.ts";

test("insideTmux: keyed off TMUX env", () => {
	assert.equal(insideTmux({ TMUX: "/tmp/x,1,2" }), true);
	assert.equal(insideTmux({}), false);
	assert.equal(insideTmux({ TMUX_PANE: "%3" }), false);
});

test("sanitizeLabel: keeps [A-Za-z0-9._-], collapses the rest", () => {
	assert.equal(sanitizeLabel("web app"), "web-app");
	assert.equal(sanitizeLabel("服务端/api:v2"), "api-v2");
	assert.equal(sanitizeLabel("---"), "tab"); // fully stripped falls back
	assert.equal(sanitizeLabel("a.b-c_d"), "a.b-c_d");
});

test("shQuote: single-quoted; rejects embedded quotes", () => {
	assert.equal(shQuote("plain"), "'plain'");
	assert.throws(() => shQuote("can't"));
});

test("buildWindowCommand: env assignments then exec pi, all single-quoted", () => {
	const cmd = buildWindowCommand({
		cwd: "/p",
		label: "l",
		piArgs: ["--session", "/p/s.jsonl"],
		envJson: { PI_TAB_ORCHESTRA_TAB: '{"v":1}' },
	});
	assert.equal(cmd, `PI_TAB_ORCHESTRA_TAB='{"v":1}' exec pi '--session' '/p/s.jsonl'`);
});

test("buildNewWindowArgs: -d detached, -c cwd, -n sanitized label, command last", () => {
	const args = buildNewWindowArgs({ cwd: "/p", label: "Web App", piArgs: ["--session", "/p/s.jsonl"] });
	// -d: never steal the user's foreground window on dispatch (§3.3.1 ⑧).
	// Command must be the LAST arg: tmux treats everything after the first
	// non-flag token as the window command.
	assert.deepEqual(args, [
		"new-window",
		"-d",
		"-c",
		"/p",
		"-n",
		"Web-App",
		"-P",
		"-F",
		"#{window_id}\t#{pane_id}",
		"exec pi '--session' '/p/s.jsonl'",
	]);
});

test("parseListWindows: tab-separated fields", () => {
	const out = [
		"@1\t%2\t0\tmain\t0\t1\tbash\t/home/u",
		"@3\t%5\t1\tapi-abc\t0\t0\tnode\t/opt/p",
	].join("\n");
	const wins = parseListWindows(out);
	assert.equal(wins.length, 2);
	assert.deepEqual(wins[1], {
		windowId: "@3",
		paneId: "%5",
		index: 1,
		name: "api-abc",
		dead: false,
		active: false,
		currentCommand: "node",
		currentPath: "/opt/p",
	});
});

test("unmanagedPiWindows: pi/node windows without a record, active one included", () => {
	const alive = [
		{ windowId: "@0", paneId: "%1", index: 0, name: "fish", dead: false, active: true, currentCommand: "fish", currentPath: "/h" },
		{ windowId: "@1", paneId: "%2", index: 1, name: "pi-skill-repo", dead: false, active: false, currentCommand: "pi", currentPath: "/opt/a" },
		{ windowId: "@2", paneId: "%3", index: 2, name: "managed", dead: false, active: false, currentCommand: "pi", currentPath: "/opt/b" },
		{ windowId: "@3", paneId: "%4", index: 3, name: "origin", dead: false, active: true, currentCommand: "node", currentPath: "/opt/c" },
		{ windowId: "@4", paneId: "%5", index: 4, name: "dead", dead: true, active: false, currentCommand: "pi", currentPath: "/opt/d" },
	];
	const out = unmanagedPiWindows(alive, ["@2"]);
	// @1: unmanaged pi; @3: the active origin window itself (pi may report as node)
	assert.deepEqual(out.map((w) => w.windowId), ["@1", "@3"]);
	// once the origin is resolved via $TMUX_PANE it is excluded from guessing
	assert.deepEqual(unmanagedPiWindows(alive, ["@2"], "@3").map((w) => w.windowId), ["@1"]);
});

test("currentWindowId: resolves via $TMUX_PANE, falls back to active client", async () => {
	const mk = (stdout: string) => async (args: string[]) => ({ ok: true, stdout, stderr: "" });
	const withPane = mk("@7\n");
	assert.equal(await currentWindowId(withPane, { TMUX_PANE: "%5" }), "@7");
	// no TMUX_PANE: bare display-message (current client)
	const seen: string[][] = [];
	await currentWindowId(
		async (args) => {
				seen.push(args);
				return { ok: true, stdout: "@2\n", stderr: "" };
		},
		{},
	);
	assert.deepEqual(seen, [["display-message", "-p", "#{window_id}"]]);
	// failure -> undefined
	assert.equal(
		await currentWindowId(async () => ({ ok: false, stdout: "", stderr: "no client" }), { TMUX_PANE: "%5" }),
		undefined,
	);
});

test("parseListWindows: skips malformed lines", () => {
	assert.equal(parseListWindows("garbage\n@1\t%1\t0\tx\t0\t0\tzsh\t/h\n").length, 1);
});
