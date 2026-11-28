# R16 — exact five-stage SQL profile and safe next experiment

**Authority and source:** remediation SHA `6a4ee68bd7c77940074bf082e4eeca786331e60b`; [CI 46171066681](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46171066681), artifact `perch-mcp-remediation-cost-evidence` (native/legacy JSON, SDK/Miniflare local telemetry) plus bounded SQL query-fingerprint logs of CI job 141059371550. No production Cloudflare metrics, provider operation or screenshot. Later capture security changes in isolated PR #34 did not change gateway SQL implementation; [CI 46175844280](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46175844280) passed both cost benchmark steps. Numeric target `≤120 reads / ≤40 writes` applies to an equivalent *ordinary* five-stage lifecycle, not all screenshot sub-segments.

| Stage | Native Registry read/write | Native Workspace read/write | Native combined | Legacy combined |
| --- | ---: | ---: | ---: | ---: |
| MCP admission | 18/0 | 26/10 | 44/10 | 56/14 |
| Browser poll/dispatch | 9/2 | 41/6 | 50/8 | 69/18 |
| RUNNING acknowledgment | 0/0 | 14/1 | 14/1 | 19/8 |
| Terminal/outbox | 31/16 | 25/9 | 56/25 | 84/34 |
| Scoped status | 11/0 | 5/0 | 16/0 | 16/0 |
| **Exact ordinary total** | **69/18** | **111/26** | **180/44** | **244/74** |

**Hard deficit:** native is **60 SQL rows read and four written over target**. Registry terminal (31/16), Workspace poll (41/6), and Workspace admission (26/10) dominate; targeting status alone cannot close the gap. Old R11 removed a duplicate Registry result read (7 rows) with original-Grant authorization preserved; old R13 attempted a pre-maintenance indexed predicate and *increased* reads by one (181/44). Request-local caches previously saved zero. Do not reattempt either without new falsifiable mechanism.

**Bounded fingerprint evidence:** SQL profiler (120 emitted samples) shows ordinary Registry authorize fetching `records/core`, `records/grant`, `records/agent`, `records/workspace`; Registry terminal additionally reads `registry_dirty_v1`, `canonical_activity_meta_v2` and writes activity/terminal/reservation state. Workspace poll/reply repeatedly access native operation rows and native statistics/maintenance data, plus lease. These are observed query categories, *not* evidence of a faulty SQL query plan or a proven removable authorization read. Background/alarm account-wide amplification and historical installations were not measured by this single local denominator.

**Smallest next discriminating experiment:** use `BENCHMARK_NATIVE=true BENCHMARK_SQL_PROFILE=true BENCHMARK_TRACE=true` with exact unchanged five-stage fixture, capture before/after per-route query fingerprints and EXPLAIN QUERY PLAN on candidate hot paths. Identify one redundant canonical read or index scan independently from a necessary fresh Grant/lease/status check; write a negative revocation/restart test *before* modifying it; benchmark both native and legacy, including post-terminal Holds and cleanup. Revert any experiment not saving meaningful rows without semantic regression. Do not treat fewer SQL statements alone as fewer billable rows. Until such measured change, `S08-058`, `F13.01`, `F13.02` remain FAIL; any later target change requires explicit owner decision.
