import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	askOrigin,
	answerForTab,
	questionCardText,
	QuestionBoard,
	rebuildPending,
	receiptText,
	routeInput,
	type PendingQuestion,
} from "../questions.ts";
import { BREADCRUMB_ENTER } from "../templates.ts";
import { listMailFor, cleanExpired, type Mail } from "../mailbox.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-questions-"));
}

function makeBoard(...texts: string[]): QuestionBoard {
	const board = new QuestionBoard();
	texts.forEach((text, i) =>
		board.add({
			mailId: `m${i}`,
			tabSessionId: `sess-tab-${i}`,
			tabLabel: `api-000${i}`,
			tabProject: "api",
			text,
			at: "2026-11-05T00:00:00Z",
		}),
	);
	return board;
}

/* ------------------------------------------------------------------ */
/* Board                                                               */
/* ------------------------------------------------------------------ */

test("board numbers questions and defaults to the newest", () => {
	const board = makeBoard("A or B?", "which port?");
	assert.equal(board.size, 2);
	assert.equal(board.defaultTarget?.n, 2);
	assert.equal(board.defaultTarget?.text, "which port?");
	board.remove(2);
	assert.equal(board.defaultTarget?.n, 1);
	assert.equal(board.get(2), undefined);
});

test("statusText states the current default target and the escapes", () => {
	assert.equal(makeBoard("one").statusText(), "⚑ 下一条 → @1 api-0000 · @me 留给管家");
	const two = makeBoard("one", "two");
	assert.equal(
		two.statusText(),
		"⚑ 2 条待答：下一条 → @2 api-0001 · @1 答 api-0000 · @me 留给管家",
	);
	const empty = new QuestionBoard();
	assert.equal(empty.statusText(), undefined);
});

test("board.clear drops everything (session switch)", () => {
	const board = makeBoard("one", "two");
	board.clear();
	assert.equal(board.size, 0);
	assert.equal(board.defaultTarget, undefined);
	// numbering restarts: a rebuilt board seeds its own numbers anyway
	assert.equal(board.add({ mailId: "x", tabSessionId: "s", tabLabel: "l", tabProject: "p", text: "t", at: "" }).n, 1);
});

/* ------------------------------------------------------------------ */
/* Routing                                                             */
/* ------------------------------------------------------------------ */

test("no pending questions: complete passthrough (even @-prefixed)", () => {
	const board = new QuestionBoard();
	assert.deepEqual(routeInput("hello", board), { kind: "passthrough" });
	assert.deepEqual(routeInput("@me hello", board), { kind: "passthrough" });
	assert.deepEqual(routeInput("@2 hello", board), { kind: "passthrough" });
});

test("plain text answers the newest pending question", () => {
	const board = makeBoard("A or B?", "which port?");
	const r = routeInput("8080", board);
	assert.equal(r.kind, "answer");
	assert.equal(r.kind === "answer" && r.target.n, 2);
	assert.equal(r.kind === "answer" && r.text, "8080");
	assert.equal(r.kind === "answer" && r.explicit, false);
});

test("plain text keeps inner newlines intact", () => {
	const board = makeBoard("q");
	const r = routeInput("line1\nline2", board);
	assert.equal(r.kind === "answer" && r.text, "line1\nline2");
});

test("@me strips the prefix and hands the text to the steward LLM", () => {
	const board = makeBoard("q");
	const r = routeInput("@me 顺便看下 CI", board);
	assert.deepEqual(r, { kind: "mine", text: "顺便看下 CI" });
	assert.deepEqual(routeInput("@me", board), { kind: "notice", message: "用法：@me <要管家处理的内容>" });
});

test("@N answers that question; @N alone only switches the default target", () => {
	const board = makeBoard("first", "second");
	const answered = routeInput("@1 use postgres", board);
	assert.equal(answered.kind === "answer" && answered.target.n, 1);
	assert.equal(answered.kind === "answer" && answered.text, "use postgres");
	assert.equal(answered.kind === "answer" && answered.explicit, true);

	const selected = routeInput("@1", board);
	assert.equal(selected.kind === "select" && selected.target.n, 1);
	// after selecting, the default target follows it
	board.setDefault(1);
	const next = routeInput("plain answer", board);
	assert.equal(next.kind === "answer" && next.target.n, 1);
});

