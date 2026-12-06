const utf8 = new TextEncoder();

export function serializedBytes(json: string | undefined): number {
  return json === undefined ? 0 : utf8.encode(json).byteLength;
}

export const ACTIVE_ARGUMENT_BYTES = 2 * 1024 * 1024;
export const RETAINED_RESULT_BYTES = 8 * 1024 * 1024;
