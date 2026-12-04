// A complete, valid review used across the tests.
export const sample = (over = {}) => ({
	dependencies: [{ name: "getmeili/meilisearch", ecosystem: "docker", from_version: "v1.56.1", to_version: "v1.59.0", update_type: "minor", upstream_repo: "meilisearch/meilisearch" }],
	upstream_changes: [],
	releases_reviewed: ["v1.57.0", "v1.58.0", "v1.59.0"],
	usage: [{ file: "apps/hoarder.yaml", lines: "34", what: "image tag" }],
	checks: [],
	not_verified: [],
	verdict: "PASS",
	risk: "low",
	confidence: "medium",
	summary: "No breaking changes in the range.",
	next_steps: [],
	...over,
});
