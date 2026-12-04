#!/usr/bin/env node
// depreview: review a dependency-upgrade pull request with a local model and
// post the result as an advisory comment.
//
//   depreview review    run the agent on the checked-out pull request, write result.json
//   depreview publish   render result.json and create or update the pull request comment
//
// Exit codes: 0 whatever the verdict, and also when no review could be made
// (model down, time-out, a fault inside the review). 2 for a setup problem
// that needs a human (missing variable, credentials in the checkout). The
// verdict is never an exit code: this tool is advisory and must not turn a
// pull request's checks red.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, publishConfig, reviewConfig } from "../lib/config.mjs";
import { checkRules, downgrade, validateShape } from "../lib/contract.mjs";
import { ForgeError, createForge } from "../lib/forge.mjs";
import { MARKER, render } from "../lib/render.mjs";
import { review } from "../lib/runner.mjs";

const HOME = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage:
  depreview review  [--base <ref>] [--head <ref>] [--title <text>] [--pr <n>] [--repo <dir>]
  depreview publish [--dry-run] [--pr <n>]
  depreview version

Inside a pull_request workflow no flags are needed. Configuration is read from
DEPREVIEW_* environment variables; see README.md.`;

function parseFlags(argv) {
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) throw new ConfigError(`unexpected argument "${arg}"`);
		const name = arg.slice(2);
		if (name === "dry-run") flags[name] = true;
		else if (["base", "head", "title", "pr", "repo"].includes(name)) {
			if (argv[i + 1] === undefined) throw new ConfigError(`--${name} needs a value`);
			flags[name] = argv[++i];
		} else throw new ConfigError(`unknown option "${arg}"`);
	}
	return flags;
}

const log = (m) => console.error(`depreview: ${m}`);
const warn = (m) => console.error(`::warning::depreview: ${m}`);

async function cmdReview(flags) {
	const cfg = reviewConfig(process.env, { ...flags, home: process.env.DEPREVIEW_HOME || HOME });
	let result;
	try {
		result = await review(cfg, log);
	} catch (e) {
		if (e instanceof ConfigError) throw e;
		// A fault in the tool is reported in the comment ("no result"), not by failing the job.
		console.error(e);
		console.error(`::error::depreview: the review failed internally: ${String(e?.message ?? e).split("\n")[0]}`);
		return;
	}
	if (result.review) log(`verdict ${result.review.verdict} (risk ${result.review.risk}, confidence ${result.review.confidence}) after ${result.agent.turns} turns, ${result.seconds} s`);
	else warn(`no review: ${result.error}${result.detail ? ` (${result.detail})` : ""}`);
	log(`result written to ${join(cfg.out, "result.json")}`);
}

/** Load result.json and apply the contract again: it was produced next to untrusted input. */
function loadResult(dir) {
	const file = join(dir, "result.json");
	if (!existsSync(file)) return null;
	const result = JSON.parse(readFileSync(file, "utf8"));
	if (result.review) {
		const shape = validateShape(result.review);
		if (shape.length) {
			result.review = null;
			result.error = "invalid_review";
			result.detail = shape.slice(0, 5).join("; ");
		} else {
			const problems = checkRules(result.review, { validation: result.validation });
			if (problems.length) result.review = downgrade(result.review, problems);
		}
	}
	return result;
}

async function cmdPublish(flags) {
	const cfg = publishConfig(process.env, flags);
	const result = loadResult(cfg.out);
	if (!result) {
		warn(`nothing to publish: ${join(cfg.out, "result.json")} does not exist (did the review step run?)`);
		return;
	}
	const body = render(result);
	if (cfg.dryRun) {
		process.stdout.write(body);
		return;
	}
	const forge = createForge(cfg);
	try {
		const head = await forge.headSha(cfg.pr);
		if (result.sha && head && head !== result.sha) {
			log(`pull request #${cfg.pr} moved to ${head.slice(0, 10)} since ${result.sha.slice(0, 10)} was reviewed; not publishing a stale review`);
			return;
		}
		const existing = await forge.findComment(cfg.pr, MARKER);
		if (existing) await forge.updateComment(existing.id, body);
		else await forge.createComment(cfg.pr, body);
		log(`${existing ? "updated" : "created"} the review comment on pull request #${cfg.pr}`);
	} catch (e) {
		if (!(e instanceof ForgeError)) throw e;
		warn(`could not publish the review: ${e.message}`);
	}
}

async function main() {
	const [command, ...rest] = process.argv.slice(2);
	if (!command || command === "--help" || command === "-h" || command === "help") {
		console.log(USAGE);
		return;
	}
	if (command === "version" || command === "--version") {
		console.log(JSON.parse(readFileSync(join(HOME, "package.json"), "utf8")).version);
		return;
	}
	const flags = parseFlags(rest);
	if (command === "review") return cmdReview(flags);
	if (command === "publish") return cmdPublish(flags);
	throw new ConfigError(`unknown command "${command}"\n\n${USAGE}`);
}

main().catch((e) => {
	if (e instanceof ConfigError) {
		console.error(`::error::depreview: ${e.message}`);
		process.exit(2);
	}
	console.error(e);
	process.exit(1);
});
