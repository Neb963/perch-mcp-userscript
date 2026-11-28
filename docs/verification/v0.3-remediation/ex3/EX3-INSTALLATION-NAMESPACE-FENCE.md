# EX3 — active extension installation namespace fence (bounded, offline)

**Branch:** `fix/v03-extension-installation-state-fence` from remediation PR #25 base `6a4ee68bd7c77940074bf082e4eeca786331e60b`. This is an **independent disjoint workstream** from capture return hardening in PR #34. Keep those PRs separate until reviewed and then reconcile the single FINISHING-STATE/todo index on the remediation branch.

## Falsifiable defect

The background fixed-method state broker checked sender tab/document and the owner's activation, but returned *all* non-private names in `list` and accepted read/set/delete for binding and backup-signing keys stamped with any historical extension installation identity. This allowed the currently active installation's trusted content controller to enumerate old binding keys and explicitly access foreign-installation values if they were ever restored into the same extension-origin IDB. It is not direct arbitrary page-to-background RPC, but is an unjustified cross-installation data boundary.

## Narrow correction

- Compare only `perch:binding-v2:<installationId>:` and exact `perch:backup-signing-key:<installationId>` against the **authoritative** `perch:installation-id` held in privileged storage, never a caller-supplied token.
- Exclude foreign binding and backup-signing names from `list`; return `SCOPE_DENIED` for foreign get/set/delete *before touching the target value*. Missing identity denies access to installation-stamped keys, corrupt identity raises `STORAGE_CORRUPT` without regenerating/erasing it. Old data are retained for explicit owner-controlled recovery.
- Avoid additional IDB reads on unrelated, unscoped local storage operations; only lists and installation-stamped operations consult installation identity.
- Direct synthetic broker regression: known current/foreign installation keys, key listing, data preservation on denied write/delete, identity missing and corrupt. No secret data logged or echoed.

## Limitations, authority, next test

This is a **necessary but insufficient** installation fence. It does NOT establish independent current Connector/Workspace/Target/Binding/Epoch authorization for other storage namespaces, nor does it prove any real Firefox state migration, true physical IDB quota, retention, browser crash atomicity or double-writer exclusion. Do not promote EXT-012/013/014/016/017. The existing content-side manager legitimately needs historical workspace recovery: a full policy must distinguish operator-authorized inspection from an active Connector's writable scope without breaking durable Holds. The next discriminating test should show that a forged request for another **same-installation** Connector/Workspace is denied by the privileged broker after live bound-scope verification, including list metadata and post-revocation cases. The code in this branch makes **no such claim**.

Only offline source/test verification is authorized. PR #25 stays draft, main unchanged, no owner extension install or Cloudflare/provider operation.
