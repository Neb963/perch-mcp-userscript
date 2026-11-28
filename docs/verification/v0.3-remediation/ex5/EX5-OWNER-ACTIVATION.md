# EX5 — extension owner activation and fresh identity gate (staged)

Source branch `feat/v03-xpi-owner-activation`; not yet connected to the
EX1 inactive XPI. No existing userscript or Cloudflare runtime modified.

`ExtensionActivation` persists an operator-controlled activation record
and exact `perch:installation-id` in the **extension-owned background**
`KeyValueStore`. There is no access to legacy GM values. Activation is
explicit opt-in to a **fresh installation identity**, never an implied GM
migration. Before activating, the user must affirm that Violentmonkey is
disabled, old unknown effects settled/held, and fresh pairing is accepted.

The record is **inactive by default**. Activation/deactivation use a
monotonic revision, idempotency intent ID, serialized background transitions
and exact readback. An ambiguous storage acknowledgement is reconciled
before success; unreconciled effects, corruption, ID loss, or revision
conflict fail closed without regenerating identity. Deactivation never
deletes credentials, Holds, journals, or generator source. Real runtime
suspension tests and owner storage cutover remain unqualified.

**Still missing:** audited manager activation UI and strict browser-sender
handler, content bootstrap and stop controls, dual-writer lease validation,
privileged browser storage broker bound to current Connector/Workspace/Epoch,
background screenshot authorization and integrated XPI qualification.
Do not promote EXT rows, S07-023 or OWNER-01..04.

## Browser-sender boundary

`activation-handler.ts` enforces exact privileged `manager.html` URL,
own extension ID and top frame on every transition. A Perchance content
script can retrieve **only** activation status, never stored installation ID.
The handler is deliberately uninstalled in the current XPI and no operator
activation has been performed.

## Minimal operator UI (staged)

`apps/extension/manager.html` and bundled `manager.js` show activation
state and require three explicit acknowledgements. All requests include a
unique idempotency key and exact current revision; an unknown response is
rendered as `ACTIVATION_UNAVAILABLE`, never success. The controls have no
runtime effect until the privileged background handler is installed and
verified. No automatic tab reload or unsaved-source mutation is performed.

## Privileged XPI integration checkpoint (offline, not owner-accepted)

- Background event page installs fixed owner activation, namespace-scoped
  storage RPC, document-bound preview service and exact-rectangle capture.
- Only explicit opt-in exposes the shared controller. The operator page
  carries the three required acknowledgements; no GM data is imported.
- Every screenshot request is correlated to a live top-level browser document
  and the active preview/source scope before and after Firefox capture. The
  content side revalidates native revision, iframe, generator and draft.
- Private compute uses a **packaged static QuickJS Worker** instead of a Blob
  Worker; extension manifest pins Firefox >=153 and declares only the
  dedicated worker file as web-accessible. No unsafe-eval is enabled.
- Original userscript and Worker remain operational; installer defaults
  inactive. Browser privacy proof, cross-Connector key-authorization hardening,
  exact IDB crash/restart/physical quota and actual MCP-image OAuth integration
  are still missing and **must not be marked PASS**.
- Background pause acknowledgment is reported separately from durable
  deactivation. An unanswered tab never silently counts as paused.

**Release status: not eligible** until the operator completes all EX5–EX7
offline and OWNER-01..04 live acceptance. GitHub offline CI alone cannot
qualify screenshot pixel privacy, multi-writer cutover or physical storage.
