/** Single internal protocol vocabulary. No page-to-extension externally_connectable API. */
export const DOCUMENT_PING_MESSAGE="PERCH_EXTENSION_DOCUMENT_PING_V1" as const;
export const PAUSE_MESSAGE="PERCH_EXTENSION_PAUSE_V1" as const;
/** Fixed privileged storage-lease and operator pairing channels. */
export const SCOPE_CHANNEL="PERCH_EXTENSION_SCOPE_V1" as const;
export const PAIRING_APPROVAL_CHANNEL="PERCH_EXTENSION_PAIRING_APPROVAL_V1" as const;

/** Fixed toolbar-to-operator-console UI request; grants no storage or native privilege. */
export const OPEN_MANAGER_MESSAGE="PERCH_EXTENSION_OPEN_OPERATOR_V1" as const;
