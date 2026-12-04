/**
 * Operator-initiated, offline, allowlisted options-page diagnostics.
 *
 * This intentionally CANNOT read IndexedDB, OAuth tokens, raw errors,
 * page/preview data, gateway URLs or Workspace/Connector identities.
 * The existing in-editor diagnostic export handles MCP/network detail.
 */
import {redactOperationTrace} from '../../../packages/contracts/src/operation-diagnostics.js';

type RecordLike = Record<string, unknown>;
const record = (value: unknown): RecordLike =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as RecordLike : {};
const safeCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) &&
    value >= 0 && value <= 1_000_000 ? value : null;
/** Fixed diagnostic vocabulary prevents an attacker-controlled all-caps value
 * from being mistaken for a harmless error code and exported as a secret.
 */
const knownCodes = new Set([
  "ACTIVATION_DENIED","ACTIVATION_UNAVAILABLE","ACTIVATION_EFFECT_UNKNOWN",
  "ACTIVATION_IDENTITY_MISMATCH","STORAGE_CORRUPT","STORAGE_UNAVAILABLE",
  "STORAGE_UNSUPPORTED","STORAGE_EFFECT_UNKNOWN","QUOTA_EXCEEDED",
  "NATIVE_CONFLICT","INVALID_INPUT","INVALID_RESPONSE","SCOPE_DENIED",
  "SCOPE_UNAVAILABLE","SCOPE_UNBOUND","REVOKED","STALE_EPOCH",
  "PAIRING_DENIED","PAIRING_UNAVAILABLE","PAIRING_APPROVAL_REQUIRED",
  "AUTH_REQUIRED","CLIPBOARD_UNAVAILABLE",
]);
const safeCode = (value: unknown): string =>
  typeof value === "string" && knownCodes.has(value) ? value : "UNKNOWN";
const stageNames = new Set(["activation", "pairing", "recovery", "clipboard"]);
const modeNames = new Set(["UNINITIALIZED", "INACTIVE", "ACTIVE", "MIGRATION_REQUIRED"]);
const safeVersion = (value: unknown): string =>
  typeof value === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:\.\d{1,5})?$/.test(value)
    ? value : "unknown";

export interface ExtensionDebugInput {
  generatedAt?: unknown;
  version?: unknown;
  firefoxMajor?: unknown;
  activation?: unknown;
  requestPending?: unknown;
  pairingInspected?: unknown;
  pairingApproved?: unknown;
  recovery?: unknown;
  lastFailure?: unknown;
  completionTrace?: unknown;
}

/** Exact output schema. Never spread caller-provided objects or raw error messages. */
export function buildExtensionDebugReport(input: ExtensionDebugInput): Record<string, unknown> {
  const activation = record(input.activation);
  const recovery = record(input.recovery);
  const failure = record(input.lastFailure);
  const rawStage = failure.stage;
  const stage = typeof rawStage === "string" && stageNames.has(rawStage)
    ? rawStage : null;
  const mode = typeof activation.mode === "string" && modeNames.has(activation.mode)
    ? activation.mode : "UNKNOWN";
  const when = input.generatedAt;
  return {
    schemaVersion: 1,
    kind: "perch-mcp-firefox-options",
    generatedAt: typeof when === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(when)
      ? when : null,
    extension: {
      version: safeVersion(input.version),
      firefoxMajor: safeCount(input.firefoxMajor),
    },
    runtime: {
      requestPending: input.requestPending === true,
      activationMode: mode,
      activationRevision: safeCount(activation.revision),
      enabled: activation.enabled === true,
      installationIdentityPresent: activation.hasInstallationId === true,
    },
    pairing: {
      inspected: input.pairingInspected === true,
      approved: input.pairingInspected === true && input.pairingApproved === true,
    },
    recovery: {
      inspected: recovery.inspected === true,
      scopes: safeCount(recovery.scopes),
      holds: safeCount(recovery.holds),
      stagedWrites: safeCount(recovery.stagedWrites),
      checkpoints: safeCount(recovery.checkpoints),
    },
    lastFailure: stage ? {stage, code: safeCode(failure.code)} : null,
    completionTrace: redactOperationTrace(input.completionTrace),
    evidenceScope: "Extension options state and the last background completion trace observed by Setup. For OAuth, gateway, MCP and preview details, use the in-editor Copy diagnostics action.",
    redaction: "No tokens, passwords, generator source, raw messages, URLs, Workspace IDs, installation IDs or screenshot pixels.",
  };
}
export function serializeExtensionDebugReport(input: ExtensionDebugInput): string {
  return JSON.stringify(buildExtensionDebugReport(input), null, 2) + "\n";
}
