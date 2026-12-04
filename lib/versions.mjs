// Version parsing and ordering for release tags such as v1.59.0, 43.0.0,
// chart-2.1.0 or 158.0.8127.88-r2. Deliberately small: it only needs to order
// the releases of one project, not implement semver.

const PRERELEASE = /^[-.]?(alpha|beta|rc|pre|preview|dev|ea|snapshot|next|canary|nightly)/i;

/**
 * Split a tag into its non-numeric prefix, numeric segments and suffix.
 * Returns null when the tag holds no number.
 */
export function parseVersion(tag) {
	const m = /^(.*?)(\d+(?:\.\d+)*)(.*)$/.exec(String(tag).trim());
	if (!m) return null;
	return {
		prefix: m[1],
		nums: m[2].split(".").map(Number),
		suffix: m[3],
		prerelease: PRERELEASE.test(m[3]),
	};
}

/** Negative when a < b, positive when a > b, 0 when equal. A prerelease sorts before its release. */
export function compareVersions(a, b) {
	const n = Math.max(a.nums.length, b.nums.length);
	for (let i = 0; i < n; i++) {
		const d = (a.nums[i] ?? 0) - (b.nums[i] ?? 0);
		if (d !== 0) return d;
	}
	if (a.prerelease !== b.prerelease) return a.prerelease ? -1 : 1;
	return a.suffix < b.suffix ? -1 : a.suffix > b.suffix ? 1 : 0;
}

/** True when from < v <= to. */
export function inRange(v, from, to) {
	return compareVersions(v, from) > 0 && compareVersions(v, to) <= 0;
}

/** major | minor | patch | other, from two version strings. */
export function updateType(from, to) {
	const a = parseVersion(from);
	const b = parseVersion(to);
	if (!a || !b) return "other";
	if ((a.nums[0] ?? 0) !== (b.nums[0] ?? 0)) return "major";
	if ((a.nums[1] ?? 0) !== (b.nums[1] ?? 0)) return "minor";
	return "patch";
}
