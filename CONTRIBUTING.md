# Contributing to Heimdall

Contributions are welcome. Heimdall is a security-critical autonomous repair engine, so every change is expected to preserve strict filesystem, subprocess, budget, and output boundaries.

## Development Setup

```bash
git clone https://github.com/your-org/heimdall.git
cd heimdall
npm ci
```

Requirements:
- Node.js >= 20.0.0
- npm >= 10

## Verification Checks

Run the full verification suite before opening a pull request:

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

## Coding Standards

- **TypeScript (`NodeNext`):** Use explicit `.js` extensions on all relative ESM imports. Keep `strict` and `noUncheckedIndexedAccess` clean.
- **Formatting & Linting:** Enforced via Biome (`biome.json`). Run `npm run format` if needed, and verify `npm run lint` passes with zero warnings.
- **Validation:** Validate untrusted inputs (CLI flags, `.heimdallrc.json`, LLM tool arguments) with strict Zod schemas (`.strict()`).
- **Comments:** Keep comments concise and explain invariants, OS quirks, or security rationale rather than restating code.

## Security-Critical Modules

Changes touching the following areas require targeted regression tests:
1. `src/sandbox/path-guard.ts` and `src/security/policy.ts` (canonical path resolution, symlink/hardlink checks, sensitive file exclusions).
2. `src/sandbox/process-runner.ts` and `src/sandbox/docker-runner.ts` (environment allowlisting, process-tree termination, Docker hardening flags).
3. `src/sandbox/transaction.ts` (pre-mutation snapshots and guaranteed rollback).
4. `src/security/redactor.ts` and `src/reporting/html-report.ts` (secret scrubbing and XSS/CSP invariants).

## Reporting Security Issues

Do not open public issues for security vulnerabilities. Follow the disclosure process in [SECURITY.md](SECURITY.md).
