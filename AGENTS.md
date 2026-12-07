# AGENTS.md

Guidance for coding agents (and people) working on this repository. For what the tool does and how to deploy it, read [README.md](README.md).

## Project overview

depreview reviews dependency-upgrade pull requests with the Pi coding agent and a self-hosted model, and posts one advisory comment. It is a small Node.js CLI with no npm dependencies of its own, packaged in a Docker image together with Pi.

```
bin/depreview.mjs        CLI: `review` and `publish`
lib/config.mjs           every DEPREVIEW_* variable, turn budgets
lib/runner.mjs           one review run: sandbox, validation, model wait, Pi, result.json
lib/context.mjs          facts read from the diff: update size, stateful workloads
lib/contract.mjs         the review's shape and the verdict rules  <- the trust boundary
lib/render.mjs           result.json -> Markdown comment, with escaping
lib/forge.mjs            Gitea/GitHub REST calls for the comment
lib/releases.mjs         GitHub releases client behind the release_notes tools
lib/image-source.mjs     OCI label lookup behind the image_source tool
lib/websearch.mjs        Keenable client behind the web_search and web_fetch tools
lib/versions.mjs         version parsing and comparison
agent/extension.ts       Pi extension: the research tools, submit_review and the guards (turn budget, read-only)
agent/prompts/reviewer.md   review method and verdict policy for the model
agent/skills/*/SKILL.md     per-ecosystem checklists, loaded as Pi skills
examples/                workflows to copy into the repository being reviewed
test/                    unit tests; test/e2e/ runs the real Pi against a scripted model
```

## Setup and commands

Node.js 22 or newer for the unit tests; Docker for everything else. There is nothing to install: `npm install` is not needed.

```sh
npm test                          # unit tests (seconds, no network)
docker build --target test .      # unit + end-to-end tests inside the image
docker build -t depreview:dev .   # the image, with the Flux validation tools
```

Iterating on the end-to-end tests without rebuilding the image each time:

```sh
chmod -R a+rX .   # the tests drop to an unprivileged user that must be able to read the tree
docker run --rm -v "$PWD":/src -w /src -e DEPREVIEW_HOME=/src depreview:dev npm run test:e2e
```

Run both suites before every commit. A change to `agent/extension.ts`, `lib/runner.mjs` or the Pi version is not tested until the end-to-end suite has run: the unit tests do not load Pi.

Trying a review by hand, outside CI:

```sh
docker run --rm -v /path/to/checkout:/workspace -w /workspace \
  -e DEPREVIEW_LLM_BASE_URL -e DEPREVIEW_LLM_MODEL -e DEPREVIEW_LLM_API_KEY \
  -e DEPREVIEW_OUT=/workspace/.depreview-out \
  depreview:dev sh -c 'depreview review --base main --title "Update x to 2.0" && depreview publish --dry-run'
```

## Code style

- Plain JavaScript, ES modules (`.mjs`), tabs, double quotes, semicolons. No build step, no TypeScript outside `agent/extension.ts` (Pi loads that file itself).
- No runtime npm dependencies. Use Node's standard library; `fetch` and `node:test` are enough. Adding a dependency needs a reason stated in the commit message.
- Comments say why, not what. Each module starts with a short comment on its job.
- Text shown to people (comment, log lines, errors) is written in plain sentences and says what to do next when something is wrong.
- Settings are environment variables read in `lib/config.mjs` and nowhere else. A new variable is documented in README.md in the same commit.

## Testing

- Unit tests: one `test/<module>.test.mjs` per module in `lib/`, using `node:test` and `node:assert/strict`. Tests that need an HTTP API start a local server and point the module at it with an environment variable; nothing in the test suites touches the network.
- `test/e2e/review.test.mjs` runs the CLI and the real Pi agent against a scripted model served by the test itself. Add a scenario there when you change a guard, a tool, or anything about how Pi is started.
- A new rule in `lib/contract.mjs` needs a test for the case it rejects and one for the nearest case it allows.
- The scripted model cannot tell you whether a prompt or skill change helps. For that, run a real review on a known pull request and read the comment.

## Security considerations

This tool feeds untrusted text to a model that can run shell commands. These invariants are the reason the design is safe to run; do not weaken one without saying so plainly in the commit message and README.

1. **The agent never shares a process, environment or step with the forge token.** `review` must not read `DEPREVIEW_TOKEN`; `publish` must not start the model.
2. **The agent and the validation command run as the unprivileged `reviewer` user with a clean environment** when the CLI runs as root. New variables reach them only through `childEnv` in `lib/runner.mjs`.
3. **Anything the model wrote is untrusted.** `result.json` is re-validated by `publish`. Every string from the review goes through `inline()` in `lib/render.mjs` before it reaches the comment. Never interpolate a review field into Markdown directly.
4. **Verdict rules live in `lib/contract.mjs`, not in the prompt.** The prompt explains; the contract enforces. A failed or missing review is never rendered as a pass.
5. **The exit code never carries the verdict.** The job must end green for `PASS`, `FAIL`, `INCONCLUSIVE` and "no result" alike, or it would interfere with merging.
6. **Read-only tools only.** `write` and `edit` are not offered to the model, and the tool list in `lib/runner.mjs` is an allowlist.
7. **Local model only.** One OpenAI-compatible endpoint from `DEPREVIEW_LLM_BASE_URL`. Do not add hosted-model providers or fallbacks. This covers the research tools too: `lib/websearch.mjs` asks Keenable for search results and page text only, never for generated answers (`disable_cards`, no `prompt` on fetch).

Policy that is deliberately **lenient**: upgrades of stateful workloads are not treated more strictly than others. `lib/context.mjs` detects them only to add a reminder line to the comment. Do not add contract rules that fail or downgrade a review because a workload has persistent data.

Never commit a real key, token or internal hostname. Examples use `example.com`.

## Commits

- One logical change per commit, imperative subject line under about 70 characters, body explaining why when it is not obvious.
- Tests and documentation change in the same commit as the behaviour they describe.
- When Pi is upgraded (`PI_VERSION` in the Dockerfile), run the end-to-end suite and check the flags in `lib/runner.mjs` and the event names in `agent/extension.ts` against the new version's documentation.
