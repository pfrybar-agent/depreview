// Render a result as the pull request comment. Everything the model wrote is
// treated as untrusted text: it is escaped, length-limited and placed into a
// fixed layout, never emitted as free Markdown.

export const MARKER = "<!-- depreview -->";

const ICON = { PASS: "✅", FAIL: "❌", INCONCLUSIVE: "❔" };
const KIND_LABEL = {
	breaking: "Breaking",
	changed_default: "Changed default",
	removed: "Removed",
	deprecated: "Deprecated",
	security_fix: "Security fix",
	new_requirement: "New requirement",
	behavioral: "Behaviour",
	regression: "Regression",
};
const IMPACT_LABEL = { affects_repo: "**Affects this repo**", does_not_affect_repo: "Does not affect this repo", unknown: "Unknown" };

/** Escape model-written text for inline Markdown. */
export function inline(text, max = 600) {
	let s = String(text ?? "")
		.replace(/\r/g, "")
		.replace(/<!--|-->/g, "")
		.replace(/\s*\n+\s*/g, " ")
		.trim();
	if (s.length > max) s = `${s.slice(0, max - 1)}…`;
	return s
		.replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;"))
		.replace(/\|/g, "\\|")
		.replace(/!\[/g, "\\!\\[")
		.replace(/@(?=[A-Za-z0-9_-])/g, "@​")
		.replace(/(^|\s)#(?=\d)/g, "$1#​");
}

function code(text, max = 200) {
	const s = String(text ?? "").replace(/[`\r\n]/g, " ").trim();
	return `\`${s.length > max ? `${s.slice(0, max - 1)}…` : s}\``;
}

function link(label, url) {
	return /^https?:\/\/[^\s()<>]+$/.test(String(url ?? "")) ? `[${label}](${url})` : label;
}

function repoLink(repo) {
	if (!repo) return "";
	const url = /^https?:\/\//.test(repo) ? repo : `https://github.com/${repo}`;
	return ` · ${link("upstream", url)}`;
}

function seconds(n) {
	return n >= 90 ? `${Math.round(n / 60)} min` : `${Math.round(n)} s`;
}

function footer(result) {
	const bits = [];
	if (result.model) bits.push(`model ${code(result.model)}`);
	if (result.agent?.turns) bits.push(`${result.agent.turns} turns`);
	if (result.seconds) bits.push(seconds(result.seconds));
	const u = result.agent?.usage;
	if (u && (u.input || u.cacheRead)) bits.push(`${Math.round(((u.input ?? 0) + (u.cacheRead ?? 0)) / 1000)}k input tokens`);
	const web = result.agent?.web;
	if (web?.searches) bits.push(`${web.searches} web search${web.searches === 1 ? "" : "es"}`);
	if (web?.fetched?.length) bits.push(`${web.fetched.length} web page${web.fetched.length === 1 ? "" : "s"} read`);
	const sha = result.sha ? ` Reviewed commit ${code(result.sha.slice(0, 10))}.` : "";
	return `<sub>Advisory only: this comment does not approve or block the pull request.${sha}${bits.length ? ` ${bits.join(" · ")}.` : ""}</sub>`;
}

function validationSection(v) {
	if (!v) return [];
	const state = v.timedOut ? "timed out" : v.exitCode === 0 ? "passed" : `failed (exit ${v.exitCode})`;
	const out = [`### Validation`, "", `${code(v.command)} ${state} in ${seconds(v.seconds ?? 0)}. Run by the harness, not reported by the model.`];
	if (v.timedOut || v.exitCode !== 0) {
		const tail = String(v.outputTail ?? "").replace(/```/g, "'''").slice(-1500);
		out.push("", "```text", tail.trim() || "(no output)", "```");
	}
	return [...out, ""];
}

function attention(result) {
	const notes = [];
	const s = result.update?.stateful;
	if (s?.length) {
		notes.push(
			`**Stateful workload:** this change touches ${s.map((x) => code(x)).join(", ")}. Data upgrades are often one-way, so check that a current backup exists before merging.`,
		);
	}
	return notes;
}

/** The comment for a run that produced no usable review. */
function renderFailure(result) {
	const reasons = {
		model_unavailable: "The model did not answer, so no review was made.",
		timeout: "The review ran out of time before a result was recorded.",
		no_review: "The agent stopped without recording a review.",
		invalid_review: "The agent recorded a review that did not have the required structure.",
		internal: "The reviewer itself failed. This is a fault in the tool or its setup, not a finding about the upgrade.",
	};
	const lines = [MARKER, `## ${ICON.INCONCLUSIVE} Dependency review: no result`, "", reasons[result.error] || `The review did not complete (${inline(result.error, 200)}).`];
	if (result.detail) lines.push("", `> ${inline(result.detail, 400)}`);
	lines.push("", ...validationSection(result.validation), ...attention(result).flatMap((n) => [n, ""]), footer(result));
	return `${lines.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
}

/** Markdown for the pull request comment. */
export function render(result) {
	const r = result.review;
	if (!r) return renderFailure(result);
	const lines = [MARKER, `## ${ICON[r.verdict]} Dependency review: ${r.verdict}`, ""];

	for (const d of r.dependencies) {
		lines.push(`**${inline(d.name, 120)}** (${inline(d.ecosystem, 40)}) ${code(d.from_version, 60)} → ${code(d.to_version, 60)} · ${d.update_type}${repoLink(d.upstream_repo)}  `);
	}
	lines.push(`Risk **${r.risk}** · confidence **${r.confidence}**`, "", `> ${inline(r.summary, 1500)}`, "");
	for (const note of attention(result)) lines.push(note, "");

	lines.push("### Upstream changes", "");
	if (r.upstream_changes.length === 0) {
		lines.push("No breaking changes, changed defaults, removals or new requirements were reported for this range.", "");
	} else {
		lines.push("| Release | Kind | Change | Impact here |", "|---|---|---|---|");
		for (const c of r.upstream_changes) {
			lines.push(`| ${link(inline(c.release, 60), c.source_url)} | ${KIND_LABEL[c.kind]} | ${inline(c.summary, 500)} | ${IMPACT_LABEL[c.impact]}: ${inline(c.impact_evidence, 500)} |`);
		}
		lines.push("");
	}
	// Long ranges are shown as "first … last": a major chart upgrade can span dozens of releases.
	const span = (tags) => (tags.length > 8 ? `${inline(tags[0], 80)} … ${inline(tags.at(-1), 80)}` : tags.map((t) => inline(t, 80)).join(", "));
	const served = result.agent?.releasesFetched ?? [];
	const fetched = served.flatMap((f) => f.tags);
	const declared = r.releases_reviewed;
	if (declared.length) lines.push(`Releases the reviewer says it read: ${declared.length} (${span(declared)}).`);
	if (fetched.length) {
		const shortened = served.flatMap((f) => f.truncated ?? []);
		lines.push(
			`Release notes served by the harness: ${fetched.length} (${served.filter((f) => f.tags.length).map((f) => `${inline(f.repo, 120)} ${span(f.tags)}`).join("; ")})` +
				(shortened.length ? `, ${shortened.length} of them shortened to fit (${span(shortened)}).` : "."),
		);
	}
	if (declared.length || fetched.length) lines.push("");

	if (r.usage.length) {
		lines.push("### Usage in this repository", "");
		for (const u of r.usage) lines.push(`- ${code(u.lines ? `${u.file}:${u.lines}` : u.file)}: ${inline(u.what, 500)}`);
		lines.push("");
	}
	lines.push(...validationSection(result.validation));
	if (r.checks.length) {
		lines.push("### Checks reported by the reviewer", "");
		for (const c of r.checks) lines.push(`- ${c.outcome === "passed" ? "passed" : "**failed**"}: ${code(c.command)}: ${inline(c.detail, 400)}`);
		lines.push("");
	}
	if (r.not_verified.length) {
		lines.push("### Not verified", "");
		for (const n of r.not_verified) lines.push(`- ${inline(n, 600)}`);
		lines.push("");
	}
	if (r.next_steps.length) {
		lines.push("### Next steps", "");
		for (const n of r.next_steps) lines.push(`- ${inline(n, 600)}`);
		lines.push("");
	}
	lines.push(footer(result));
	return `${lines.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
}
