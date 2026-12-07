/**
 * The Pi extension that turns a general coding agent into the reviewer.
 *
 * - release_notes / release_note / image_source: research tools. They make
 *   "read every release in the range" one call, and let the harness record
 *   which releases were actually served.
 * - web_search / web_fetch: search and page reading through Keenable, for
 *   what release notes do not answer. Offered unless the harness turned web
 *   search off, and capped per review.
 * - submit_review: the only way to finish. Its schema is the review contract;
 *   the verdict is checked against the review's own evidence before it is
 *   accepted (lib/contract.mjs).
 * - Guards: a turn budget, a nudge when the model stops without submitting,
 *   and a refusal of shell commands that would write to a remote or a cluster.
 *   The command guard is a seat belt. The boundary is that this process holds
 *   no credentials for either.
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { defineTool, isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { IMPACTS, KINDS, LEVELS, OUTCOMES, UPDATE_TYPES, VERDICTS, checkRules, downgrade, validateShape } from "../lib/contract.mjs";
import { imageSource } from "../lib/image-source.mjs";
import { releaseNote, releaseNotesRange } from "../lib/releases.mjs";
import { webFetch, webSearch } from "../lib/websearch.mjs";

const MAX_REJECTIONS = 3;
const MAX_NUDGES = 2;
const MAX_WEB_CALLS = 20; // searches and page fetches together, per review
const WEB_ENABLED = process.env.DEPREVIEW_WEB_SEARCH === "1";

const facts = JSON.parse(process.env.DEPREVIEW_FACTS || "{}") as { budget?: number; validation?: { exitCode: number; timedOut: boolean } | null };
const budget = facts.budget ?? 20;

// What the harness observed, written next to the review.
const observed = { releasesFetched: [] as { repo: string; tags: string[]; truncated: string[] }[], rejected: 0, web: { searches: [] as string[], fetched: [] as string[] } };
let turn = 0;
let nudges = 0;
let submitted = false;

// The allowed values live in lib/contract.mjs, so the schema and the checks cannot drift apart.
const oneOf = (values: string[]) => StringEnum(values as [string, ...string[]]);
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });

const releaseNotes = defineTool({
	name: "release_notes",
	label: "Release notes for a version range",
	description:
		"Release notes of EVERY GitHub release of a repository above from_version and up to to_version, oldest first, in one reply. " +
		"Use this first for any upgrade: it covers intermediate releases you would otherwise skip. Long notes are shortened; the reply says which.",
	promptSnippet: "Read the release notes of every release in a version range",
	parameters: Type.Object({
		repo: Type.String({ description: "GitHub repository as owner/name, e.g. traefik/traefik-helm-chart" }),
		from_version: Type.String({ description: "Version in use now (excluded), e.g. 40.3.0" }),
		to_version: Type.String({ description: "Proposed version (included), e.g. 43.0.0" }),
		tag_prefix: Type.Optional(Type.String({ description: "Only for repositories that tag several components: the text before the version number, e.g. 'chart-'" })),
	}),
	async execute(_id, p) {
		const r = await releaseNotesRange(p.repo, p.from_version, p.to_version, p.tag_prefix);
		if (r.tags.length > 0) observed.releasesFetched.push({ repo: p.repo, tags: r.tags, truncated: r.truncated });
		return text(r.text);
	},
});

const releaseNoteTool = defineTool({
	name: "release_note",
	label: "Full notes of one release",
	description: "The complete notes of one GitHub release. Use it when release_notes shortened a release that matters.",
	parameters: Type.Object({
		repo: Type.String({ description: "GitHub repository as owner/name" }),
		tag: Type.String({ description: "Exact tag, e.g. v41.0.0" }),
		offset: Type.Optional(Type.Integer({ description: "Character offset for long notes, default 0" })),
	}),
	async execute(_id, p) {
		const body = await releaseNote(p.repo, p.tag, p.offset ?? 0);
		const entry = observed.releasesFetched.find((f) => f.repo === p.repo);
		if (entry && !entry.tags.includes(p.tag)) entry.tags.push(p.tag);
		else if (!entry) observed.releasesFetched.push({ repo: p.repo, tags: [p.tag], truncated: [] });
		return text(body);
	},
});

const imageSourceTool = defineTool({
	name: "image_source",
	label: "Source of a container image",
	description:
		"Read a container image's labels from its registry without pulling it: the source repository (org.opencontainers.image.source), " +
		"entrypoint, command and working directory. Use it to find where an image's release notes live and to check that the entrypoint or paths a manifest relies on still exist.",
	parameters: Type.Object({ image: Type.String({ description: "Image reference with tag, e.g. getmeili/meilisearch:v1.59.0 or ghcr.io/org/app:1.2.3" }) }),
	async execute(_id, p) {
		return text(JSON.stringify(await imageSource(p.image), null, 2));
	},
});

function webAllowance() {
	if (observed.web.searches.length + observed.web.fetched.length >= MAX_WEB_CALLS) {
		throw new Error(`The limit of ${MAX_WEB_CALLS} web searches and page fetches for one review is used up. Work with what you have and list what is missing under not_verified.`);
	}
}

const webSearchTool = defineTool({
	name: "web_search",
	label: "Web search",
	description:
		"Search the web. Use it for what release_notes cannot answer: a project whose changelog is not in GitHub releases, a migration or upgrade guide, " +
		"a known issue with a version, or which version of this dependency another application supports. Returns titles, URLs and short excerpts; read a result with web_fetch before citing it.",
	promptSnippet: "Search the web for changelogs, upgrade guides and compatibility information",
	parameters: Type.Object({
		query: Type.String({ description: "A few specific words, e.g. 'karakeep supported meilisearch version'. Quotes force an exact phrase." }),
		site: Type.Optional(Type.String({ description: "Limit results to one site, e.g. 'docs.meilisearch.com' or 'github.com/karakeep-app'" })),
		published_after: Type.Optional(Type.String({ description: "Only pages published after this date (YYYY-MM-DD) or within a period such as '6mo'" })),
		max_results: Type.Optional(Type.Integer({ description: "1 to 15, default 6" })),
	}),
	async execute(_id, p) {
		webAllowance();
		const r = await webSearch({ query: p.query, site: p.site, publishedAfter: p.published_after, maxResults: p.max_results });
		observed.web.searches.push(p.query.slice(0, 200));
		return text(r.text);
	},
});

const webFetchTool = defineTool({
	name: "web_fetch",
	label: "Read a web page",
	description:
		"Read one public web page as Markdown: a changelog, a documentation page, an upgrade guide, a compose file. Long pages come in parts; the reply says how to get the next part. " +
		"For GitHub release notes use release_notes instead.",
	promptSnippet: "Read a public web page as Markdown",
	parameters: Type.Object({
		url: Type.String({ description: "Full http or https URL" }),
		offset: Type.Optional(Type.Integer({ description: "Character offset for long pages, default 0" })),
	}),
	async execute(_id, p) {
		webAllowance();
		const r = await webFetch({ url: p.url, offset: p.offset ?? 0 });
		observed.web.fetched.push(r.url.slice(0, 500));
		return text(r.text);
	},
});

const submitReview = defineTool({
	name: "submit_review",
	label: "Submit review",
	description:
		"Record the final dependency-upgrade review and end the run. Call it exactly once, as the last action. " +
		"The pull request comment is rendered from these fields, never from free text.",
	promptSnippet: "Record the final structured review and end the run",
	parameters: Type.Object({
		dependencies: Type.Array(
			Type.Object({
				name: Type.String(),
				ecosystem: Type.String({ description: "e.g. docker, helm, github-actions, terraform, npm" }),
				from_version: Type.String(),
				to_version: Type.String(),
				update_type: oneOf(UPDATE_TYPES),
				upstream_repo: Type.Optional(Type.String({ description: "Source repository, as owner/name on GitHub or a URL" })),
			}),
			{ description: "Every dependency this pull request changes" },
		),
		upstream_changes: Type.Array(
			Type.Object({
				release: Type.String({ description: "Release that introduced the change, e.g. v41.0.0" }),
				kind: oneOf(KINDS),
				summary: Type.String(),
				source_url: Type.String({ description: "URL where you read it" }),
				impact: oneOf(IMPACTS),
				impact_evidence: Type.String({ description: "Why it does or does not affect this repository: file:line references or command output. Say 'not checked' if you did not check." }),
			}),
			{ description: "Changes worth a reviewer's attention. Leave out routine fixes and features the repository does not use." },
		),
		releases_reviewed: Type.Array(Type.String(), { description: "Every release whose notes you read, e.g. ['v1.57.0', 'v1.58.0']" }),
		usage: Type.Array(
			Type.Object({
				file: Type.String({ description: "Path relative to the repository root" }),
				lines: Type.String({ description: "e.g. '34-39'" }),
				what: Type.String(),
			}),
		),
		checks: Type.Array(
			Type.Object({
				command: Type.String(),
				outcome: oneOf(OUTCOMES),
				detail: Type.String(),
			}),
			{ description: "Commands you ran yourself that test compatibility. Not the harness's validation command, and not commands that only fetched text." },
		),
		not_verified: Type.Array(Type.String(), { description: "What you could not establish, and why" }),
		verdict: oneOf(VERDICTS),
		risk: oneOf(LEVELS),
		confidence: oneOf(LEVELS),
		summary: Type.String({ description: "Two to four sentences a maintainer can act on" }),
		next_steps: Type.Array(Type.String()),
	}),
	async execute(_id, params) {
		let review = params as Record<string, unknown>;
		const fileExists = (file: string) => {
			const rel = normalize(file);
			if (isAbsolute(rel) || rel.startsWith("..")) return false;
			const path = join(process.cwd(), rel);
			return existsSync(path) && statSync(path).isFile();
		};
		const problems = [...validateShape(review), ...checkRules(review, { validation: facts.validation ?? null, fileExists })];
		if (problems.length > 0) {
			observed.rejected++;
			if (observed.rejected <= MAX_REJECTIONS) throw new Error(`Review rejected, fix and resubmit:\n- ${problems.join("\n- ")}`);
			// The model cannot produce a consistent review: record it as inconclusive instead of looping.
			if (validateShape(review).length > 0) throw new Error(`Review rejected, fix and resubmit:\n- ${problems.join("\n- ")}`);
			review = downgrade(review, problems);
		}
		const out = process.env.DEPREVIEW_AGENT_OUT;
		if (out) writeFileSync(out, JSON.stringify({ review, facts: observed }, null, 2));
		submitted = true;
		return { content: [{ type: "text" as const, text: "Review recorded." }], details: undefined, terminate: true };
	},
});

const FORBIDDEN = [
	/\bgit\s+(push|commit|remote\s+(add|set-url)|config\s+--global)\b/,
	/\b(kubectl|flux|helm)\s+(apply|create|delete|patch|replace|edit|scale|rollout|reconcile|suspend|resume|install|upgrade|uninstall|rollback)\b/,
	/\b(terraform|tofu)\s+(apply|destroy|import)\b/,
	/\bcurl\b[^|;&]*\s(-X|--request)\s*(POST|PUT|PATCH|DELETE)\b/i,
	/\bcurl\b[^|;&]*\s(-d|--data\S*|-F|--form\S*|-T|--upload-file)\b/,
];

export default function (pi: ExtensionAPI) {
	pi.registerTool(releaseNotes);
	pi.registerTool(releaseNoteTool);
	pi.registerTool(imageSourceTool);
	if (WEB_ENABLED) {
		pi.registerTool(webSearchTool);
		pi.registerTool(webFetchTool);
	}
	pi.registerTool(submitReview);

	pi.on("turn_start", async () => {
		turn++;
	});

	pi.on("tool_call", async (event) => {
		if (event.toolName !== "submit_review" && turn > budget) {
			return { block: true, reason: "The turn budget for this review is used up. Call submit_review now with what you have, and list what you could not check under not_verified." };
		}
		if (isToolCallEventType("bash", event)) {
			if (FORBIDDEN.some((re) => re.test(event.input.command))) return { block: true, reason: "This reviewer is read-only: commands that write to a remote, a registry or a cluster are not allowed." };
		}
	});

	// Tell the model when the budget is nearly spent, where it will see it: at the end of a tool result.
	pi.on("tool_result", async (event) => {
		const left = budget - turn;
		if (event.toolName === "submit_review" || left > 2 || left < 0) return;
		const note = left === 0 ? "[This was your last research turn. Call submit_review next.]" : `[${left} turn(s) left before you must call submit_review.]`;
		return { content: [...event.content, { type: "text" as const, text: note }] };
	});

	// A model that answers in prose instead of calling submit_review is sent back to do it.
	pi.on("turn_end", async (event) => {
		if (submitted || event.outcome !== "completed" || event.toolResults.length > 0 || nudges >= MAX_NUDGES) return;
		nudges++;
		return {
			entries: [...event.entries, { type: "custom_message", customType: "depreview-nudge", content: "You have not recorded a review. Call submit_review now; do not answer in text.", display: false }],
			continue: true,
		};
	});
}
