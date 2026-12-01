/** Retained permission vocabulary for historical Grant/approval decoding. Never use for MCP discovery or v2 Target authorization. */

export const permissions = [
  'READ_SOURCE', 'WRITE_SOURCE', 'PREVIEW_CONTROL', 'PREVIEW_EXECUTE',
  'COMPUTE', 'FETCH_PUBLIC', 'FETCH_POST', 'SAVE', 'CREATE', 'RENAME',
  'DUPLICATE', 'LISTING', 'DELETE', 'MEDIA', 'UPLOAD_PUBLIC',
  'PRODUCTION_READ', 'PRODUCTION_RESTORE', 'EXPORT_ARTIFACT', 'READ_RESOURCES',
] as const;

export const PERMISSIONS = permissions;
export type Permission = typeof permissions[number];
