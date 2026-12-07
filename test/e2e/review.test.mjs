// End-to-end: the real CLI and the real Pi agent, against a scripted model, a
// fake GitHub releases API and a fake forge, all served by this process.
// Needs `pi` on PATH, so it runs inside the image (see AGENTS.md):
//
//   docker run --rm -v "$PWD":/src -w /src -e DEPREVIEW_HOME=/src depreview:dev npm run test:e2e
//
// The scripted model does not reason. Each scenario replays fixed tool calls,
// which is enough to prove the harness: tools are offered, guards fire, the
// contract is enforced and the comment is published.

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(ROOT, "bin", "depreview.mjs");
const run = promisify(execFile);

let hasPi = true;
try {
	execFileSync("pi", ["--version"], { stdio: "ignore" });
} catch {
	hasPi = false;
}

const review = (over = {}) => ({
	dependencies: [{ name: "acme/widget", ecosystem: "docker", from_version: "1.0.0", to_version: "1.2.0", update_type: "minor", upstream_repo: "acme/widget" }],
	upstream_changes: [{ release: "v1.1.0", kind: "removed", summary: "The --legacy flag was removed", source_url: "https://github.com/acme/widget/releases/tag/v1.1.0", impact: "does_not_affect_repo", impact_evidence: "app.yaml:1-12 passes no --legacy flag" }],
	releases_reviewed: ["v1.1.0", "v1.2.0"],
	usage: [{ file: "app.yaml", lines: "12", what: "image acme/widget in StatefulSet widget" }],
	checks: [],
	not_verified: [],
	verdict: "PASS",
	risk: "low",
	confidence: "medium",
	summary: "Nothing in 1.1.0 or 1.2.0 touches what this repository uses.",
	next_steps: ["Check that a backup of the widget volume exists"],
	...over,
});

// What the model "says" at each step of a scenario; a step is the number of assistant messages so far.
const SCENARIOS = {
	pass: [
		[["release_notes", { repo: "acme/widget", from_version: "1.0.0", to_version: "1.2.0" }], ["bash", { command: "cat app.yaml" }]],
		[["submit_review", review()]],
	],
	"wrong-then-right": [
		[["submit_review", review()]],
		[["submit_review", review({ verdict: "FAIL", risk: "high" })]],
	],
	prose: [
		"The upgrade looks fine to me.",
		[["submit_review", review({ verdict: "INCONCLUSIVE", releases_reviewed: [], upstream_changes: [], not_verified: ["Release notes were not read"] })]],
	],
	web: [
		[["web_search", { query: "widget 1.2 upgrade guide", site: "example.com" }], ["web_fetch", { url: "https://example.com/widget/upgrading" }]],
		[["submit_review", review()]],
	],
	guards: [
		[["bash", { command: "git push origin HEAD" }]],
		[["bash", { command: "ls" }]],
		[["submit_review", review({ verdict: "INCONCLUSIVE", releases_reviewed: [], upstream_changes: [], not_verified: ["Ran out of turns"] })]],
	],
};

const state = { scenario: "pass", tools: [], comments: [], posted: 0, patched: 0, headSha: "", keenable: [] };
let callId = 0;