test("@N of an unknown or answered question is a notice, not a passthrough", () => {
	const board = makeBoard("first", "second");
	board.remove(1);
	const r = routeInput("@1 hello", board);
	assert.equal(r.kind, "notice");
	assert.match(r.kind === "notice" ? r.message : "", /没有挂起的 @1/);
	assert.match(r.kind === "notice" ? r.message : "", /@2 api-0001/);
});

test("routing never consumes input when the board is empty (regression: no dead loop)", () => {
	const board = new QuestionBoard();
	// Simulate the extension's own injected messages: they never reach routing
	// in index.ts (source filter), and even if they did, an empty board passes
	// everything through.
	assert.deepEqual(routeInput("[report from tab x]", board), { kind: "passthrough" });
});

/* ------------------------------------------------------------------ */
/* Texts                                                               */
/* ------------------------------------------------------------------ */

test("answerForTab keeps the [steer from dispatcher] marker and quotes the question", () => {
	const board = makeBoard("Should I use Postgres or MySQL for the queue?");
	const q = board.list()[0];
	const msg = answerForTab(q, "Postgres.", "steward");
	assert.match(msg, /^\[steer from dispatcher steward\] 回答你的问题「/);
	assert.match(msg, /Postgres\.$/);
	assert.match(msg, /Should I use Postgres or MySQL/);
});

test("answerForTab truncates long questions", () => {
	const board = makeBoard("x".repeat(200));
	const msg = answerForTab(board.list()[0], "ok", "steward");
	assert.ok(msg.length < 200, "summary must be truncated");
	assert.match(msg, /…」：ok$/);
});

test("card and receipt texts are self-explanatory for the LLM context", () => {
	const board = makeBoard("which port?");
	const q: PendingQuestion = board.list()[0];
	assert.equal(questionCardText(q), "[tab 提问 @1 · api-0000 (api)]\nwhich port?");
	const receipt = receiptText({
		n: 1,
		tabSessionId: "sess-tab-0",
		tabLabel: "api-0000",
		answer: "8080",
		at: "2026-11-05T00:00:00Z",
		delivered: true,
	});
	assert.match(receipt, /^已送达 @1（api-0000）\n8080$/);
	const failed = receiptText({
		n: 1,
		tabSessionId: "sess-tab-0",
		tabLabel: "api-0000",
		answer: "8080",
		at: "2026-11-05T00:00:00Z",
		delivered: false,
		error: "ECONNREFUSED",
	});
	assert.match(failed, /^送达失败 @1（api-0000）：ECONNREFUSED/);
});

/* ------------------------------------------------------------------ */
/* Tab side: askOrigin writes a question mail addressed to the origin  */
/* ------------------------------------------------------------------ */

const ENTER = {
	type: "custom",
	customType: BREADCRUMB_ENTER,
	data: { from: { cwd: "/origin", sessionId: "sess-origin", file: "/f.jsonl" }, at: "2026-11-05T00:00:00Z" },
};

