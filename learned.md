# Implementation lessons

- Keep [SPEC.md](SPEC.md) clause headers (`[Unit, Browser]`, etc.) in exact parity with the atomic bullet tiers under each clause so `scripts/audit-conformance.mjs` never sees unreviewed clause/tier gaps.
- Compare authenticated SDK tool descriptors against the reviewed wire fixture; preserve the homogeneous singleton POST array on `fetch_url`.
- Gateway `/api/v1/tab/poll` paces empty polls by default (`waitMs` 5000ms); Miniflare controller harness tests should pass `waitMs: 0` cleanly in test fetch wrappers rather than altering production poll behavior.
- In `node:test`, nested `await t.test(...)` emits individual `test` events recorded by `scripts/test-evidence.mjs` alongside top-level wrappers, enabling 1:1 case selectors without duplicating heavy Miniflare/workerd environments.
- Check artifact allowlists explicitly against all packaged skill slugs (for instance `skills/secret-plugin/SKILL.md`), rejecting unallowlisted secrets/keys rather than naive substring checks.
