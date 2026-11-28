# Perch MCP v0.3 remediation requirement traceability

[New single-XPI owner amendment (2026-11-28)](../../v0.3/FIREFOX-EXTENSION-AUTHORITY.md) overrides contradictory userscript/no-extension/capture-blocked guidance while [revision-3 amendments](../../v0.3/REMEDIATION-AUTHORITY.md) continue to govern unaffected requirements. The 20 new `EXT-001..020` requirements are appended to the **existing** `SPEC-06-13.md` matrix, not a separate requirements database. Standalone Firefox capture proved feasibility only; Perch MCP integrated capture, migration and release remain unqualified. The matrices below form one requirement register. Each row carries its authority, owner phase, implementation location, exact verification, acceptance criterion, observation, evidence, status and commit. A planned test remains pending until its result is observed. Historical CI and audit results describe the baseline tree.

| Matrix | Scope |
| --- | --- |
| [Specification §§0–5](SPEC-00-05.md) | Authority, architecture, authorization, catalog, operation lifecycle and filesystem |
| [Specification §§6–11, 13 + EXT-001..020](SPEC-06-13.md) | Compute, retrieval, preview, retained v0.2 invariants, economics, manager, release and Firefox XPI owner requirements |
| [Acceptance A01–A34](ACCEPTANCE-TRACEABILITY.md) | Original acceptance scenarios and independently testable branches |
| [Findings and amendments](AUDIT-TRACEABILITY.md) | F01–F27, OAuth, clean installation, local manager, approved redesign and OWNER-01–04 |

[Baseline and replay instructions](BASELINE.md)

The release gate requires direct evidence for each offline PASS at its recorded commit. Remaining failures and incomplete evidence block offline qualification. OWNER rows apply only to acceptance requiring explicitly owner-controlled infrastructure or external clients.
