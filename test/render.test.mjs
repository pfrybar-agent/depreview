import assert from "node:assert/strict";
import { test } from "node:test";
import { MARKER, inline, render } from "../lib/render.mjs";
import { sample } from "./fixtures.mjs";

const result = (over = {}) => ({ schema: 1, sha: "81a0af4a847e7eb7", model: "vllm/qwen", seconds: 300, update: { class: "minor", stateful: [], files: [] }, validation: null, agent: { turns: 9, usage: { input: 20000, output: 500, cacheRead: 60000 }, releasesFetched: [{ repo: "meilisearch/meilisearch", tags: ["v1.57.0"], truncated: [] }] }, review: sample(), error: null, ...over });

test("a review renders with its marker, verdict and advisory footer", () => {
	const md = render(result());
	assert.ok(md.startsWith(MARKER));
	assert.match(md, /Dependency review: PASS/);
	assert.match(md, /getmeili\/meilisearch/);
	assert.match(md, /Advisory only/);
	assert.match(md, /`81a0af4a84`/);
	assert.match(md, /80k input tokens/);
});

test("model text cannot break out of the layout", () => {
	const hostile = "ok <!-- depreview --> | cell\n## heading <img src=x> @paul ![x](y) #12";
	const out = inline(hostile);
	assert.ok(!out.includes("<!--") && !out.includes("\n") && !out.includes("<img"));
	assert.ok(out.includes("\\|") && !/@paul/.test(out) && !/#12/.test(out));
	const review = sample({ summary: hostile, not_verified: [hostile] });
	assert.equal(render(result({ review })).split(MARKER).length, 2);
});

test("only http links are emitted", () => {
	const review = sample({ upstream_changes: [{ release: "v1", kind: "breaking", summary: "s", source_url: "https://example.com/a)b", impact: "does_not_affect_repo", impact_evidence: "e" }] });
	assert.ok(!render(result({ review })).includes("](https://example.com/a)b"));
});

test("a stateful workload adds a reminder without changing the verdict", () => {
	const md = render(result({ update: { class: "minor", stateful: ["StatefulSet/hoarder"], files: [] } }));
	assert.match(md, /Stateful workload/);
	assert.match(md, /Dependency review: PASS/);
});

test("a failed validation shows its output", () => {
	const md = render(result({ validation: { command: "sh scripts/validate.sh", exitCode: 1, timedOut: false, seconds: 12, outputTail: "additional properties 'logs' not allowed" }, review: sample({ verdict: "FAIL" }) }));
	assert.match(md, /failed \(exit 1\)/);
	assert.match(md, /additional properties/);
});

test("a run without a review still renders a comment", () => {
	const md = render(result({ review: null, error: "model_unavailable", detail: "no answer for 600 seconds" }));
	assert.match(md, /no result/);
	assert.match(md, /model did not answer/);
});
