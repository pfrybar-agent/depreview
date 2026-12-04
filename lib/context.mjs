// Facts about the change that are read from the diff and the files, without a
// model: how big the update is and whether it touches a stateful workload.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseVersion, updateType } from "./versions.mjs";

const ORDER = ["digest", "patch", "other", "minor", "major"];
const VERSION_TOKEN = /v?\d+(?:\.\d+)+[0-9A-Za-z.+-]*/g;
const DIGEST_TOKEN = /sha256:[0-9a-f]{64}/;

/**
 * Size of the update: major, minor, patch, digest or other. The largest change
 * in the diff wins. Renovate's own classification in the PR body is used when
 * present, because it knows the versioning scheme.
 */
export function classifyUpdate(diff, body = "") {
	const fromBody = [...String(body).matchAll(/\|\s*(major|minor|patch|digest|pin|pinDigest)\s*\|/gi)].map((m) => m[1].toLowerCase().replace(/^pin.*$/, "digest"));
	const found = [...fromBody];
	if (found.length === 0) {
		// A hunk lists its removed lines, then its added lines: pair them by position.
		const lines = String(diff).split("\n");
		const isRemoved = (l) => l.startsWith("-") && !l.startsWith("---");
		const isAdded = (l) => l.startsWith("+") && !l.startsWith("+++");
		for (let i = 0; i < lines.length; ) {
			if (!isRemoved(lines[i])) {
				i++;
				continue;
			}
			const removed = [];
			while (i < lines.length && isRemoved(lines[i])) removed.push(lines[i++]);
			const added = [];
			while (i < lines.length && isAdded(lines[i])) added.push(lines[i++]);
			for (let n = 0; n < Math.min(removed.length, added.length); n++) {
				const before = removed[n].match(VERSION_TOKEN) ?? [];
				const after = added[n].match(VERSION_TOKEN) ?? [];
				let matched = false;
				for (let k = 0; k < Math.min(before.length, after.length); k++) {
					if (before[k] !== after[k] && parseVersion(before[k]) && parseVersion(after[k])) {
						found.push(updateType(before[k], after[k]));
						matched = true;
					}
				}
				if (!matched && DIGEST_TOKEN.test(removed[n]) && DIGEST_TOKEN.test(added[n])) found.push("digest");
			}
		}
	}
	if (found.length === 0) return "other";
	return found.reduce((a, b) => (ORDER.indexOf(b) > ORDER.indexOf(a) ? b : a));
}

/** New-file line ranges touched per file, from a unified diff. */
export function changedLines(diff) {
	const files = new Map();
	let current = null;
	for (const line of String(diff).split("\n")) {
		if (line.startsWith("+++ ")) {
			const path = line.slice(4).replace(/^b\//, "");
			current = path === "/dev/null" ? null : path;
			if (current && !files.has(current)) files.set(current, []);
			continue;
		}
		const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (m && current) {
			const start = Number(m[1]);
			const count = m[2] === undefined ? 1 : Number(m[2]);
			files.get(current).push([start, start + Math.max(count, 1) - 1]);
		}
	}
	return files;
}

function isStateful(doc) {
	if (/^kind:\s*StatefulSet\s*$/m.test(doc)) return true;
	return /^kind:\s*(Deployment|DaemonSet|CronJob|Job)\s*$/m.test(doc) && /^\s+persistentVolumeClaim:\s*$/m.test(doc);
}

/**
 * Stateful workloads whose manifest the diff touches, as "Kind/name" strings.
 * A workload counts when it is a StatefulSet or mounts a PersistentVolumeClaim
 * and at least one changed line falls inside its YAML document.
 */
export function statefulWorkloads(dir, diff) {
	const hits = [];
	for (const [file, ranges] of changedLines(diff)) {
		if (!/\.ya?ml$/.test(file) || ranges.length === 0) continue;
		const path = join(dir, file);
		if (!existsSync(path) || statSync(path).size > 1_000_000) continue;
		const lines = readFileSync(path, "utf8").split("\n");
		let start = 0;
		for (let i = 0; i <= lines.length; i++) {
			if (i < lines.length && !/^---(\s|$)/.test(lines[i])) continue;
			const first = start + 1;
			const last = i;
			const doc = lines.slice(start, i).join("\n");
			start = i + 1;
			if (!ranges.some(([a, b]) => a <= last && b >= first) || !isStateful(doc)) continue;
			const kind = /^kind:\s*(\S+)/m.exec(doc)?.[1] ?? "workload";
			const name = /^metadata:\s*$[\s\S]*?^\s+name:\s*["']?([^"'\s#]+)/m.exec(doc)?.[1] ?? "unnamed";
			hits.push(`${kind}/${name}`);
		}
	}
	return [...new Set(hits)].slice(0, 10);
}
