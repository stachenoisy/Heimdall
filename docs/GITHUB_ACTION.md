# GitHub Action & Draft Pull Request Automation

Heimdall v1.1 ships a composite GitHub Action (`action.yml`) and a hardened VCS integration (`src/vcs/git.ts`, `src/vcs/github-pr.ts`) that diagnoses failing CI suites, verifies minimal patches, pushes a dedicated `heimdall/fix-<runId>` branch, and opens a pull request with the redacted Markdown diagnostic report.

---

## Composite Action (`action.yml`)

### Inputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `target-dir` | `.` | Target repository directory to inspect and repair. |
| `test-command` | `npm test` | Operator-configured test command executed inside the sandbox. |
| `verify-command` | `""` | Final verification gate command (for example the full test suite). Defaults to `test-command`. |
| `verification-mode` | `gate` | How `verify-command` is applied: `gate` (must pass) or `warn` (report only). |
| `write-allowlist` | `""` | Optional comma-separated workspace-relative globs restricting agent writes. |
| `stateful-path-mode` | `block` | How writes to stateful paths (migrations, infra, CI, queues) are handled: `block`, `flag`, or `off`. |
| `stateful-path-patterns` | `""` | Optional comma-separated extra stateful path globs. |
| `stateful-path-ignore` | `""` | Optional comma-separated globs exempted from stateful path classification. |
| `provider` | `gemini` | LLM provider: `gemini`, `vertex`, `ollama`, or `openrouter`. |
| `model` | `gemini-3.8-flash` | Model ID to use for repair. |
| `gemini-api-key` | `""` | Gemini API key (required when `provider: gemini`). |
| `vertex-project` | `""` | Google Cloud project ID (required when `provider: vertex`). |
| `vertex-location` | `us-central1` | Google Cloud Vertex AI region. |
| `ollama-base-url` | `http://127.0.0.1:11434` | Ollama endpoint URL (when `provider: ollama`). |
| `openrouter-api-key` | `""` | OpenRouter API key (required when `provider: openrouter`). |
| `openrouter-base-url` | `https://openrouter.ai/api/v1` | OpenRouter API base URL (when `provider: openrouter`). |
| `openrouter-site-url` | `""` | Optional `HTTP-Referer` URL sent to OpenRouter. |
| `openrouter-app-name` | `Heimdall` | Optional `X-Title` header sent to OpenRouter. |
| `max-iterations` | `8` | Maximum ReAct repair cycles (`1..25`). |
| `max-token-budget` | `250000` | Cumulative token ceiling (`1000..2000000`). |
| `command-timeout-ms` | `60000` | Subprocess timeout in milliseconds (`1000..300000`). |
| `sandbox` | `local` | Sandbox backend: `local` or `docker`. |
| `dry-run` | `false` | Simulate repair and roll back all workspace changes. |
| `create-pr` | `false` | Push branch and open a PR when outcome is `resolved`. |
| `pr-base` | `main` | Base branch for generated pull requests. |
| `pr-draft` | `true` | Open generated pull requests as drafts. |
| `github-token` | `""` | GitHub token used to push repair branches and create PRs. |
| `report-json` | `heimdall-report.json` | Output path for the JSON diagnostic report. |
| `report-markdown` | `""` | Optional output path for the Markdown diagnostic report. |
| `node-version` | `22` | Node.js version provisioned by `actions/setup-node`. |

### Outputs

| Output | Description |
| :--- | :--- |
| `outcome` | Final `RepairOutcome` (`already_passing`, `resolved`, `dry_run_resolved`, `escalated`, `max_iterations`, `token_budget_exceeded`, `aborted`, `error`). |
| `report-json` | Path to the generated JSON diagnostic report. |

---

## Workflow Setup (`.github/workflows/self-heal.example.yml`)

Use explicit minimal permissions (`contents: write`, `pull-requests: write` only when `create-pr: "true"`), safe triggers such as `workflow_dispatch` or `workflow_run` on trusted branches, and commit-SHA-pinned third-party actions:

