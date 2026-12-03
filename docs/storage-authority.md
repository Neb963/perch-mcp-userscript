# Firefox compatibility and control storage

| Record | Current callers and authority |
| --- | --- |
| Installation identity and activation record | Firefox Setup and background activation own writes. The isolated editor can read the installation identity needed to bind. Activation invalidates the previous storage generation. |
| Pairing and approved pairing | Background Gateway commands initialize, pair, recover and disconnect using the existing installation-global record. The isolated editor supplies its expected pairing generation and receives nonsecret status and bounded action results. The background keeps both credentials private. Firefox Setup independently approves the exact Gateway pairing. |
| Suggested Gateway and preserved transport failures | The background Gateway client maintains the suggested origin and redacted transport history under their existing installation-global keys. The editor uses typed settings and diagnostics calls. |
| Last connected Workspace and approved fetch hosts | The editor uses a reconnect hint and the operator's explicit host settings. Both remain installation-global. The hint supplies no lease authority and the host list supplies no Connector permission. |
| Operator Stop marker | The editor manager uses the dedicated background Stop command for the exact Workspace and approved pairing. The manager receives a boolean. The background keeps both marker namespaces out of generic reads, writes, deletes and enumeration. Legacy markers inform the corresponding Workspace until an explicit Connect clears Stop. |
| Transition receipts | The editor manager requests bounded listing, retention and retirement through the background transition command. The background validates the Workspace, action and original receipt identifier and keeps the physical keys out of generic storage. Conflicting or malformed original records remain preserved. |
| Backup signing | The isolated editor requests an exact-Binding archive signature or verification. The background uses the original stable Epoch-1 signing record and can create a missing key with atomic insert. Generic reads, writes, deletes and listing are denied. |
| Lifecycle Holds, artifacts and manager drafts | The compatibility mapper binds recognized active aliases to the verified storage scope. Lifecycle Holds retain their stable Binding identity across Epoch changes. Retained older aliases stay outside generic editor access. |
| Retired operation journals and historical evidence | Exact original-Operation proof and owner recovery are separate access paths. Historic records retain their keys and bytes. |

Each strict Binding mutation checks the physical accounting stamp inside its transaction. The stamp also identifies each page of a partial rebuild. An older extension writer replaces the installation usage row without that stamp. The next scoped mutation aborts before staging data. A subsequent storage call clears the derived counters and rebuilds them from existing entries in bounded transactions.

Accounting version 2 reserves capacity for a full operation receipt plus late evidence before execution. An unresolved terminal receipt keeps its late-evidence reserve after completion. The version upgrade recalculates reservations from retained entries and preserves their bytes and keys.

Each active Binding reserves its Workspace Stop entry under the approved pairing. The background atomically sets an absent entry to `false` before returning storage authority. Stop changes the reserved value to `true` using the same key and fewer bytes. Reconnecting respects a recorded `true` value. An explicit Connect clears the prior Stop before requesting a fresh Binding reservation.

Upgrade the Gateway before activating the XPI that keeps pairing credentials in the background. The XPI checks `xpiBackgroundGatewayVersion: 1` on the public `/live` response before sending Gateway credentials. A Gateway without this capability returns an incompatible readiness state. The earlier XPI can continue using its existing origin until the matching XPI is activated. Keep the same installation, pairing and storage namespaces through the upgrade.
