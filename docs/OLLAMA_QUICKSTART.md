# Run Heimdall Fully Local with Ollama

Heimdall can diagnose failing tests, patch files, verify against your full suite, and generate complete provenance reports without sending source code, test output, or diffs outside your machine or VPC.

## 1. Prerequisites

- **Node.js** `>= 20.0.0`
- **Ollama** installed and running locally (`http://127.0.0.1:11434`)
- **Docker** *(recommended)* for `--sandbox docker` (`--network=none`, `--cap-drop=ALL`, pid/memory/CPU limits)

Pull a tool-calling coding model:

```bash
ollama pull qwen2.5-coder:14b
```

Verify Heimdall builds cleanly:

```bash
git clone https://github.com/stachenoisy/Heimdall.git
cd Heimdall
npm ci
npm run build
```

---

## 2. 60-Second Zero-Mutation Dry Run

Run Heimdall against the included example workspace with `--provider ollama` and `--dry-run`. No API key is needed and all workspace edits are rolled back automatically after verification:

```bash
node dist/bin/heimdall.js ./examples/auth-middleware \
  --cmd "node --test" \
  --provider ollama \
  --model qwen2.5-coder:14b \
  --dry-run \
  --report-md ./heimdall-local-report.md \
  --report-json ./heimdall-local-report.json
```

---

## 3. Recommended Production Pilot (Zero-Egress + Regression Gate)

For regulated, air-gapped, or client-work repositories, pair `--provider ollama` with `--sandbox docker`, a broad `--verify-cmd` gate, and a per-repo `--write-allow` boundary:

```bash
node dist/bin/heimdall.js /path/to/repo \
  --cmd "npx vitest run tests/failing.test.ts" \
  --verify-cmd "npm test" \
  --verification-mode gate \
  --write-allow "src/**" \
  --write-allow "tests/**" \
  --stateful-mode block \
  --provider ollama \
  --model qwen2.5-coder:14b \
  --ollama-url http://127.0.0.1:11434 \
  --sandbox docker \
  --docker-image node:22-alpine \
  --report-html ./heimdall-report.html \
  --report-md ./heimdall-report.md \
  --report-json ./heimdall-report.json
```

If you open draft PRs against an internal GitHub Enterprise Server, pass `--github-repo owner/repo`, `--create-pr`, `--pr-draft`, and point `GITHUB_API_URL` at your internal instance.

---

## 4. Local Provenance & Audit Trail

Every JSON, Markdown, and CSP-locked HTML report (and draft PR body) stays inside your own infrastructure and records:

- **Model & cycle provenance:** Model ID (`qwen2.5-coder:14b`), per-cycle reasoning, tool calls, and token usage (`$0.00` external API cost).
- **Deterministic output hashes:** Full SHA-256 digests (`initialFailureHash`, `testOutputHash`, `verifyOutputHash`) of the initial failure, passing test run, and verify-gate run.
- **Touched files vs. write scope:** Per-file table comparing every modified or attempted path against `--write-allow` and `WriteScopeGuard`.
- **Stateful policy reproducibility:** `statefulPolicyVersion` (`1.0.0`) and `statefulRulesetHash` (SHA-256 of active mode, built-in/custom globs, and ignore rules) so escalation decisions (exit code `3`) can be audited later.
- **Strict URL & payload guards:** `OllamaProvider` validates `ollamaBaseUrl` (`http:`/`https:`, no embedded `user:pass@`), caps `/api/chat` responses at `4 MiB`, propagates `AbortSignal`, and strips secrets via `SecretRedactor`.

---

## 5. Model Size Guide

| Model | Approximate Memory / VRAM | Tool-Calling Reliability | Best Fit |
| :--- | :--- | :--- | :--- |
| `qwen2.5-coder:7b` | ~6-8 GB RAM/VRAM (4-bit) | Basic (can lose exact `edit_file` search strings or stall on multi-step loops) | Laptop smoke tests and trivial single-line typos |
| `qwen2.5-coder:14b` *(Default)* | ~10-16 GB RAM/VRAM | Solid structured tool calling for single-file and two-file fixes | Everyday CI failures, off-by-one bugs, parsing/validation fixes |
| `qwen2.5-coder:32b` | ~22-32 GB RAM/VRAM | Strongest local reasoning and context retention | Cross-module bugs, stricter `--verify-cmd` gates, larger diffs |

Any Ollama model that supports structured OpenAI-style tool calling (such as `llama3.3`) also works via `--model <name>`.

---

## 6. Honest Expectations: Local Ollama vs. Cloud Models

- **Privacy & compliance:** With Ollama, source files, test logs, and prompts never leave your host or internal network. With Gemini, Vertex AI, or OpenRouter, snippets read by tools and command stdout/stderr are sent to that provider's API.
- **Multi-file & state-machine reasoning:** Frontier cloud models (`gemini-4-argon`, or models routed via `--provider openrouter`) handle larger context windows, subtler concurrency bugs, and multi-file refactors more reliably in fewer cycles.
- **Common local-model failure modes:** Smaller local models (`7b` and occasionally `14b`) are more likely to pass non-unique `search` strings to `edit_file`, repeat read-only inspection cycles until `maxIterations` (`8` by default), or struggle when a narrow fix breaks a neighbouring test in `--verify-cmd`. Because `WorkspaceTransaction` rolls back everything on `max_iterations`, failed attempts leave the repo clean.
- **Latency & cost:** Local inference latency depends entirely on your GPU/CPU hardware, with `$0.00` per-token API spend.

### Measure on Your Own Hardware

Run Heimdall's 5-case benchmark suite against your local Ollama instance to generate a reproducible scorecard before rolling out to a team:

```bash
npm run bench -- \
  --provider ollama \
  --models qwen2.5-coder:14b \
  --out-md ollama-bench.md \
  --out-json ollama-bench.json
```