```yaml
name: Heimdall Self-Heal

on:
  workflow_dispatch:
    inputs:
      test-command:
        description: "Test command to execute and repair"
        required: false
        default: "npm test"
      dry-run:
        description: "Simulate repair and roll back changes"
        required: false
        default: "false"
      pr-draft:
        description: "Open pull request as draft"
        required: false
        default: "true"

permissions:
  contents: write
  pull-requests: write

jobs:
  self-heal:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Checkout repository
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2

      - name: Install project dependencies
        run: npm ci --ignore-scripts

      - name: Run Heimdall autonomous repair
        uses: stachenoisy/Heimdall@<COMMIT_SHA>
        with:
          target-dir: "."
          test-command: ${{ github.event.inputs.test-command }}
          provider: "gemini"
          model: "gemini-3.8-flash"
          gemini-api-key: ${{ secrets.GEMINI_API_KEY }}
          sandbox: "local"
          dry-run: ${{ github.event.inputs.dry-run }}
          create-pr: "true"
          pr-base: "main"
          pr-draft: ${{ github.event.inputs.pr-draft }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          report-json: "heimdall-report.json"
          report-markdown: "heimdall-report.md"
```

---

## Automated Draft PR Lifecycle (`--create-pr`)

When `--create-pr` (`HEIMDALL_CREATE_PR=true`) is enabled from the CLI or GitHub Action:

1. **Resolution Gate:** `openRepairPullRequest()` (`src/vcs/github-pr.ts`) runs **only** when `report.outcome === "resolved"`, `!config.dryRun`, `!report.rolledBack`, and `report.patches.length > 0`. Dry runs, escalated runs, and failed repairs never push branches or open PRs.
2. **Branch Creation & Commit:** `GitRepository` (`src/vcs/git.ts`) creates `heimdall/fix-<shortRunId>`, stages only `report.patches.map(p => p.path)` with `git add -- ...`, commits with an RCA title (`fix(heimdall): <summary>`, capped at `72` chars), and pushes to `origin`.
3. **Pull Request Creation:** `GitHubPrClient` posts to `/repos/<owner>/<repo>/pulls` with the redacted Markdown report (`<= 60,000` chars) and `draft: true` by default (`--pr-draft`). Every PR body includes the **Safety & Verification Evidence** section detailing sandbox mode, exact test and verify commands, SHA-256 hashes of test/verify outputs, verification scope, a per-file `Touched Files vs. Write Scope` allowlist table, `statefulPolicyVersion` + `statefulRulesetHash`, stateful path flags, and rollback status.

### CLI Usage for Local PR Creation

```bash
export GEMINI_API_KEY=your_gemini_api_key
export GITHUB_TOKEN=ghp_your_token

node dist/bin/heimdall.js /path/to/repo \
  --cmd "npm test" \
  --create-pr \
  --github-repo owner/repo \
  --pr-base main \
  --pr-draft
```

---

## Security & Supply-Chain Controls

- **Zero `${{ ... }}` Script Interpolation:** `action.yml` binds every input and GitHub context variable strictly through step `env:` (`INPUT_TARGET_DIR`, `INPUT_TEST_COMMAND`, etc.) and references `"$ENV_VAR"` in Bash, preventing workflow injection via branch names or dispatch inputs.
- **Commit-SHA Pinning:** `action.yml` pins `actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020` (`v4.4.0`), and `.github/workflows/self-heal.example.yml` pins `actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683` (`v4.2.2`).
- **Hardened `git` Invocation (`GitRepository`):** Spawns `git` with `execFile(..., { shell: false })`, `GIT_TERMINAL_PROMPT=0`, an allowlisted environment stripping `GEMINI_API_KEY` and cloud tokens, strict regex validation on branch/remote names (blocking leading `-`, `..`, `//`, `.lock`), and `--` separators before all staged file paths.
- **Token Redaction & HTTPS Enforcement (`GitHubPrClient`):** Rejects non-`https:` GitHub API URLs (except loopback `localhost`/`127.0.0.1` for local tests), validates `owner/repo` slugs, caps response reads at `1 MiB`, and adds `token` to `SecretRedactor` so API errors never leak `GITHUB_TOKEN`.
