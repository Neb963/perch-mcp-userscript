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
