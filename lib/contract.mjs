// The review contract: what a review must contain and which verdicts its own
// evidence allows. The Pi extension applies it when the agent submits, and the
// publisher applies it again, because the review file comes from a process
// that read untrusted text.

export const VERDICTS = ["PASS", "FAIL", "INCONCLUSIVE"];
export const LEVELS = ["low", "medium", "high"];
export const IMPACTS = ["affects_repo", "does_not_affect_repo", "unknown"];
export const KINDS = ["breaking", "changed_default", "removed", "deprecated", "security_fix", "new_requirement", "behavioral", "regression"];
export const UPDATE_TYPES = ["major", "minor", "patch", "digest", "other"];
export const OUTCOMES = ["passed", "failed"];

// A change of one of these kinds that affects the repository rules out PASS.
const BLOCKING_KINDS = new Set(["breaking", "removed", "changed_default", "new_requirement", "regression"]);
// A change of one of these kinds whose impact was never established rules out PASS.
const MUST_RESOLVE_KINDS = new Set(["breaking", "removed"]);

const LIMITS = { short: 300, text: 2_000, list: 60 };

function str(value, max) {
	return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function oneOf(value, allowed) {
	return typeof value === "string" && allowed.includes(value);
}

/**
 * Structural check of a review object. Returns a list of problems; empty means
 * the object has the expected shape.
 */
export function validateShape(review) {
	const p = [];
	if (review === null || typeof review !== "object" || Array.isArray(review)) return ["the review is not an object"];
	const list = (name, min = 0) => {
		const v = review[name];
		if (!Array.isArray(v)) {
			p.push(`${name} must be a list`);
			return [];
		}
		if (v.length < min) p.push(`${name} needs at least ${min} entr${min === 1 ? "y" : "ies"}`);
		if (v.length > LIMITS.list) p.push(`${name} has more than ${LIMITS.list} entries`);
		return v.slice(0, LIMITS.list);
	};

	list("dependencies", 1).forEach((d, i) => {
		const at = `dependencies[${i}]`;
		if (d === null || typeof d !== "object") return p.push(`${at} must be an object`);
		for (const key of ["name", "ecosystem", "from_version", "to_version"]) if (!str(d[key], LIMITS.short)) p.push(`${at}.${key} is missing`);
		if (!oneOf(d.update_type, UPDATE_TYPES)) p.push(`${at}.update_type must be one of ${UPDATE_TYPES.join(", ")}`);
		if (d.upstream_repo !== undefined && !str(d.upstream_repo, LIMITS.short)) p.push(`${at}.upstream_repo must be a short string`);
	});
	list("upstream_changes").forEach((c, i) => {
		const at = `upstream_changes[${i}]`;
		if (c === null || typeof c !== "object") return p.push(`${at} must be an object`);
		if (!str(c.release, LIMITS.short)) p.push(`${at}.release is missing`);
		if (!oneOf(c.kind, KINDS)) p.push(`${at}.kind must be one of ${KINDS.join(", ")}`);
		if (!str(c.summary, LIMITS.text)) p.push(`${at}.summary is missing or too long`);
		if (!str(c.source_url, LIMITS.short) || !/^https?:\/\/\S+$/.test(c.source_url)) p.push(`${at}.source_url must be an http(s) URL you read the change at`);
		if (!oneOf(c.impact, IMPACTS)) p.push(`${at}.impact must be one of ${IMPACTS.join(", ")}`);
		if (!str(c.impact_evidence, LIMITS.text)) p.push(`${at}.impact_evidence is missing or too long`);
	});
	list("usage").forEach((u, i) => {
		const at = `usage[${i}]`;
		if (u === null || typeof u !== "object") return p.push(`${at} must be an object`);
		if (!str(u.file, LIMITS.short)) p.push(`${at}.file is missing`);
		if (typeof u.lines !== "string" || u.lines.length > 40) p.push(`${at}.lines must be a short string such as "34-39"`);
		if (!str(u.what, LIMITS.text)) p.push(`${at}.what is missing or too long`);
	});
	list("checks").forEach((c, i) => {
		const at = `checks[${i}]`;
		if (c === null || typeof c !== "object") return p.push(`${at} must be an object`);
		if (!str(c.command, LIMITS.text)) p.push(`${at}.command is missing or too long`);
		if (!oneOf(c.outcome, OUTCOMES)) p.push(`${at}.outcome must be passed or failed`);
		if (!str(c.detail, LIMITS.text)) p.push(`${at}.detail is missing or too long`);
	});
	for (const name of ["releases_reviewed", "not_verified", "next_steps"]) {
		list(name).forEach((s, i) => {
			if (!str(s, LIMITS.text)) p.push(`${name}[${i}] must be a non-empty string`);
		});
	}
	if (!oneOf(review.verdict, VERDICTS)) p.push(`verdict must be one of ${VERDICTS.join(", ")}`);
	if (!oneOf(review.risk, LEVELS)) p.push(`risk must be one of ${LEVELS.join(", ")}`);
	if (!oneOf(review.confidence, LEVELS)) p.push(`confidence must be one of ${LEVELS.join(", ")}`);
	if (!str(review.summary, LIMITS.text)) p.push("summary is missing or too long");
	return p;
}

/**
 * Whether the verdict follows from the review's own evidence.
 *
 * facts.validation is the result of the validation command the harness ran
 * itself ({ exitCode, timedOut } or null when none is configured).
 * facts.fileExists, when given, is used to reject usage entries that name
 * files the repository does not have.
 *
 * Deliberately not here: any rule about stateful workloads. Those upgrades are
 * routine in the repositories this serves; the comment carries a reminder
 * instead (see render.mjs).
 */
export function checkRules(review, facts = {}) {
	const p = [];
	const changes = review.upstream_changes ?? [];
	const checks = review.checks ?? [];
	const harnessFailed = Boolean(facts.validation) && (facts.validation.exitCode !== 0 || facts.validation.timedOut);
	const failedCheck = checks.some((c) => c.outcome === "failed");
	const blocking = changes.filter((c) => c.impact === "affects_repo" && BLOCKING_KINDS.has(c.kind));
	const unresolved = changes.filter((c) => c.impact === "unknown" && MUST_RESOLVE_KINDS.has(c.kind));
	const onlyDigests = (review.dependencies ?? []).every((d) => d.update_type === "digest");

	if (review.verdict === "PASS") {
		if (harnessFailed) p.push("PASS is not allowed: the repository's validation command failed on this change.");
		if (failedCheck) p.push("PASS is not allowed while one of your checks failed.");
		if (blocking.length > 0) p.push(`PASS is not allowed while a change is marked affects_repo (${blocking.map((c) => `${c.release}: ${c.kind}`).join("; ")}).`);
		if (unresolved.length > 0) p.push(`PASS is not allowed while a breaking or removed item has unknown impact (${unresolved.map((c) => c.release).join(", ")}); check the usage or use INCONCLUSIVE.`);
		if (!onlyDigests && (review.releases_reviewed ?? []).length === 0) p.push("PASS needs releases_reviewed: list the releases whose notes you read. If none could be found, the verdict is INCONCLUSIVE.");
	}
	if (review.verdict === "FAIL" && !harnessFailed && !failedCheck && !changes.some((c) => c.impact === "affects_repo")) {
		p.push("FAIL needs evidence: a change marked affects_repo, a failed check, or a failed validation command.");
	}
	if (review.verdict === "INCONCLUSIVE" && (review.not_verified ?? []).length === 0) {
		p.push("INCONCLUSIVE needs not_verified entries that say what could not be established.");
	}
	if (typeof facts.fileExists === "function") {
		for (const u of review.usage ?? []) {
			if (typeof u.file === "string" && !facts.fileExists(u.file)) p.push(`usage names "${u.file}", which is not a file in this repository; use a path relative to the repository root.`);
		}
	}
	return p;
}

/**
 * Turn a review that breaks the rules into an INCONCLUSIVE one that says so.
 * Used after repeated rejected submissions and by the publisher, so a broken
 * review can never surface as a PASS.
 */
export function downgrade(review, problems) {
	const note = `The reviewer's own verdict (${review.verdict}) did not follow from its evidence and was replaced: ${problems.join(" ")}`.slice(0, LIMITS.text);
	return {
		...review,
		verdict: "INCONCLUSIVE",
		confidence: "low",
		not_verified: [note, ...(review.not_verified ?? [])].slice(0, LIMITS.list),
	};
}
