/** Safety boundary for owner-controlled single-XPI cutover.
 * A fresh XPI can never silently supersede an active legacy lease just
 * because the Binding revision advanced, and legacy clients cannot
 * preempt an active XPI through the original compatibility path.
 */
export type BrowserWriterKind = "firefox-xpi"|"legacy";
export function writerKind(value:unknown):BrowserWriterKind {
  if(value===undefined)return "legacy";
  if(value==="firefox-xpi")return "firefox-xpi";
  throw new Error("INVALID_CLIENT_KIND");
}
export function canSupersedeLiveBrowserLease(
  incoming:BrowserWriterKind,
  existing:BrowserWriterKind,
  nextIsV2:boolean,
  currentBindingRevision:number,
  nextBindingRevision:number,
):boolean {
  if(incoming==="firefox-xpi"||existing==="firefox-xpi")return false;
  return nextIsV2 && Number.isSafeInteger(currentBindingRevision) &&
    Number.isSafeInteger(nextBindingRevision) &&
    nextBindingRevision>currentBindingRevision;
}
