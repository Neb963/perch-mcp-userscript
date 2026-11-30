# CI guidelines

SPEC.md defines acceptance obligations. Tests and CI prove bounded observations, not independent product authority.

## Reproducible offline checks

Use Node.js 22 and npm ci --no-fund. Run npm run typecheck, npm test, npm run build and npm run verify:artifacts (npm run check combines them). The offline workflow also runs synthetic gateway capacity measurements and Wrangler dry-run with CLOUDFLARE_CF_FETCH_ENABLED=false and WRANGLER_SEND_METRICS=false. Never dispatch verify-deployed-gateway or contact a production/preview endpoint. No deployment, credentials or actual generator effects.

Use focused tests for bounded changes and full checks for broad changes or final candidates. PR checkpoints compare the exact preceding ancestor HEAD, never a synthetic merge commit. With a completed preceding run, changes exclusively to README.md, AGENTS.md, docs/OPERATOR.md, todo.md, memory.md, learned.md or ci-guidelines.md run structural/link/whitespace checks and scope-selection tests; knowledge-only changes additionally run the knowledge consistency tests, locked build and artifact verification. Mixed documentation/knowledge changes use the knowledge scope. Changes exclusively to the artifact verifier or dedicated compute Worker integration test (and non-normative docs) run typecheck, locked build and artifact verification; the latter executes the exact static QuickJS bundle extracted from the XPI in a Node Worker, not Firefox. Previous source failures remain unresolved; the workflow summary identifies the preceding run conclusion and targeted scope. Missing ancestry/evidence, unknown paths, SPEC, source, tests, configuration, workflow changes and manual dispatch run full verification. Narrow source scopes only after proving dependency impact. Run independent build/artifact verification even after source-test failure so an unrelated regression cannot block packaging evidence; do not publish tested release packages on failed jobs. Explicit full qualification runs capacity, dry-run and strict conformance even if an independent check fails. Keep the required verify job and no automatic cancellation of active runs. Targeted results do not establish release qualification.

## Evidence

Unit and integration evidence uses independent expectations and deterministic synthetic fixtures. Browser-specific evidence uses the shipped XPI in isolated Firefox with local fixtures where available. Owner acceptance uses real Firefox/ChatGPT/Perchance/deployment only after explicit authorization. Keep tiers separate. A passing structural inventory, mocked API or synthetic browser cannot establish live conformance.

Record exact source SHA/tree, command, runner, case identifiers and actual pass/fail/skip results; mandatory missing/skipped cases fail their tier. Record fixture, SPEC and artifact digests, and verify artifact allowlist and downloaded bytes. Report actual capacity coefficients and target misses. Store detailed current evidence in CI artifacts and PR, not historical repository reports.

Optional synthetic real-renderer layout fixture: run `BROWSER_EXECUTABLE=/absolute/path/to/installed/firefox BROWSER_ENGINE=firefox node tests/e2e/manager-layout.mjs` with `playwright-core` available (or `PLAYWRIGHT_MODULE` pointing to an installed compatible package). The fixture blocks all non-file requests and verifies the single console at desktop/mobile sizes; it is not shipped-XPI or provider acceptance evidence. Do not download browsers or contact providers as part of this command.

Manual dispatch with `qualification: true` runs the full workflow and requires strict offline conformance. A transition report or targeted checkpoint is not qualification.