function modelReply(body) {
	if (!body.stream) return { json: { id: "x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } } };
	state.tools = (body.tools ?? []).map((t) => t.function?.name);
	const step = (body.messages ?? []).filter((m) => m.role === "assistant").length;
	const out = SCENARIOS[state.scenario][step] ?? "done";
	const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: body.model };
	const chunks = [{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: typeof out === "string" ? out : "" }, finish_reason: null }] }];
	if (typeof out !== "string") {
		out.forEach(([name, args], i) => chunks.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `call_${++callId}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] }));
	}
	chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: typeof out === "string" ? "stop" : "tool_calls" }] });
	chunks.push({ ...base, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } });
	return { sse: chunks };
}

const RELEASES = ["v1.2.0", "v1.1.0", "v1.0.0"].map((tag) => ({ tag_name: tag, name: tag, published_at: "2026-01-01T00:00:00Z", html_url: `https://github.com/acme/widget/releases/tag/${tag}`, body: `Notes for ${tag}`, prerelease: false, draft: false }));

let server;
let baseUrl;
before(async () => {
	server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const url = new URL(req.url, "http://x");
			const json = (value, status = 200) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(value));
			};
			if (url.pathname === "/v1/chat/completions") {
				const reply = modelReply(JSON.parse(raw));
				if (reply.json) return json(reply.json);
				res.writeHead(200, { "content-type": "text/event-stream" });
				for (const c of reply.sse) res.write(`data: ${JSON.stringify(c)}\n\n`);
				return res.end("data: [DONE]\n\n");
			}
			// A stand-in for Keenable, so no test searches the real web.
			if (url.pathname.startsWith("/keenable/v1/")) {
				state.keenable.push({ path: url.pathname.slice("/keenable".length), key: req.headers["x-api-key"] ?? null, title: req.headers["x-keenable-title"] ?? null, body: JSON.parse(raw) });
				if (url.pathname.includes("/search")) return json({ query: "q", mode: "pro", results: [{ title: "Upgrading widget", url: "https://example.com/widget/upgrading", snippet: "Excerpt about upgrading to 1.2", description: "" }] });
				return json({ results: [{ url: "https://example.com/widget/upgrading", title: "Upgrading widget", content: "Page text: 1.2 needs no manual steps.", total_chars: 36 }] });
			}
			if (url.pathname === "/gh/repos/acme/widget/releases") return json(url.searchParams.get("page") === "1" ? RELEASES : []);
			if (url.pathname === "/api/v1/repos/acme/infra/pulls/7") return json({ number: 7, head: { sha: state.headSha } });
			if (url.pathname === "/api/v1/repos/acme/infra/issues/7/comments" && req.method === "GET") return json(url.searchParams.get("page") === "1" ? state.comments : []);
			if (url.pathname === "/api/v1/repos/acme/infra/issues/7/comments" && req.method === "POST") {
				assert.equal(req.headers.authorization, "token forge-token");
				state.posted++;
				state.comments.push({ id: state.comments.length + 1, body: JSON.parse(raw).body });
				return json(state.comments.at(-1), 201);
			}
			const patch = /^\/api\/v1\/repos\/acme\/infra\/issues\/comments\/(\d+)$/.exec(url.pathname);
			if (patch && req.method === "PATCH") {
				state.patched++;
				state.comments[Number(patch[1]) - 1].body = JSON.parse(raw).body;
				return json(state.comments[Number(patch[1]) - 1]);
			}
			json({ message: "not found" }, 404);
		});
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

function makeRepo() {
	const dir = mkdtempSync(join(tmpdir(), "depreview-e2e-repo-"));
	const g = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });
	const manifest = (v) => `apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: widget\nspec:\n  serviceName: widget\n  template:\n    spec:\n      containers:\n        - name: widget\n          args: ["--data", "/data"]\n          image: acme/widget:${v}\n`;
	g("init", "-q", "-b", "main");
	writeFileSync(join(dir, "app.yaml"), manifest("1.0.0"));
	g("add", "-A");
	g("commit", "-q", "-m", "init");
	g("checkout", "-q", "-b", "renovate/widget-1.x");
	writeFileSync(join(dir, "app.yaml"), manifest("1.2.0"));
	g("commit", "-q", "-am", "update widget to 1.2.0");
	const head = g("rev-parse", "HEAD").toString().trim();
	execFileSync("chmod", ["-R", "a+rX", dir]);
	// On a runner the checkout belongs to another user than the job's; Git is strict about that.
	if (process.getuid?.() === 0) execFileSync("chown", ["-R", "12345:12345", dir]);
	return { dir, head };
}

