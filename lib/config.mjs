// Configuration comes from environment variables, so a workflow file is the
// only place settings live. README.md documents every variable.

import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class ConfigError extends Error {}

/** Model turns allowed per review, by size of the update. */
export const TURN_BUDGET = { digest: 10, patch: 14, minor: 20, major: 32, other: 20 };

function int(env, name, fallback) {
	const raw = env[name];
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${name} must be a positive whole number, got "${raw}"`);
	return n;
}

function need(env, names) {
	const missing = names.filter((n) => !env[n]);
	if (missing.length) throw new ConfigError(`missing required environment variable(s): ${missing.join(", ")}`);
}

export function outDir(env = process.env) {
	return env.DEPREVIEW_OUT || join(env.RUNNER_TEMP || tmpdir(), "depreview");
}

/** The pull_request object of the Actions event, or {} outside Actions. */
export function pullRequestEvent(env = process.env) {
	const path = env.GITHUB_EVENT_PATH;
	if (!path || !existsSync(path)) return {};
	try {
		return JSON.parse(readFileSync(path, "utf8")).pull_request ?? {};
	} catch {
		return {};
	}
}

export function reviewConfig(env = process.env, flags = {}) {
	need(env, ["DEPREVIEW_LLM_BASE_URL", "DEPREVIEW_LLM_MODEL", "DEPREVIEW_LLM_API_KEY"]);
	const pr = pullRequestEvent(env);
	const cfg = {
		repoDir: flags.repo || env.GITHUB_WORKSPACE || process.cwd(),
		repo: env.GITHUB_REPOSITORY || "",
		pr: Number(flags.pr || pr.number || 0) || null,
		title: flags.title || pr.title || "",
		body: pr.body || "",
		author: pr.user?.login || "",
		base: flags.base || pr.base?.sha || "",
		baseRef: pr.base?.ref || flags.base || "",
		head: flags.head || pr.head?.sha || "HEAD",
		headRef: pr.head?.ref || "",
		llm: {
			baseUrl: env.DEPREVIEW_LLM_BASE_URL.replace(/\/+$/, ""),
			model: env.DEPREVIEW_LLM_MODEL,
			apiKey: env.DEPREVIEW_LLM_API_KEY,
			contextWindow: int(env, "DEPREVIEW_LLM_CONTEXT_WINDOW", 128_000),
			maxTokens: int(env, "DEPREVIEW_LLM_MAX_TOKENS", 8_192),
			waitSeconds: int(env, "DEPREVIEW_LLM_WAIT_SECONDS", 600),
		},
		validateCmd: env.DEPREVIEW_VALIDATE_CMD || "",
		validateTimeout: int(env, "DEPREVIEW_VALIDATE_TIMEOUT", 900),
		timeout: int(env, "DEPREVIEW_TIMEOUT", 1_200),
		maxTurns: env.DEPREVIEW_MAX_TURNS ? int(env, "DEPREVIEW_MAX_TURNS", 0) : null,
		passEnv: (env.DEPREVIEW_PASS_ENV || "").split(",").map((s) => s.trim()).filter(Boolean),
		researchToken: env.DEPREVIEW_RESEARCH_GITHUB_TOKEN || "",
		githubApi: env.DEPREVIEW_GITHUB_API || "",
		// Web search is on unless switched off; it works without a key.
		webSearch: !["0", "off", "false", "no"].includes((env.DEPREVIEW_WEB_SEARCH || "").trim().toLowerCase()),
		keenableKey: env.DEPREVIEW_KEENABLE_API_KEY || "",
		keenableApi: env.DEPREVIEW_KEENABLE_API || "",
		mcpUrl: env.DEPREVIEW_MCP_URL || "",
		mcpToken: env.DEPREVIEW_MCP_TOKEN || "",
		allowGitCredentials: env.DEPREVIEW_ALLOW_GIT_CREDENTIALS === "1",
		out: outDir(env),
		home: flags.home || env.DEPREVIEW_HOME || "/opt/depreview",
	};
	if (!cfg.base) throw new ConfigError("no base commit: run inside a pull_request workflow, or pass --base <ref>");
	return cfg;
}

export function publishConfig(env = process.env, flags = {}) {
	const pr = pullRequestEvent(env);
	const cfg = {
		dryRun: Boolean(flags["dry-run"]),
		out: outDir(env),
		pr: Number(flags.pr || pr.number || 0) || null,
		repo: env.GITHUB_REPOSITORY || "",
		apiUrl: env.DEPREVIEW_API_URL || env.GITHUB_API_URL || "",
		token: env.DEPREVIEW_TOKEN || "",
	};
	if (!cfg.dryRun) {
		const missing = [];
		if (!cfg.token) missing.push("DEPREVIEW_TOKEN");
		if (!cfg.apiUrl) missing.push("DEPREVIEW_API_URL (or GITHUB_API_URL)");
		if (!cfg.repo) missing.push("GITHUB_REPOSITORY");
		if (!cfg.pr) missing.push("a pull request number (pull_request event, or --pr)");
		if (missing.length) throw new ConfigError(`cannot publish, missing: ${missing.join(", ")}`);
	}
	return cfg;
}
