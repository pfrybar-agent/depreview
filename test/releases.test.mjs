import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { parseImage } from "../lib/image-source.mjs";
import { ReleaseError, checkRepo, releaseNote, releaseNotesRange, selectRange } from "../lib/releases.mjs";

const rel = (tag, body = `notes for ${tag}`, extra = {}) => ({ tag_name: tag, name: tag, published_at: "2026-01-01T00:00:00Z", html_url: `https://github.com/acme/widget/releases/tag/${tag}`, body, prerelease: false, draft: false, ...extra });
const RELEASES = [rel("v1.3.0"), rel("v1.2.0", `intro\n${"x".repeat(70000)}\nBREAKING: the old flag was removed`), rel("v1.2.0-rc.1", "rc", { prerelease: true }), rel("v1.1.1"), rel("v1.1.0"), rel("chart-9.0.0"), rel("v1.0.0")];

let server;
before(async () => {
	server = http.createServer((req, res) => {
		const url = new URL(req.url, "http://x");
		res.setHeader("content-type", "application/json");
		if (url.pathname === "/repos/acme/widget/releases") return res.end(JSON.stringify(url.searchParams.get("page") === "1" ? RELEASES : []));
		if (url.pathname === "/repos/acme/empty/releases") return res.end("[]");
		const m = /^\/repos\/acme\/widget\/releases\/tags\/(.+)$/.exec(url.pathname);
		const hit = m && RELEASES.find((r) => r.tag_name === decodeURIComponent(m[1]));
		if (hit) return res.end(JSON.stringify(hit));
		res.statusCode = 404;
		res.end("{}");
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	process.env.DEPREVIEW_GITHUB_API = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test("accepts owner/name and GitHub URLs, rejects anything else", () => {
	assert.equal(checkRepo("https://github.com/acme/widget.git"), "acme/widget");
	assert.throws(() => checkRepo("acme"), ReleaseError);
	assert.throws(() => checkRepo("acme/widget/../../x"), ReleaseError);
});

test("selects every release in the range, oldest first, in the target's tag family", () => {
	const all = RELEASES.map((r) => ({ tag: r.tag_name, prerelease: r.prerelease }));
	assert.deepEqual(selectRange(all, "1.0.0", "1.2.0").map((r) => r.tag), ["v1.1.0", "v1.1.1", "v1.2.0"]);
	assert.deepEqual(selectRange(all, "8.0.0", "9.0.0", "chart-").map((r) => r.tag), ["chart-9.0.0"]);
});

test("returns all notes in one text and reports what it served", async () => {
	const r = await releaseNotesRange("acme/widget", "v1.0.0", "v1.2.0");
	assert.deepEqual(r.tags, ["v1.1.0", "v1.1.1", "v1.2.0"]);
	assert.match(r.text, /notes for v1\.1\.1/);
	assert.deepEqual(r.truncated, ["v1.2.0"]);
	assert.match(r.text, /BREAKING: the old flag was removed/, "interesting lines from the truncated part are kept");
});

test("explains itself when there is nothing to return", async () => {
	assert.match((await releaseNotesRange("acme/empty", "1", "2")).text, /publishes no GitHub releases/);
	assert.match((await releaseNotesRange("acme/widget", "5.0.0", "6.0.0")).text, /No release of acme\/widget/);
	await assert.rejects(releaseNotesRange("acme/missing", "1", "2"), /not found/);
});

test("pages through a single long release note", async () => {
	const first = await releaseNote("acme/widget", "v1.2.0");
	assert.match(first, /more characters: call again with offset 20000/);
	await assert.rejects(releaseNote("acme/widget", "v9.9.9"), /no release tagged/);
});

test("splits image references", () => {
	assert.deepEqual(parseImage("getmeili/meilisearch:v1.59.0"), { registry: "docker.io", repository: "getmeili/meilisearch", reference: "v1.59.0" });
	assert.deepEqual(parseImage("nginx"), { registry: "docker.io", repository: "library/nginx", reference: "latest" });
	assert.deepEqual(parseImage("ghcr.io/karakeep-app/karakeep:0.35.0"), { registry: "ghcr.io", repository: "karakeep-app/karakeep", reference: "0.35.0" });
	assert.equal(parseImage(`registry.local:5000/a/b:1@sha256:${"a".repeat(64)}`).reference, `sha256:${"a".repeat(64)}`);
});