async function reviewAndPublish(scenario, extraEnv = {}) {
	const repo = makeRepo();
	const out = mkdtempSync(join(tmpdir(), "depreview-e2e-out-"));
	Object.assign(state, { scenario, tools: [], headSha: repo.head });
	const env = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		DEPREVIEW_HOME: process.env.DEPREVIEW_HOME || ROOT,
		DEPREVIEW_OUT: out,
		DEPREVIEW_LLM_BASE_URL: `${baseUrl}/v1`,
		DEPREVIEW_LLM_MODEL: "scripted",
		DEPREVIEW_LLM_API_KEY: "model-key",
		DEPREVIEW_LLM_WAIT_SECONDS: "30",
		DEPREVIEW_GITHUB_API: `${baseUrl}/gh`,
		DEPREVIEW_KEENABLE_API: `${baseUrl}/keenable`,
		DEPREVIEW_VALIDATE_CMD: "test -f app.yaml",
		DEPREVIEW_TIMEOUT: "120",
		GITHUB_REPOSITORY: "acme/infra",
		...extraEnv,
	};
	const reviewed = await run("node", [CLI, "review", "--repo", repo.dir, "--base", "main", "--head", "renovate/widget-1.x", "--title", "Update acme/widget to 1.2.0", "--pr", "7"], { env });
	const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
	const published = await run("node", [CLI, "publish", "--pr", "7"], { env: { ...env, DEPREVIEW_API_URL: `${baseUrl}/api/v1`, DEPREVIEW_TOKEN: "forge-token" } });
	const events = existsSync(join(out, "events.jsonl")) ? readFileSync(join(out, "events.jsonl"), "utf8") : "";
	return { result, events, log: reviewed.stderr + published.stderr, repo };
}

test("a review is researched, recorded and published as one comment", { skip: !hasPi && "pi is not installed" }, async () => {
	state.comments = [];
	const { result, events, repo } = await reviewAndPublish("pass");
	for (const tool of ["bash", "read", "release_notes", "release_note", "image_source", "web_search", "web_fetch", "submit_review"]) assert.ok(state.tools.includes(tool), `the model is offered ${tool}`);
	assert.ok(!state.tools.includes("write") && !state.tools.includes("edit"), "the model is not offered tools that change files");
	assert.equal(result.review.verdict, "PASS");
	assert.equal(result.sha, repo.head);
	assert.deepEqual(result.update, { class: "minor", stateful: ["StatefulSet/widget"], files: ["app.yaml"] });
	assert.equal(result.validation.exitCode, 0);
	assert.deepEqual(result.agent.releasesFetched, [{ repo: "acme/widget", tags: ["v1.1.0", "v1.2.0"], truncated: [] }]);
	assert.match(events, /Notes for v1\.1\.0/, "the release notes reached the model");
	assert.equal(state.comments.length, 1);
	assert.match(state.comments[0].body, /Dependency review: PASS/);
	assert.match(state.comments[0].body, /Stateful workload/);
	assert.match(state.comments[0].body, /Release notes served by the harness: 2/);

	// A second run on the same pull request updates the comment instead of adding one.
	await reviewAndPublish("pass");
	assert.equal(state.comments.length, 1);
	assert.ok(state.patched >= 1);
});

test("web search and page reading go through Keenable and are counted in the comment", { skip: !hasPi && "pi is not installed" }, async () => {
	Object.assign(state, { comments: [], keenable: [] });
	const { result, events } = await reviewAndPublish("web");
	assert.deepEqual(state.keenable.map((k) => [k.path, k.key, k.title]), [["/v1/search/public", null, "depreview"], ["/v1/fetch/public", null, "depreview"]]);
	assert.equal(state.keenable[0].body.disable_cards, true, "no generated answers: the only model is the local one");
	assert.match(events, /Excerpt about upgrading to 1\.2/, "the search results reached the model");
	assert.match(events, /Page text: 1\.2 needs no manual steps/, "the page reached the model");
	assert.deepEqual(result.agent.web, { searches: 1, fetched: ["https://example.com/widget/upgrading"] });
	assert.match(state.comments[0].body, /1 web search · 1 web page read/);

	// With a key the keyed paths are used.
	state.keenable = [];
	await reviewAndPublish("web", { DEPREVIEW_KEENABLE_API_KEY: "keen_e2e" });
	assert.deepEqual(state.keenable.map((k) => [k.path, k.key]), [["/v1/search", "keen_e2e"], ["/v1/fetch", "keen_e2e"]]);
});

test("web search can be switched off", { skip: !hasPi && "pi is not installed" }, async () => {
	Object.assign(state, { comments: [], keenable: [] });
	const { result } = await reviewAndPublish("pass", { DEPREVIEW_WEB_SEARCH: "off" });
	assert.ok(!state.tools.includes("web_search") && !state.tools.includes("web_fetch"));
	assert.ok(state.tools.includes("release_notes"));
	assert.equal(result.review.verdict, "PASS");
	assert.equal(state.keenable.length, 0);
});

