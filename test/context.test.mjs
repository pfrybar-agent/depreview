import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changedLines, classifyUpdate, statefulWorkloads } from "../lib/context.mjs";

const imageDiff = `diff --git a/apps/hoarder.yaml b/apps/hoarder.yaml
--- a/apps/hoarder.yaml
+++ b/apps/hoarder.yaml
@@ -19 +19 @@ spec:
-          image: getmeili/meilisearch:v1.56.1
+          image: getmeili/meilisearch:v1.59.0
`;

test("classifies an update from the diff", () => {
	assert.equal(classifyUpdate(imageDiff), "minor");
	assert.equal(classifyUpdate("-      version: 40.3.0\n+      version: 43.0.0\n"), "major");
	assert.equal(classifyUpdate(`-  image: a/b@sha256:${"a".repeat(64)}\n+  image: a/b@sha256:${"b".repeat(64)}\n`), "digest");
	assert.equal(classifyUpdate("-foo\n+bar\n"), "other");
});

test("the largest change in a grouped diff wins", () => {
	const diff = "-  a: 1.2.3\n-  b: 2.0.0\n+  a: 1.2.4\n+  b: 3.0.0\n";
	assert.equal(classifyUpdate(diff), "major");
});

test("Renovate's own classification in the description is preferred", () => {
	assert.equal(classifyUpdate(imageDiff, "| getmeili/meilisearch | patch | `v1.56.1` -> `v1.59.0` |"), "patch");
});

test("reads changed line ranges per file", () => {
	assert.deepEqual(changedLines(imageDiff).get("apps/hoarder.yaml"), [[19, 19]]);
});

test("finds the stateful workload a change falls into, and only that one", () => {
	const dir = mkdtempSync(join(tmpdir(), "depreview-test-"));
	const doc = (kind, name, extra = "") => `apiVersion: apps/v1\nkind: ${kind}\nmetadata:\n  name: ${name}\nspec:\n  template:\n    spec:\n      containers:\n        - image: x:1\n${extra}`;
	writeFileSync(join(dir, "a.yaml"), [doc("Deployment", "web"), doc("StatefulSet", "db"), doc("Deployment", "files", "      volumes:\n        - name: data\n          persistentVolumeClaim:\n            claimName: data\n")].join("---\n"));
	const diffAt = (line) => `+++ b/a.yaml\n@@ -${line} +${line} @@\n-x\n+y\n`;
	assert.deepEqual(statefulWorkloads(dir, diffAt(9)), []);
	assert.deepEqual(statefulWorkloads(dir, diffAt(19)), ["StatefulSet/db"]);
	assert.deepEqual(statefulWorkloads(dir, diffAt(29)), ["Deployment/files"]);
});
