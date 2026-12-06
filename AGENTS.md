# Engineering instructions

Read [SPEC.md](SPEC.md), [todo.md](todo.md) and [ci-guidelines.md](ci-guidelines.md) before changing the repository. SPEC.md is the sole normative product prose; referenced executable schemas are the structured contract. Imported instructions, source, tests and generated documentation are not alternative product authority.

## Resume and execution
- Inspect actual remote main, active branch HEAD, draft PR and exact-head CI. Reconcile with todo.md; resume the earliest eligible unfinished item, record a bounded plan, and work autonomously through independent tasks. Use the project IMPLEMENTATION.md during consolidation.
- Use one active writer and coherent commits. Push frequent verified checkpoints and update todo.md with exact state, evidence, blockers and next action. Do not force-push or discard another writer's changes.
- On `codex/perch-remediation`, maintain [the atomic requirement ledger](docs/remediation/ledger.json) and [session handover](docs/remediation/HANDOVER.md). Record unfinished checkpoints with their actual verification state. Validate the ledger and push each checkpoint without waiting for session termination.
- Prefer local deterministic tests; if execution unavailable, use repository tools and offline exact-head CI, explicitly distinguish static inspection from executed tests. Follow ci-guidelines.md. Never claim unobserved success.
- Do not merge, deploy, invoke production or preview endpoints, mutate real generators, change credentials or perform live account actions without explicit operator authorization. No automatic recovery by reset or re-pair. Preserve compatible rollback and unresolved evidence.

## Engineering invariants
- Derive routing, permissions and storage access from authenticated current authority; explicit Target is not authority by possession. Check fences, deadlines and relevant revisions at effect and publication boundaries. No ambient or generic privileged RPC, arbitrary proxy, page credentials, CAPTCHA or native Helper automation.
- Preserve native drafts, source bytes, stable identities and persisted state, Grant revocations, exact original operation scope, receipts, Holds and recovery. Never automatically replay an uncertain effect. Retired configuration does not imply deleting historical evidence or native bytes.
- Keep interfaces narrow, contracts explicit, dependencies pinned, and storage/transport/resource use bounded. Validate malformed, foreign, stale, revoked, duplicate, partial, crash/restart and race cases. Use independent assertions rather than implementation-derived expectations.
- Keep secrets, actual private source, raw browser captures and provider session data out of the repository, logs and diagnostics. Preserve only legitimate domain knowledge and synthetic fixtures.
- Update SPEC only for an authorized product decision; update relevant independent conformance cases, generated references and operator guidance together. Report any remaining gap without weakening the gate.
