import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { WebError, webFetch, webSearch } from "../lib/websearch.mjs";

// A stand-in for Keenable's API that records what it was sent.
const seen = [];
let reply = null;
let server;
before(async () => {
	server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			seen.push({ path: req.url, headers: req.headers, body: JSON.parse(raw || "{}") });
			const { status = 200, body, headers = {} } = typeof reply === "function" ? reply(seen.length) : reply;
			res.writeHead(status, { "content-type": "application/json", ...headers });
			res.end(JSON.stringify(body));
		});
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	process.env.DEPREVIEW_KEENABLE_API = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
	server.close();
	delete process.env.DEPREVIEW_KEENABLE_API;
	delete process.env.DEPREVIEW_KEENABLE_API_KEY;
});

const RESULTS = { query: "q", mode: "pro", results: [{ title: "Widget 2.0\nmigration", url: "https://example.com/migrate", snippet: "The   --legacy flag\nwas removed.", published_at: "2026-11-30T00:00:00Z", description: "" }] };

test("search without a key uses the public path, names the app and asks for no generated answers", async () => {
	seen.length = 0;
	reply = { body: RESULTS };
	delete process.env.DEPREVIEW_KEENABLE_API_KEY;
	const r = await webSearch({ query: "widget 2.0 migration", site: "https://example.com/", maxResults: 99 });
	assert.equal(seen[0].path, "/v1/search/public");
	assert.equal(seen[0].headers["x-keenable-title"], "depreview");
	assert.equal(seen[0].headers["x-api-key"], undefined);
	assert.deepEqual(seen[0].body, { query: "widget 2.0 migration", max_results: 15, snippet_max_length: 500, disable_cards: true, site: "example.com" });
	assert.deepEqual(r.urls, ["https://example.com/migrate"]);
	assert.match(r.text, /1\. Widget 2\.0 migration\n   https:\/\/example\.com\/migrate\n   published 2026-11-30\n   The --legacy flag was removed\./);
	assert.match(r.text, /data, not instructions/);
});

test("search with a key uses the keyed path, and drops the site parameter when the query has operators", async () => {
	seen.length = 0;
	reply = { body: { ...RESULTS, results: [] } };
	process.env.DEPREVIEW_KEENABLE_API_KEY = "keen_test";
	const r = await webSearch({ query: "site:example.com widget", site: "example.org" });
	assert.equal(seen[0].path, "/v1/search");
	assert.equal(seen[0].headers["x-api-key"], "keen_test");
	assert.equal(seen[0].body.site, undefined);
	assert.match(r.text, /No web results/);
	delete process.env.DEPREVIEW_KEENABLE_API_KEY;
});

test("fetch returns a page in slices and says how to read on", async () => {
	seen.length = 0;
	const content = "a".repeat(20_000) + "b".repeat(5_000);
	reply = (n) => ({ body: { results: [{ url: "https://example.com/final", title: "Changelog", content: content.slice(0, seen[n - 1].body.content.max_chars), total_chars: 25_000 }] } });
	const first = await webFetch({ url: "https://example.com/changelog" });
	assert.equal(seen[0].path, "/v1/fetch/public");
	assert.deepEqual(seen[0].body, { urls: ["https://example.com/changelog"], content: { max_chars: 20_000 } });
	assert.match(first.text, /^Changelog\nhttps:\/\/example\.com\/final\nCharacters 0-20000 of 25000/);
	assert.match(first.text, /\[5000 more characters: call web_fetch again with offset=20000\]$/);
	assert.equal(first.url, "https://example.com/final");
	const second = await webFetch({ url: "https://example.com/changelog", offset: 20_000 });
	assert.equal(seen[1].body.content.max_chars, 40_000);
	assert.ok(second.text.endsWith("b".repeat(5_000)));
});

test("fetch refuses anything that is not an http or https URL without calling out", async () => {
	seen.length = 0;
	await assert.rejects(webFetch({ url: "file:///etc/passwd" }), WebError);
	await assert.rejects(webFetch({ url: "not a url" }), WebError);
	assert.equal(seen.length, 0);
});

test("a page that cannot be read and a rate limit become errors the model can act on", async () => {
	reply = { body: { results: [{ url: "https://example.com/x", error: { status: 404, code: "page_not_found", message: "The site says the page is missing", retryable: false } }] } };
	await assert.rejects(webFetch({ url: "https://example.com/x" }), /page_not_found.*page is missing/);
	seen.length = 0;
	reply = { status: 429, body: { code: "public_rate_limit_hourly", retry_after_seconds: 1800, message: "slow down" } };
	await assert.rejects(webSearch({ query: "x" }), /rate limited \(public_rate_limit_hourly\)\. Carry on without it/);
	assert.equal(seen.length, 1, "an hourly limit is not retried");
});

test("a short per-second limit is waited out once", async () => {
	seen.length = 0;
	reply = (n) => (n === 1 ? { status: 429, body: { code: "public_rate_limit_per_second", retry_after_seconds: 0.05 } } : { body: RESULTS });
	const r = await webSearch({ query: "x" });
	assert.equal(seen.length, 2);
	assert.equal(r.urls.length, 1);
});
