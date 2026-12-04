// Upstream release notes from GitHub's public releases API.
//
// The agent could do this with curl, and still can for other hosts. Doing it
// here makes "read every release in the range" one tool call instead of a
// loop the model has to get right, and lets the harness record which releases
// were actually served.

import { compareVersions, inRange, parseVersion } from "./versions.mjs";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG = /^[A-Za-z0-9_.+@/-]+$/;
const INTERESTING = /breaking|deprecat|remov|renam|migrat|requir|incompatib|no longer|default|upgrade note|action needed|security|cve-/i;

const TOTAL_BUDGET = 60_000; // characters across one range reply
const MIN_PER_RELEASE = 1_500;
const MAX_PER_RELEASE = 12_000;

export class ReleaseError extends Error {}

function apiBase() {
	return (process.env.DEPREVIEW_GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
}

async function gh(path) {
	const headers = { accept: "application/vnd.github+json", "user-agent": "depreview" };
	const token = process.env.DEPREVIEW_RESEARCH_GITHUB_TOKEN;
	if (token) headers.authorization = `Bearer ${token}`;
	let res;
	try {
		res = await fetch(`${apiBase()}${path}`, { headers, signal: AbortSignal.timeout(20_000) });
	} catch (e) {
		throw new ReleaseError(`GitHub API request failed: ${e.message}`);
	}
	if (res.status === 404) return null;
	if (res.status === 403 || res.status === 429) {
		throw new ReleaseError(
			`GitHub API refused the request (${res.status}); the anonymous rate limit is probably used up. ` +
				"Try again later, or read the project's CHANGELOG from raw.githubusercontent.com instead.",
		);
	}
	if (!res.ok) throw new ReleaseError(`GitHub API answered ${res.status} for ${path}`);
	return res.json();
}

export function checkRepo(repo) {
	const cleaned = String(repo ?? "")
		.trim()
		.replace(/^https?:\/\/github\.com\//i, "")
		.replace(/\.git$/, "")
		.replace(/\/+$/, "");
	if (!REPO.test(cleaned)) throw new ReleaseError(`"${repo}" is not a GitHub repository in owner/name form`);
	return cleaned;
}

/** All published releases of a repository, newest first, drafts excluded. Up to 500. */
export async function listReleases(repo) {
	repo = checkRepo(repo);
	const out = [];
	for (let page = 1; page <= 5; page++) {
		const batch = await gh(`/repos/${repo}/releases?per_page=100&page=${page}`);
		if (batch === null) throw new ReleaseError(`GitHub repository ${repo} was not found`);
		for (const r of batch) {
			if (r.draft) continue;
			out.push({
				tag: r.tag_name,
				name: r.name || r.tag_name,
				date: (r.published_at || r.created_at || "").slice(0, 10),
				prerelease: Boolean(r.prerelease),
				url: r.html_url,
				body: r.body || "",
			});
		}
		if (batch.length < 100) break;
	}
	return out;
}

/**
 * The releases with from < version <= to, oldest first.
 *
 * A repository may publish several tag families (app-v1.2.3, chart-4.5.6).
 * Only the family of the target version is kept: the one named by tagPrefix,
 * or else the family of the release whose version equals `to`.
 */
export function selectRange(releases, from, to, tagPrefix) {
	const vFrom = parseVersion(from);
	const vTo = parseVersion(to);
	if (!vFrom || !vTo) throw new ReleaseError(`cannot read a version number from "${from}" or "${to}"`);

	const parsed = releases.map((r) => ({ ...r, v: parseVersion(r.tag) })).filter((r) => r.v);
	let prefix = tagPrefix;
	if (prefix === undefined) {
		const target = parsed.find((r) => compareVersions({ ...r.v, prefix: "" }, { ...vTo, prefix: "" }) === 0 && r.v.suffix === vTo.suffix);
		prefix = target ? target.v.prefix : undefined;
	}
	const family = prefix === undefined ? parsed : parsed.filter((r) => r.v.prefix === prefix);
	const keepPre = vTo.prerelease;
	return family
		.filter((r) => inRange(r.v, vFrom, vTo) && (keepPre || !(r.prerelease || r.v.prerelease)))
		.sort((a, b) => compareVersions(a.v, b.v));
}

function excerpt(body, limit) {
	if (body.length <= limit) return { text: body, truncated: false };
	const head = body.slice(0, limit);
	const rest = body.slice(limit);
	const hits = rest
		.split("\n")
		.filter((line) => INTERESTING.test(line))
		.slice(0, 20)
		.map((line) => line.trim().slice(0, 300));
	let text = `${head}\n\n[truncated: ${rest.length} more characters. Call release_note for the full text.]`;
	if (hits.length > 0) text += `\nLines in the truncated part that mention breaking changes, removals, defaults or migrations:\n${hits.map((h) => `  ${h}`).join("\n")}`;
	return { text, truncated: true };
}

/**
 * Release notes for every release in a range, as one text.
 * Returns { text, tags, truncated } so the caller can record what was served.
 */
export async function releaseNotesRange(repo, from, to, tagPrefix) {
	repo = checkRepo(repo);
	const all = await listReleases(repo);
	if (all.length === 0) {
		return {
			text:
				`${repo} publishes no GitHub releases. Look for CHANGELOG.md, UPGRADING.md or docs in the repository ` +
				"(https://raw.githubusercontent.com/OWNER/REPO/TAG/CHANGELOG.md), or for release notes on the project's website.",
			tags: [],
			truncated: [],
		};
	}
	const range = selectRange(all, from, to, tagPrefix);
	if (range.length === 0) {
		const sample = all.slice(0, 15).map((r) => r.tag).join(", ");
		return {
			text:
				`No release of ${repo} has a version above ${from} and up to ${to}. Newest tags: ${sample}. ` +
				"If this repository tags several components, pass tag_prefix (the text before the version number).",
			tags: [],
			truncated: [],
		};
	}
	const per = Math.max(MIN_PER_RELEASE, Math.min(MAX_PER_RELEASE, Math.floor(TOTAL_BUDGET / range.length)));
	const truncated = [];
	const parts = range.map((r) => {
		const { text, truncated: cut } = excerpt(r.body.trim() || "(this release has no notes)", per);
		if (cut) truncated.push(r.tag);
		return `===== ${r.tag} (${r.date}) =====\nSource: ${r.url}\n\n${text}`;
	});
	const index = range.map((r) => `${r.tag} (${r.date})`).join(", ");
	return {
		text: `${range.length} release(s) of ${repo} above ${from} and up to ${to}, oldest first: ${index}\n\n${parts.join("\n\n")}`,
		tags: range.map((r) => r.tag),
		truncated,
	};
}

/** The full notes of one release, paged by character offset. */
export async function releaseNote(repo, tag, offset = 0) {
	repo = checkRepo(repo);
	if (!TAG.test(String(tag ?? ""))) throw new ReleaseError(`"${tag}" does not look like a tag`);
	const r = await gh(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
	if (r === null) throw new ReleaseError(`${repo} has no release tagged ${tag}`);
	const body = r.body || "(this release has no notes)";
	const page = 20_000;
	const start = Math.max(0, Number(offset) || 0);
	const more = start + page < body.length ? `\n\n[${body.length - start - page} more characters: call again with offset ${start + page}]` : "";
	return `===== ${r.tag_name} (${(r.published_at || "").slice(0, 10)}) =====\nSource: ${r.html_url}\n\n${body.slice(start, start + page)}${more}`;
}
