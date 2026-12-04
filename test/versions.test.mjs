import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, inRange, parseVersion, updateType } from "../lib/versions.mjs";

const v = parseVersion;

test("parses plain, prefixed and suffixed tags", () => {
	assert.deepEqual(v("v1.59.0").nums, [1, 59, 0]);
	assert.equal(v("chart-2.1.0").prefix, "chart-");
	assert.equal(v("158.0.8127.88-r2").prerelease, false);
	assert.equal(v("v43.0.0-rc.1").prerelease, true);
	assert.equal(v("latest"), null);
});

test("orders numerically, and a prerelease before its release", () => {
	assert.ok(compareVersions(v("v1.9.0"), v("v1.10.0")) < 0);
	assert.ok(compareVersions(v("43.0.0-rc.1"), v("43.0.0")) < 0);
	assert.equal(compareVersions(v("1.2"), v("1.2.0")), 0);
});

test("a range excludes its start and includes its end", () => {
	const from = v("40.3.0");
	const to = v("43.0.0");
	assert.equal(inRange(v("40.3.0"), from, to), false);
	assert.equal(inRange(v("41.0.0"), from, to), true);
	assert.equal(inRange(v("43.0.0"), from, to), true);
	assert.equal(inRange(v("43.0.1"), from, to), false);
});

test("names the size of an update", () => {
	assert.equal(updateType("40.3.0", "43.0.0"), "major");
	assert.equal(updateType("v1.56.1", "v1.59.0"), "minor");
	assert.equal(updateType("1.2.3", "1.2.4"), "patch");
	assert.equal(updateType("latest", "1.0"), "other");
});
