# depreview

An advisory reviewer for dependency-upgrade pull requests, built on the [Pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) and a model you host yourself.

When Renovate opens a pull request, depreview reads the upstream release notes for every version in between, checks them against how the repository actually uses the dependency, and posts one comment: `PASS`, `FAIL` or `INCONCLUSIVE`, with the evidence. It does not approve, block or merge anything.

It runs as a CI job in the repository being updated (Gitea Actions; GitHub Actions should work but is untested). The only model it talks to is the OpenAI-compatible endpoint you give it.

## What a review looks like

Shortened from a real run on a Traefik chart upgrade from 40.3.0 to 43.0.0 (26 releases):

```markdown
## ❌ Dependency review: FAIL

**traefik** (helm) `40.3.0` → `43.0.0` · major · upstream
Risk **medium** · confidence **high**

> The bump crosses chart v41.0.0, which renamed the logging values: logs.general → log and
> logs.access → accessLog. The HelmRelease still uses the old keys
> (infra/components/traefik-internal.yaml:34-39), so helm template fails with "additional
> properties 'logs' not allowed" — this is exactly why the harness validation failed. [...]

| Release | Kind | Change | Impact here |
|---|---|---|---|
| v41.0.0 | Breaking | Logging values renamed [...] | **Affects this repo**: HelmRelease still sets logs.general.level [...] |
| v42.0.0 | Breaking | Chart now requires Kubernetes v1.30 or higher. | Unknown: no Kubernetes version is stated anywhere in the repo |

Releases the reviewer says it read: 26 (v41.0.0 … v43.0.0).
Release notes served by the harness: 26 (traefik/traefik-helm-chart v41.0.0 … v43.0.0), 3 of them shortened to fit.

### Validation
`sh scripts/validate.sh` failed (exit 1). Run by the harness, not reported by the model.

### Next steps
- Rename values in infra/components/traefik-internal.yaml:34-39: logs.general.level → log.level [...]
```

The comment also lists where the repository uses the dependency, what the reviewer could not verify, and the validation output. It is updated in place when the pull request changes.

## How it works

One CI job, two steps, one image.

```
depreview review                          depreview publish
────────────────                          ─────────────────
1. copy the two commits into a sandbox    1. read result.json, apply the
2. run your validation command            contract again
3. wait for the model                     2. skip if the pull request moved on
4. run the Pi agent (read-only tools)     3. create or update the comment
5. check the review against the rules
6. write result.json
```

The **review** step holds the model key and nothing else. The **publish** step holds the forge token and never runs the model. The file between them, `result.json`, is treated as untrusted and re-validated before anything is posted.

What the agent gets:

