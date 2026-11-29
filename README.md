# Perch MCP

Perch MCP connects external MCP clients to explicitly assigned Perchance editor Workspaces through a Firefox extension and Cloudflare gateway. The current product contract is one installable Firefox XPI, one Worker package and one agent knowledge package with exactly 19 development tools.

**Status:** consolidation in progress on the active draft PR. A specification describes required behavior, not proof of offline or live acceptance. Do not install or deploy an unqualified candidate against a live installation.

- [Product specification](SPEC.md) — behavior, authorization, effects, recovery and acceptance.
- [Operator guide](docs/OPERATOR.md) — setup, recovery and acceptance.
- [Current work](todo.md) — checkpoint, verification evidence and remaining tasks.
- [CI and development](ci-guidelines.md) — exact-head checks and safety boundary.
- [Engineering instructions](AGENTS.md).

## Development

Use Node.js 22 and the locked dependencies:

```sh
npm ci --no-fund
npm run check
```

Use synthetic fixtures only. Operator approval is required for live Firefox/Perchance or ChatGPT account acceptance, real generator mutations, migration activation, merge and deployment. Preserve existing credentials, gateway identities and recovery evidence.
