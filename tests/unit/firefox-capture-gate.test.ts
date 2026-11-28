import { test } from "node:test";
import assert from "node:assert/strict";
import { requireExactPreviewForCapture } from "../../apps/userscript/src/development-preview.js";

const good={
  sourceRevision:"source-hash",previewRevision:"source-hash",
  pendingSrcChanges:false,pageFreshnessUnknown:false,
};
test("capture requires exact current PreviewRevision, never merely old frame content",()=>{
  assert.equal(requireExactPreviewForCapture(good),"source-hash");
  assert.equal(requireExactPreviewForCapture(good,"source-hash"),"source-hash");
  for(const failed of [
    {...good,pageFreshnessUnknown:true},{...good,pendingSrcChanges:true},
    {...good,previewRevision:"older"},{...good,previewRevision:undefined},
  ])assert.throws(()=>requireExactPreviewForCapture(failed),/PreviewRevision/);
  assert.throws(()=>requireExactPreviewForCapture(good,"another"),/Requested PreviewRevision/);
});
