# Implementation memory

- Preserve deployed identities, storage keys, OAuth audience/issuer and Grant/Hold semantics. See SPEC.md and todo.md.
- Use actual branch SHA/tree and offline PR CI, not synthetic merge SHA or historical reports. A green transition suite is not conformance qualification.
- Connector-only editing: local checkout unavailable (GitHub DNS); use atomic Git tree/commit and non-force ref updates. Read current remote state before writes.
