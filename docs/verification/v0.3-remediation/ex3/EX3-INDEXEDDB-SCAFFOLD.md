# EX3 — transactional extension-origin storage engine (offline scaffold)

Authority: `FIREFOX-EXTENSION-AUTHORITY.md` and EXT-012/013/014/016/020.
Branch: `feat/v03-firefox-extension-ex3`, based on EX2 pre-merge.

**Not activated.** The EX1 XPI background remains unchanged; no live
controller, migration, screenshot, provider effects or durable identity switch.
No EXT row may be promoted for a source-only storage primitive.

`FirefoxIndexedDbStore` uses the privileged background page's **extension
origin** IndexedDB, not the Perchance content realm or GM storage. A single
`readwrite` transaction atomically updates the value and its quota ledger;
concurrent extension tabs serialize through IndexedDB transactions. New
databases have one fixed schema with `entries` and `meta` stores.
An unknown preexisting schema, malformed quota ledger or inconsistent entry
is an error, **never** an automatic identity reset. No multi-key
`browser.storage.local.set` transaction is assumed.

Logical entry accounting caps count at 4,096 and JSON UTF-8 bytes at
48 MiB, leaving 16 MiB conservative headroom below the required 64 MiB
physical bound. This reserve **does not prove** physical disk usage:
Firefox quota/eviction, browser restart, real bytes-in-use and corruption
must be measured on the final integrated XPI (OWNER-01). A failed or lost
storage ACK must be reconciled by the higher-level journal before retry.

Tested offline: pure quota arithmetic, replacements, UTF-8 sizes, underflow,
invalid key/value, max keys and cap. **Still required:** actual IndexedDB
synthetic fixture covering transaction abort/crash/old schema and multi-tab,
background message broker with exact sender/frame and fixed operations,
extension identity/fresh-pairing, GM export/import provenance, holds and
known-unknown effects, and dual-writer cutover guard. Do not enable XPI
while these are incomplete.

Choice: a transactional extension origin replaces a fragile optimistic
`storage.local` multi-key ledger. This is reversible before cutover, and
does not alter the legacy userscript or Cloudflare records.

## Narrow background broker staged

`state-broker.ts` now defines a typed four-method local-state message
protocol, validates browser-provided extension/sender tab/frame/document
identity, rejects cross-origin and unexpected request fields, bounds
messages to 384 KiB and responses to 384 KiB, and never logs values.
The companion `BackgroundStateClient` is staged but **not used** in EX1.
No arbitrary JavaScript or browser method dispatch exists.

Firefox 153 introduced `runtime.MessageSender.documentId`; the XPI
minimum is now 153 to fail closed rather than silently omit document binding.
Source: https://blog.mozilla.org/addons/2026/07/23/firefox-153-webextensions-api-updates/

**Open security boundary:** production broker installation must supply a
**mandatory** fresh `StateAuthorization` predicate binding each operation/key
to the current Connector/Workspace/Binding/Epoch; absence cannot silently
permit reads or writes. It must also recheck the current sender document
before mutations. A valid extension
content-script sender alone is not sufficient for cross-Connector access.
Do not install the broker with a permissive global KeyValueStore policy.
