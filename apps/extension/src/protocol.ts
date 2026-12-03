/** Single internal protocol vocabulary. No page-to-extension externally_connectable API. */
export const DOCUMENT_PING_MESSAGE="PERCH_EXTENSION_DOCUMENT_PING_V1" as const;
export const PAUSE_MESSAGE="PERCH_EXTENSION_PAUSE_V1" as const;
/** Fixed privileged storage-lease and operator pairing channels. */
export const SCOPE_CHANNEL="PERCH_EXTENSION_SCOPE_V1" as const;
export const PAIRING_APPROVAL_CHANNEL="PERCH_EXTENSION_PAIRING_APPROVAL_V1" as const;

/** Fixed toolbar-to-operator-console UI request; grants no storage or native privilege. */
export const OPEN_MANAGER_MESSAGE="PERCH_EXTENSION_OPEN_OPERATOR_V1" as const;

/** Read-only pairing readiness and fixed navigation to trusted extension Setup.
 * Does not accept an approval, credentials, a URL, or a Workspace scope.
 */
export const PAIRING_SETUP_CHANNEL="PERCH_EXTENSION_PAIRING_SETUP_V1" as const;

/** Fixed background-to-top-frame read-only proof for an exact historical native identity. */
export const NATIVE_RECOVERY_PROOF_MESSAGE="PERCH_EXTENSION_NATIVE_RECOVERY_PROOF_V1" as const;

/** Fixed extension-origin QuickJS Web Worker port; restricted to active top-frame editors. */
export const COMPUTE_WORKER_CHANNEL="PERCH_EXTENSION_COMPUTE_WORKER_V1" as const;

/** Fixed lease-lifecycle port; background disconnect releases an active lease on clean tab unload. */
export const LEASE_LIFECYCLE_CHANNEL="PERCH_EXTENSION_LEASE_LIFECYCLE_V1" as const;
/** Fixed receipt-only background messages. No source or receipt read operation. */
export const COMPLETION_CHANNEL='PERCH_EXTENSION_COMPLETION_V1' as const;
