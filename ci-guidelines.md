# CI guidelines

SPEC.md defines acceptance obligations. Tests and CI prove bounded observations, not independent product authority.

## Reproducible offline checks

Use Node.js 22 and npm ci --no-fund. Run npm run typecheck, npm test, npm run build and npm run verify:artifacts (npm run check combines them). The offline workflow also runs synthetic gateway capacity measurements and Wrangler dry-run with CLOUDFLARE_CF_FETCH_ENABLED=false and WRANGLER_SEND_METRICS=false. Never dispatch verify-deployed-gateway or contact a production/preview endpoint. No deployment, credentials or actual generator effects.

Use focused tests for bounded changes and full checks for broad changes or final candidates. Verify the actual checkout SHA/tree, not a synthetic merge commit. The PR workflow selects handoff-only verification only for changes exclusively to todo.md, memory.md or learned.md, on an ancestor transition whose exact preceding HEAD has a successful verification run. It checks document structure, size, local links and whitespace. Missing evidence, ambiguous impact, workflow dispatch, SPEC, source, knowledge, build/configuration and test changes run the full transition workflow. Required job name remains verify; do not cancel in-progress verification automatically. Handoff success inherits no release qualification. Expand targeted selection only with verified dependency impact; avoid rerunning unchanged failures without diagnosis.

## Evidence

Unit and integration evidence uses independent expectations and deterministic synthetic fixtures. Browser-specific evidence uses the shipped XPI in isolated Firefox with local fixtures where available. Owner acceptance uses real Firefox/ChatGPT/Perchance/deployment only after explicit authorization. Keep tiers separate. A passing structural inventory, mocked API or synthetic browser cannot establish live conformance.

Record exact source SHA/tree, command, runner, case identifiers and actual pass/fail/skip results; mandatory missing/skipped cases fail their tier. Record fixture, SPEC and artifact digests, and verify artifact allowlist and downloaded bytes. Report actual capacity coefficients and target misses. Store detailed current evidence in CI artifacts and PR, not historical repository reports.

Optional synthetic real-renderer layout fixture: run `BROWSER_EXECUTABLE=/absolute/path/to/installed/firefox BROWSER_ENGINE=firefox node tests/e2e/manager-layout.mjs` with `playwright-core` available (or `PLAYWRIGHT_MODULE` pointing to an installed compatible package). The fixture blocks all non-file requests and verifies the single console at desktop/mobile sizes; it is not shipped-XPI or provider acceptance evidence. Do not download browsers or contact providers as part of this command.

Manual dispatch with `qualification: true` runs the full workflow and requires strict offline conformance. A transition report or targeted checkpoint is not qualification.
