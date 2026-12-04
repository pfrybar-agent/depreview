import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRules, downgrade, validateShape } from "../lib/contract.mjs";
import { sample } from "./fixtures.mjs";

const change = (over) => ({ release: "v41.0.0", kind: "breaking", summary: "logs renamed", source_url: "https://example.com/r", impact: "affects_repo", impact_evidence: "a.yaml:3", ...over });

test("a complete review has the right shape", () => {
	assert.deepEqual(validateShape(sample()), []);
});

test("shape problems are reported, not thrown", () => {
	assert.ok(validateShape(null).length > 0);
	assert.ok(validateShape(sample({ verdict: "MAYBE" })).some((p) => p.includes("verdict")));
	assert.ok(validateShape(sample({ dependencies: [] })).some((p) => p.includes("dependencies")));
	assert.ok(validateShape(sample({ upstream_changes: [change({ source_url: "javascript:alert(1)" })] })).some((p) => p.includes("source_url")));
});

test("PASS is refused when the harness's validation failed", () => {
	assert.ok(checkRules(sample(), { validation: { exitCode: 1, timedOut: false } }).length > 0);
	assert.deepEqual(checkRules(sample(), { validation: { exitCode: 0, timedOut: false } }), []);
});

test("PASS is refused with a breaking change that affects the repository or was not checked", () => {
	assert.ok(checkRules(sample({ upstream_changes: [change()] })).length > 0);
	assert.ok(checkRules(sample({ upstream_changes: [change({ impact: "unknown" })] })).length > 0);
	assert.deepEqual(checkRules(sample({ upstream_changes: [change({ impact: "does_not_affect_repo" })] })), []);
});

test("PASS is allowed with things that cannot be seen from a repository", () => {
	const review = sample({
		upstream_changes: [change({ kind: "new_requirement", impact: "unknown", summary: "needs Kubernetes 1.30" })],
		not_verified: ["cluster version", "data migration of the existing volume"],
	});
	assert.deepEqual(checkRules(review), []);
});

test("PASS needs release notes to have been read, except for digest bumps", () => {
	assert.ok(checkRules(sample({ releases_reviewed: [] })).length > 0);
	const digest = sample({ releases_reviewed: [] });
	digest.dependencies[0].update_type = "digest";
	assert.deepEqual(checkRules(digest), []);
});

test("FAIL needs evidence and INCONCLUSIVE needs a reason", () => {
	assert.ok(checkRules(sample({ verdict: "FAIL" })).length > 0);
	assert.deepEqual(checkRules(sample({ verdict: "FAIL", upstream_changes: [change()] })), []);
	assert.deepEqual(checkRules(sample({ verdict: "FAIL" }), { validation: { exitCode: 1, timedOut: false } }), []);
	assert.ok(checkRules(sample({ verdict: "INCONCLUSIVE" })).length > 0);
});

test("usage must name files that exist", () => {
	assert.ok(checkRules(sample(), { fileExists: () => false }).length > 0);
	assert.deepEqual(checkRules(sample(), { fileExists: () => true }), []);
});

test("a downgraded review is inconclusive and says why", () => {
	const d = downgrade(sample(), ["PASS is not allowed."]);
	assert.equal(d.verdict, "INCONCLUSIVE");
	assert.match(d.not_verified[0], /PASS is not allowed/);
	assert.deepEqual(checkRules(d), []);
});
