# Implementation memory

- Preserve deployed identities, storage keys, OAuth audience/issuer and Grant/Hold semantics. See [SPEC.md](SPEC.md) and [todo.md](todo.md).
- Keep [tests/conformance-cases.json](tests/conformance-cases.json) mapped 1:1 with all case IDs in [SPEC.md](SPEC.md) across `Unit`, `Integration`, `Browser`, and `Owner` tiers, using unique leaf selectors on executable tiers.
- Run `scripts/test-evidence.mjs`, `scripts/audit-conformance.mjs`, and [conformance.test.ts](tests/unit/conformance.test.ts) on a clean git tree against exact branch SHA/tree; `npm run check` alone does not run packaged Firefox browser tests or live owner checks.