test("a verdict the evidence does not allow is rejected until it is fixed", { skip: !hasPi && "pi is not installed" }, async () => {
	state.comments = [];
	const { result } = await reviewAndPublish("wrong-then-right", { DEPREVIEW_VALIDATE_CMD: "echo 'render failed: logs not allowed'; exit 3" });
	assert.equal(result.validation.exitCode, 3);
	assert.equal(result.agent.rejected, 1, "PASS was refused once because validation failed");
	assert.equal(result.review.verdict, "FAIL");
	assert.match(state.comments[0].body, /Dependency review: FAIL/);
	assert.match(state.comments[0].body, /render failed: logs not allowed/);
});

test("a model that answers in prose is sent back to submit", { skip: !hasPi && "pi is not installed" }, async () => {
	state.comments = [];
	const { result } = await reviewAndPublish("prose");
	assert.equal(result.review.verdict, "INCONCLUSIVE");
});

test("write attempts and work beyond the turn budget are refused", { skip: !hasPi && "pi is not installed" }, async () => {
	state.comments = [];
	const { result, events } = await reviewAndPublish("guards", { DEPREVIEW_MAX_TURNS: "1" });
	assert.match(events, /This reviewer is read-only/);
	assert.match(events, /turn budget for this review is used up/);
	assert.equal(result.review.verdict, "INCONCLUSIVE");
});

test("a pull request that moved on is not given a stale review", { skip: !hasPi && "pi is not installed" }, async () => {
	state.comments = [];
	const repo = makeRepo();
	const out = mkdtempSync(join(tmpdir(), "depreview-e2e-out-"));
	writeFileSync(join(out, "result.json"), JSON.stringify({ schema: 1, sha: repo.head, review: review(), update: { class: "minor", stateful: [], files: [] }, validation: null, agent: null, error: null }));
	state.headSha = "f".repeat(40);
	const { stderr } = await run("node", [CLI, "publish", "--pr", "7"], { env: { PATH: process.env.PATH, DEPREVIEW_OUT: out, GITHUB_REPOSITORY: "acme/infra", DEPREVIEW_API_URL: `${baseUrl}/api/v1`, DEPREVIEW_TOKEN: "forge-token" } });
	assert.match(stderr, /not publishing a stale review/);
	assert.equal(state.comments.length, 0);
});

test("an unreachable model produces a 'no result' comment, not a failure", async () => {
	state.comments = [];
	const { result } = await reviewAndPublish("pass", { DEPREVIEW_LLM_BASE_URL: "http://127.0.0.1:9/v1", DEPREVIEW_LLM_WAIT_SECONDS: "1" });
	assert.equal(result.error, "model_unavailable");
	assert.equal(result.review, null);
	assert.match(state.comments[0].body, /no result/);
	assert.match(state.comments[0].body, /test -f app\.yaml.*passed/, "the validation result is still reported");
});

test("a fault inside the review is reported in the comment and does not fail the job", async () => {
	state.comments = [];
	// A home directory without the agent's files makes the review step fail after the model answered.
	const { result, log } = await reviewAndPublish("pass", { DEPREVIEW_HOME: mkdtempSync(join(tmpdir(), "depreview-e2e-empty-")) });
	assert.equal(result.error, "internal");
	assert.match(log, /::error::depreview: the review failed internally/);
	assert.match(state.comments[0].body, /no result/);
	assert.match(state.comments[0].body, /fault in the tool/);
});

test("credentials left in the checkout stop the review", async () => {
	const repo = makeRepo();
	execFileSync("git", ["-c", "safe.directory=*", "-C", repo.dir, "config", "http.https://example.com/.extraheader", "AUTHORIZATION: basic abc"]);
	const env = { PATH: process.env.PATH, DEPREVIEW_LLM_BASE_URL: `${baseUrl}/v1`, DEPREVIEW_LLM_MODEL: "scripted", DEPREVIEW_LLM_API_KEY: "k", DEPREVIEW_OUT: mkdtempSync(join(tmpdir(), "depreview-e2e-out-")) };
	await assert.rejects(run("node", [CLI, "review", "--repo", repo.dir, "--base", "main"], { env }), (e) => e.code === 2 && /persist-credentials/.test(e.stderr));
});
