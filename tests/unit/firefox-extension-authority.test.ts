import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * T0 owner-amendment consistency checks only.
 * These do NOT qualify Firefox capture, storage, runtime or MCP integration.
 */
const doc = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const spec = 'docs/verification/v0.3-remediation/SPEC-00-05.md';
const preview = 'docs/verification/v0.3-remediation/SPEC-06-13.md';
const audit = 'docs/verification/v0.3-remediation/AUDIT-TRACEABILITY.md';
const row = (path: string, id: string) => {
  const selected = doc(path).split(/\r?\n/).find(line => line.startsWith('| ' + id + ' |'));
  assert.ok(selected, 'Missing atomic requirement ' + id + ' in ' + path);
  return selected;
};

test('EXT authority supersedes old Firefox/userscript release platform', () => {
  const authority = doc('docs/v0.3/FIREFOX-EXTENSION-AUTHORITY.md');
  assert.match(authority, /one self-contained Firefox WebExtension/i);
  assert.match(authority, /browser\.tabs\.captureTab/);
  assert.match(authority, /#outputIframeEl/);
  assert.match(authority, /<all_urls>/);
  assert.match(authority, /not yet exist|NOT complete/i);
  assert.match(authority, /FIREFOX-EXTENSION-VERIFICATION\.md/);
  const readme = doc('README.md');
  assert.match(readme, /one self-contained Firefox WebExtension XPI/i);
  assert.match(readme, /implemented and offline CI-tested/);
  assert.match(readme, /XPI-FIRST-RUN\.md/);
  assert.doesNotMatch(readme, /One Firefox userscript, one Cloudflare Worker/);
  assert.match(doc('AGENTS.md'), /FIREFOX-EXTENSION-AUTHORITY\.md/);
  assert.match(doc('CLIENT_SPEC.md'), /one Firefox WebExtension XPI/);
  assert.match(doc('docs/v0.3/REMEDIATION-AUTHORITY.md'), /EXT-2026-11-28/);
  assert.match(doc('docs/VIOLENTMONKEY.md'), /SUPERSEDED FOR NEW RELEASES/);
  assert.match(doc('docs/v0.3/PERCH-MCP-V0.3-CODING-AGENT-PROMPT.md'), /SUPERSEDED HISTORICAL CODING PROMPT/);
});

test('single atomic requirement register contains exactly 20 unqualified EXT clauses', () => {
  const body = doc(preview);
  for (let i = 1; i <= 20; i++) {
    const id = 'EXT-' + String(i).padStart(3, '0');
    assert.match(row(preview, id), /\| NOT_STARTED \|/);
  }
  assert.equal((body.match(/^\| EXT-\d{3} \|/gm) ?? []).length, 20);
  assert.match(row(spec, 'S00-026'), /\| SUPERSEDED_BY_OWNER_AMENDMENT \|/);
  assert.match(row(audit, 'F11.07'), /\| NOT_STARTED \|/);
  assert.match(row(preview, 'S07-023'), /\| FAIL \|/);
  assert.match(row(preview, 'S08-058'), /180 SQL rows read \/ 44 written/);
  assert.match(row(audit, 'F13.01'), /180 SQL rows read/);
});

test('probe is explicitly feasibility evidence, never product acceptance', () => {
  const capture = doc('docs/v0.3/CAPTURE.md');
  const acceptance = doc('OPERATOR-ACCEPTANCE.md');
  const plan = doc('docs/v0.3/FIREFOX-EXTENSION-VERIFICATION.md');
  assert.match(capture, /917×529/);
  assert.match(capture, /f0e3d00337eb65b314f7086128f873bea4c5765683acd5d88037da61ffff62e8/);
  assert.match(capture, /Not yet proven/);
  assert.match(acceptance, /OWNER-03/);
  assert.match(plan, /The one-file Firefox XPI exists/);
  assert.match(plan, /real MCP image rendering and capture privacy are still unverified/);
  assert.match(plan, /No new MCP tools are introduced|all 19 tools/);
  assert.match(doc('docs/v0.3/PERCH-MCP-V0.3-AUTONOMOUS-COMPLETION-PROMPT.md'), /Do not redo the screenshot platform feasibility investigation/);
});

test('core original v0.3 specification remains pinned as historical baseline', () => {
  const original = doc('docs/v0.3/PERCH-MCP-V0.3-IMPLEMENTATION-SPEC.md');
  assert.match(original, /Revision:\*\* 1\.0/);
  assert.match(doc('docs/verification/v0.3-remediation/SPEC-00-05.md'), /7b28c0da2b9285fe3ece4e1687d2a47f012a9b639782d6ccbdb03babe87ae66f/);
});