test("askOrigin mails the question to the breadcrumb origin", () => {
	const dir = tempDir();
	try {
		const out = askOrigin(
			{
				question: "  A or B?  ",
				tabSessionId: "sess-tab-9",
				tabCwd: "/opt/workspace/coding/api",
				tabMeta: { v: 1, origin: { cwd: "/origin", sessionId: "sess-origin" }, label: "api-abc", mailbox: dir },
			},
			() => [ENTER],
		);
		assert.equal(out.ok, true);
		const mail = listMailFor(dir, "sess-origin");
		assert.equal(mail.length, 1);
		assert.equal(mail[0].kind, "question");
		assert.equal(mail[0].question?.text, "A or B?");
		assert.equal(mail[0].question?.tabSessionId, "sess-tab-9");
		assert.equal(mail[0].from.label, "api-abc");
		assert.equal(mail[0].from.project, "api");
		assert.equal(mail[0].report, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("askOrigin without a breadcrumb or env marker refuses (not a dispatched tab)", () => {
	const out = askOrigin(
		{ question: "?", tabSessionId: "s", tabCwd: "/x", tabMeta: null, mailboxDir: tempDir() },
		() => [],
	);
	assert.equal(out.ok, false);
	assert.match(out.message, /no dispatch breadcrumb/);
});

test("askOrigin falls back to the env marker when the breadcrumb is missing", () => {
	const dir = tempDir();
	try {
		const out = askOrigin(
			{
				question: "?",
				tabSessionId: "s",
				tabCwd: "/x",
				tabMeta: { v: 1, origin: { cwd: "/o", sessionId: "sess-env" }, label: "l", mailbox: dir },
			},
			() => [],
		);
		assert.equal(out.ok, true);
		assert.equal(listMailFor(dir, "sess-env").length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("askOrigin rejects an empty question", () => {
	const out = askOrigin({ question: "   ", tabSessionId: "s", tabCwd: "/x", tabMeta: null }, () => [ENTER]);
	assert.equal(out.ok, false);
});

/* ------------------------------------------------------------------ */
/* Rebuild after restart                                               */
/* ------------------------------------------------------------------ */

const card = (n: number, text = `q${n}`) => ({
	type: "custom_message",
	customType: "tab-question",
	details: {
		n,
		mailId: `m${n}`,
		tabSessionId: `sess-tab-${n}`,
		tabLabel: `api-000${n}`,
		tabProject: "api",
		text,
		at: "2026-11-05T00:00:00Z",
	},
});
const relay = (n: number, delivered: boolean) => ({
	type: "custom_message",
	customType: "tab-relay",
	details: { n, tabSessionId: `sess-tab-${n}`, tabLabel: `api-000${n}`, answer: "a", at: "", delivered },
});

test("rebuildPending keeps unanswered cards only", () => {
	const pending = rebuildPending([card(1), card(2), relay(1, true), card(3), relay(3, false)]);
	assert.deepEqual(pending.map((q) => q.n), [2, 3]);
});

test("rebuildPending ignores junk entries", () => {
	assert.deepEqual(rebuildPending([{}, null, { type: "message" }, { type: "custom_message", customType: "tab-question", details: { n: "x" } }]), []);
});

test("a rebuilt board routes like the original", () => {
	const board = new QuestionBoard();
	for (const q of rebuildPending([card(4), card(5), relay(4, true)])) board.seed(q);
	const r = routeInput("go with B", board);
	assert.equal(r.kind === "answer" && r.target.n, 5);
	assert.equal(r.kind === "answer" && r.target.tabSessionId, "sess-tab-5");
});

/* ------------------------------------------------------------------ */
/* Mailbox: question channel shares the report mailbox                 */
/* ------------------------------------------------------------------ */

const QUESTION_MAIL: Omit<Mail, "id"> = {
	kind: "question",
	originSessionId: "sess-abc",
	from: { label: "api-1234", project: "api" },
	question: { text: "A or B?", tabSessionId: "sess-tab-1" },
	at: "2026-11-05T00:00:00Z",
};

test("question mail is listed for its origin only", () => {
	const dir = tempDir();
	try {
		const written = listMailFor(dir, "sess-abc");
		assert.equal(written.length, 0);
		// write by hand to keep this test about reading
		writeFileSync(join(dir, "sess-abc-1-a.json"), JSON.stringify({ ...QUESTION_MAIL, id: "sess-abc-1-a" }));
		writeFileSync(join(dir, "sess-other-1-b.json"), JSON.stringify({ ...QUESTION_MAIL, id: "sess-other-1-b", originSessionId: "sess-other" }));
		const mine = listMailFor(dir, "sess-abc");
		assert.equal(mine.length, 1);
		assert.equal(mine[0].kind, "question");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("malformed question mail is dropped instead of blocking the queue", () => {
	const dir = tempDir();
	try {
		writeFileSync(join(dir, "sess-abc-2-c.json"), JSON.stringify({ id: "sess-abc-2-c", kind: "question", originSessionId: "sess-abc", from: { label: "l", project: "p" }, question: { text: "  ", tabSessionId: "s" }, at: "" }));
		writeFileSync(join(dir, "sess-abc-2-d.json"), JSON.stringify({ id: "sess-abc-2-d", kind: "question", originSessionId: "sess-abc", from: { label: "l", project: "p" }, question: { text: "ok?" }, at: "" }));
		assert.equal(listMailFor(dir, "sess-abc").length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("questions never expire while reports still do", () => {
	const dir = tempDir();
	try {
		const q = join(dir, "sess-abc-3-q.json");
		const r = join(dir, "sess-abc-3-r.json");
		writeFileSync(q, JSON.stringify({ ...QUESTION_MAIL, id: "sess-abc-3-q" }));
		writeFileSync(r, JSON.stringify({ id: "sess-abc-3-r", originSessionId: "sess-abc", from: { label: "l", project: "p" }, report: "done", at: "" }));
		const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
		utimesSync(q, old, old);
		utimesSync(r, old, old);
		assert.equal(cleanExpired(dir, 7 * 24 * 3600 * 1000), 1);
		assert.equal(listMailFor(dir, "sess-abc").length, 1); // the question survived
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
