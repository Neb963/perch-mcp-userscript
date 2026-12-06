const canonicalUuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-([1-8])[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Use lower-case RFC 9562 UUIDs with the standard variant for protocol
 * identities. Local browser requests, installations and staging IDs use v4. */
export function isCanonicalUuid(value:unknown,version?:4):value is string{
  if(typeof value!=='string'||value.length!==36)return false;
  const parsed=canonicalUuidPattern.exec(value);
  return parsed!==null&&(version===undefined||parsed[1]===String(version));
}

/** Compatibility shape for identifying retained records that require repair.
 * This shape grants no execution or allocation authority. */
export function isRetainedUuidText(value:unknown):value is string{
  return typeof value==='string'&&value.length===36&&/^[0-9a-f-]{36}$/i.test(value);
}
