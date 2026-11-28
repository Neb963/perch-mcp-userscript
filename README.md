> **2026-11-28 operator correction:** The paired XPI was blocked because the Worker still deployed v1 assignment/execution flags and presented the old UI. The current fix is [PR #39](https://github.com/Neb963/perch-mcp-userscript/pull/39) — task-first Firefox console, enabled v2 rollout, explicit old-configuration reset and safe empty-entity delete. Once merged and exact-head verified, follow the [short XPI quickstart](docs/v0.3/OPERATOR-QUICKSTART.md). Do **not** rotate pairing secrets to repair a v1/v2 configuration mismatch. Old Workspaces/Agents are retired, not migrated automatically; historical operation evidence is retained for safety.

# Perch MCP

Perch MCP connects external AI web clients to independent Perchance editor tabs through remote MCP. Target: **one self-contained Firefox WebExtension XPI and one Cloudflare Worker deployment**; no Violentmonkey, companion extension, daemon, VPN or tunnel.

**Current status:** A self-contained Firefox XPI and matching Cloudflare Worker are **implemented and offline CI-tested**, including the 19-tool v2 client, IndexedDB, preview capture path, independent storage scopes, bounded one-second local authorization refresh, and sanitized diagnostics. Real Firefox/Perchance/ChatGPT operation and existing-gateway pairing migration remain untested and operator-controlled. Start with [personal-use plan](docs/v0.3/USER-READY-PLAN.md) and [first-run guide](docs/v0.3/XPI-FIRST-RUN.md). The historical atomic register is retained for reference, not a prerequisite to personal debugging.

## Authority
- **[Accepted single Firefox extension amendment](docs/v0.3/FIREFOX-EXTENSION-AUTHORITY.md)** — current browser, screenshot and packaging requirements; supersedes contradictory historical guidance.
- [Extension implementation/rollback verification plan](docs/v0.3/FIREFOX-EXTENSION-VERIFICATION.md).
- [Current autonomous agent prompt](docs/v0.3/PERCH-MCP-V0.3-AUTONOMOUS-COMPLETION-PROMPT.md).
- [Client specification](CLIENT_SPEC.md) — product contract.
- [Architecture](docs/DESIGN.md) — implementation design.
- [Tool contract](docs/TOOLS.md) — current v2 tools and compatibility inventory.
- [Protocol and persistence](docs/PROTOCOL.md) — management routes, transport, fencing and persistence contracts.
- [Parity investigation addendum](docs/PARITY_NOTES.md) — additional evidence and blockers.
- [Default development workflow](docs/DEFAULT_WORKFLOW.md) — editable, client-neutral workflow seed.
- [Deployment and operator UX](docs/SETUP.md) — setup and maintenance contract.
- [Evidence](docs/EVIDENCE.md) — provenance, assumptions and feasibility gates.
- [Verification](docs/TEST_PLAN.md) — release evidence.
- [Implementation phases](todo.md) — current execution ledger.
- [Agent governance](AGENTS.md).

The repository is the complete coding handoff. Start with [HANDOFF.md](docs/HANDOFF.md), [Perchance adapter reference](docs/PERCHANCE_ADAPTER.md), and [historical Violentmonkey implementation notes](docs/VIOLENTMONKEY.md). The release builds the agent-local knowledge package from the eleven independently authored [default skills](packages/resources/skills/) and generated tool schemas. Existing Resource archives remain available for operator recovery during compatibility rollout. Historical raw captures and original third-party skill texts are not redistributed.

## Candidate installation
The verified offline candidate includes **one Firefox XPI** (`dist/perch-mcp-firefox.xpi`) and a matching Cloudflare Worker ZIP. See the [first-run guide](docs/v0.3/XPI-FIRST-RUN.md) for Developer Edition installation, activation, private diagnostics and a disposable-generator test. Disable the old userscript first; never run both writers simultaneously. Existing paired gateway credentials cannot be silently inherited or bootstrap-reused; coordinate an isolated compatible test deployment or an explicit recovery/migration. No automated production deployment was performed.

## Scope
No native AI Helper inference or session automation, PCMS account orchestration, platform bug-report submission, or OpenCode runtime dependency. External agents run in their own clients. The v0.3 development contract supersedes historical full Helper parity. The local agent knowledge package includes all eleven original skills.

## Build and verification

```sh
npm ci
npm run typecheck
npm test
npm run build
```

**Current build artifacts:** `dist/perch-mcp-firefox.xpi`, matching `dist/perch-mcp-cloudflare.zip`, `dist/RELEASE.json` and SHA-256 sums; `dist/perch-mcp.user.js`/`.txt` remain temporary legacy compatibility artifacts. The XPI is an offline-tested owner candidate, not a claim of successful production integration. Current native source, preview, Save/lifecycle and media availability is explicit; unverified external effects fail closed. The operator can always close the manager and continue ordinary Perchance editing.

Generated tool reference: [human-readable contracts](docs/GENERATED_TOOL_REFERENCE.md) and [machine schemas](docs/TOOL_SCHEMAS.json). Runtime records: [gateway](docs/GATEWAY_IMPLEMENTATION.md), [browser](docs/BROWSER_IMPLEMENTATION.md), [execution](docs/EXECUTION_IMPLEMENTATION.md), [Resources](docs/RESOURCE_IMPLEMENTATION.md), [manager](docs/MANAGER_IMPLEMENTATION.md), [parity](docs/PARITY_IMPLEMENTATION.md).