| Tool | What it does |
| --- | --- |
| `read`, `grep`, `find`, `ls`, `bash` | Look at the repository and fetch public pages. Commands that write to a remote, a registry or a cluster are refused. |
| `image_source` | Reads an image's OCI labels from its registry to find the source repository. |
| `release_notes` | Returns the notes of **every** release between two versions of a GitHub repository, so intermediate releases cannot be skipped. |
| `release_note` | One release's notes in full, when the range view shortened it. |
| `web_search` | Searches the web through [Keenable](https://keenable.ai), for what release notes do not answer: a changelog kept outside GitHub, an upgrade guide, which version of a dependency another application supports. |
| `web_fetch` | Reads one public page as Markdown, also through Keenable. |
| `submit_review` | Records the review. The only way to finish. |

### Web search

`web_search` and `web_fetch` are on by default and need no key: without one they use Keenable's shared limit, which is counted per IP address. Set `DEPREVIEW_KEENABLE_API_KEY` to use your own allowance, or `DEPREVIEW_WEB_SEARCH=off` to remove both tools.

- A review may make 20 searches and page fetches together. The comment's footer says how many it made, and `result.json` lists the pages it read.
- Pages are fetched by Keenable's servers, not by the runner, and Keenable refuses private and internal addresses.
- Only search and plain fetch are used. Keenable's generated answers are switched off, so the local model stays the only model in a review.
- Search queries and fetched URLs leave your network and are logged by Keenable. They are written by the model from what it reads in the repository, so treat them as you would any outbound request from the reviewer.

### Verdicts are checked in code

The model proposes a verdict; `lib/contract.mjs` decides whether the evidence allows it. A review that breaks a rule is sent back to the model up to three times, then downgraded to `INCONCLUSIVE` with the reason shown.

- `PASS` is refused if your validation command failed, a check the reviewer ran failed, a breaking change is marked as affecting the repository, a breaking change or removal has unknown effect, or no release notes were read.
- `FAIL` needs a concrete cause: a change marked as affecting the repository, a failed check, or failed validation.
- `INCONCLUSIVE` must say what could not be verified.
- Evidence that names a file must name a file that exists.

A run that produces no review (model down, time-out, malformed output) is reported as **no result**. It is never shown as a pass.

### Stateful workloads

Databases, search indexes and anything else with a volume are upgraded routinely, so depreview does not hold them to a stricter standard. A stateful upgrade passes when the release notes describe no manual migration and the repository already follows the documented upgrade path. The comment adds a one-line reminder that data is involved and the review suggests a backup. Nothing more: there is no rule in the contract about stateful workloads.

### Turn budgets

A local model is slow, so the number of model turns depends on the size of the update: 10 for a digest, 14 for a patch, 20 for a minor, 32 for a major. When the budget is spent, every tool except `submit_review` is refused.

## Setup

### 1. Get the image

A prebuilt image is published from this repository's `main` branch:

```
ghcr.io/pfrybar-agent/depreview:edge
```

`edge` moves with every commit. Pin it by digest, or build your own:

```sh
docker build -t git.example.com/you/depreview:0.1.0 .
docker push git.example.com/you/depreview:0.1.0
```

The default image includes `flate`, `kubeconform` and `yq` for validating a Flux repository. `--target base` builds the reviewer alone; add your own tools on top of it if your validation command needs others.

`.github/workflows/ci.yml` tests, builds and pushes the image. On GitHub it pushes to the repository's own package (`ghcr.io/<owner>/<repository>`) with the job's token, so a fork publishes its own image without any setup. On Gitea, or for another registry, it needs a variable and two secrets; see the comments at its top. A `v*` tag publishes that version and `latest`.

### 2. Create two credentials

- **A model key**, limited to the review model. The agent can read this key (Pi needs it to call the model), and the agent reads untrusted text, so give it a key that can do nothing else and has a spending or rate limit.
- **A forge token** for a bot user that may comment on pull requests. On Gitea: scopes `write:issue` and `read:repository`, and the bot needs read access to the repository.

Store them as the Actions secrets `DEPREVIEW_LLM_API_KEY` and `DEPREVIEW_TOKEN`.

### 3. Add the workflow

Copy [`examples/gitea-workflow.yml`](examples/gitea-workflow.yml) to `.gitea/workflows/depreview.yml` in the repository Renovate updates, and fill in the image, the model URL and the model name. [`examples/github-workflow.yml`](examples/github-workflow.yml) is the GitHub twin (untested).

Three lines in it matter:

- `if: startsWith(github.head_ref, 'renovate/')` keeps the agent away from everyone else's pull requests.
- `persist-credentials: false` on the checkout. depreview refuses to run if it finds a token in `.git/config`.
- `fetch-depth: 0`, so the base commit is available.

Do not make the job a required status check.

### 4. Renovate and automerge

The job ends green whatever the verdict, so it never blocks Renovate's automerge by failing. It does delay it: Renovate waits for running checks, and a review takes two to eight minutes. If you automerge, a `FAIL` comment will not stop the merge. Keep automerge for the updates you would merge unread anyway, and read the comment on the rest.

## Configuration

All settings are environment variables.

### `depreview review`

| Variable | Default | Meaning |
| --- | --- | --- |
| `DEPREVIEW_LLM_BASE_URL` | required | OpenAI-compatible base URL, ending in `/v1` |
| `DEPREVIEW_LLM_MODEL` | required | Model name as the endpoint knows it |
| `DEPREVIEW_LLM_API_KEY` | required | Key for the endpoint |
| `DEPREVIEW_LLM_CONTEXT_WINDOW` | `128000` | The model's context window, in tokens |
| `DEPREVIEW_LLM_MAX_TOKENS` | `8192` | Output limit per turn |
| `DEPREVIEW_LLM_WAIT_SECONDS` | `600` | How long to wait for a busy or loading model before giving up |
| `DEPREVIEW_VALIDATE_CMD` | none | Shell command that validates the repository. Runs in the sandbox as the unprivileged user, with no secrets. Its exit code and output are given to the reviewer as a fact. |
| `DEPREVIEW_VALIDATE_TIMEOUT` | `900` | Seconds allowed for the validation command |
| `DEPREVIEW_TIMEOUT` | `1200` | Seconds allowed for the whole review step |
| `DEPREVIEW_MAX_TURNS` | by update size | Fixed turn budget, overriding the table above |
| `DEPREVIEW_PASS_ENV` | none | Comma-separated names of variables to pass through to the validation command and the agent. Everything else is withheld. |
| `DEPREVIEW_RESEARCH_GITHUB_TOKEN` | none | A GitHub token with **no** scopes, used to read public release notes. Without it GitHub allows 60 requests an hour per address. The agent can read this token, which is why it must have no scopes. |
| `DEPREVIEW_WEB_SEARCH` | on | `off` removes the `web_search` and `web_fetch` tools |
| `DEPREVIEW_KEENABLE_API_KEY` | none | A Keenable key, for your own rate limit and allowance instead of the shared keyless one. The agent can read this key. |
| `DEPREVIEW_MCP_URL`, `DEPREVIEW_MCP_TOKEN` | none | An optional MCP server (streamable HTTP) with extra research tools. Untested. |
| `DEPREVIEW_ALLOW_GIT_CREDENTIALS` | unset | `1` runs even though the checkout holds Git credentials |
| `DEPREVIEW_OUT` | `$RUNNER_TEMP/depreview` | Where `result.json`, `events.jsonl` and `agent.stderr` are written |

### `depreview publish`

| Variable | Default | Meaning |
| --- | --- | --- |
| `DEPREVIEW_TOKEN` | required | Forge token that may comment on the pull request |
| `DEPREVIEW_API_URL` | `$GITHUB_API_URL` | Forge API base URL, for example `https://git.example.com/api/v1` |
| `DEPREVIEW_OUT` | `$RUNNER_TEMP/depreview` | Where the review step wrote `result.json` |

`depreview publish --dry-run` prints the comment instead of posting it.

The repository, the pull request number, the title and the two commits come from the Actions event (`GITHUB_REPOSITORY`, `GITHUB_EVENT_PATH`). Outside Actions, pass `--base`, `--head`, `--title`, `--pr` and `--repo`.

### Exit codes

| Code | When |
| --- | --- |
| `0` | Always, once the tool is set up: any verdict, and also no result (model down, time-out, a fault inside the review). The comment says which. |
| `2` | A setup problem a person must fix: a missing variable, credentials in the checkout, a base commit that is not in the checkout |
| `1` | An unexpected error outside the review itself |

## Security model

Everything the agent reads is untrusted: the pull request description, the repository's files, release notes, web pages, command output. The design assumes a release note can contain a prompt injection, and limits what a hijacked agent can do.

| Protection | How |
| --- | --- |
| No forge token near the agent | The token exists only in the publish step, a different process that starts after the agent and its children are killed. |
| No cluster access | The image has no kubeconfig and the job is given none. |
| No Git credentials | The agent works in a fresh copy that holds only the two commits. depreview refuses to start if the checkout carries credentials. |
| No other secrets | The validation command and the agent run as an unprivileged user (uid 10001) with a clean environment: `PATH`, `HOME`, and for the agent the model key and the optional research token and Keenable key. Other variables of the job reach them only if you name them in `DEPREVIEW_PASS_ENV`. |
| No lasting processes | Everything the unprivileged user started is killed when the review step ends. |
| A hijacked verdict is bounded | `PASS` still has to satisfy the rules in code, and a failed validation cannot be passed. The comment is rendered from typed fields with Markdown, HTML, `@mentions` and issue references neutralised. |
| A stale review is not posted | Publish compares the reviewed commit with the pull request's head. |

What is **not** protected:

- **Network egress.** The agent can reach the internet and anything else the CI runner can reach. It could send what it can see (the repository's contents, the model key, the research token and the Keenable key) to another host, or put it in a search query. Restrict the runner's network if that matters; the reviewer needs the model endpoint, `api.github.com`, `api.keenable.ai`, container registries and whatever your validation command downloads.
- **The model key.** See above: scope it narrowly.
- **A wrong verdict.** The rules stop verdicts the evidence contradicts. They cannot tell whether the model read the notes carefully. That is why the output is a comment and not a status.
- **The write-command filter** on `bash` is a guard against mistakes, not a sandbox. The real protection is that the agent holds no credentials.

## Extending

- **Ecosystem knowledge** lives in `agent/skills/<name>/SKILL.md`. Each directory there is loaded as a Pi skill; the model reads one when its description matches the change. Add a directory, rebuild the image.
- **Review method and verdict policy** are in `agent/prompts/reviewer.md`.
- **Hard rules** are in `lib/contract.mjs`. Put a rule there, with a test, when it must hold no matter what the model says.

## Limitations

- Comment only. No commit status, no approval, no merge decision.
- Local model only by design: one OpenAI-compatible endpoint, no fallback to a hosted model. Web search is a search index, not a model.
- `release_notes` reads GitHub releases. For projects that publish notes elsewhere the model has to find them with `web_search`, and nothing checks that it read every version in between.
- Web search depends on one outside service. When it is rate limited or down, the tools return an error and the review carries on without them.
- Tested against Gitea 1.25 with a simulated Actions job. Not yet run on a real Gitea Actions runner, and not at all on GitHub.
- Renovate's reaction to this job (waiting while it runs, automerging when it is green) is expected behaviour, not something tested here.

## What has been tested

With a 27B model served by vLLM behind an OpenAI-compatible gateway, in a container that imitates a Gitea Actions job, publishing to Gitea 1.25:

| Pull request | Verdict | Time | Turns | Input tokens | Notes |
| --- | --- | --- | --- | --- | --- |
| Traefik chart 40.3.0 → 43.0.0, validation fails | `FAIL` | 262 s | 4 of 32 | 62k | Named the renamed values key and the lines that set it; all 26 releases served |
| Meilisearch image v1.56.1 → v1.59.0 in a StatefulSet, no validation command | `PASS` | 149 s | 4 of 20 | 46k | Found the source repository from the image labels; all 4 releases served; backup suggested |
| The same Meilisearch change, with web search | `PASS` | 137 s | 5 of 20 | 56k | One search and one page read: found the application's own upgrade guide for this dependency and checked the manifest against it. Comment rendered with `--dry-run`, not posted. |

The verdicts match what the release notes say. Three runs show the pipeline works; they do not measure how often the model is right.

The automated tests cover the rest with a scripted model: verdicts rejected by the rules, a model that answers in prose, blocked write commands, the turn budget, an unreachable model, a stale pull request, a checkout owned by another user, credentials left in the checkout, and web search with a key, without one and switched off.

## Development

See [AGENTS.md](AGENTS.md).

```sh
npm test                           # unit tests, no dependencies
docker build --target test .       # unit and end-to-end tests with the real Pi agent and a scripted model
```
