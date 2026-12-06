import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { createFirefoxManifest } from '../../apps/extension/src/manifest.js';
import { verifyFirefoxPackage } from '../../scripts/firefox-package-contract.js';

const version = '0.3.0';
const manifest = createFirefoxManifest(version);
const policy = manifest.content_security_policy;
function archive(value: unknown, additional: Record<string, Uint8Array> = {}): Uint8Array {
  return zipSync({
    'manifest.json': new TextEncoder().encode(JSON.stringify(value)),
    'background.js': new Uint8Array(), 'manager.html': new Uint8Array(), 'manager.js': new Uint8Array(),
    'compute-worker.js': new Uint8Array(), 'content.js': new Uint8Array(),
    'THIRD_PARTY_NOTICES.md': new Uint8Array(), ...additional,
  });
}

test('REM-R72 Firefox package verifier rejects unapproved CSP tokens, manifest permissions and archive members', () => {
  assert.doesNotThrow(() => verifyFirefoxPackage(archive(manifest), version));
  assert.doesNotThrow(() => verifyFirefoxPackage(archive({...manifest,
    content_security_policy: "object-src 'none'; script-src 'wasm-unsafe-eval' 'self'; worker-src 'self';",
  }), version));

  for (const token of ["'unsafe-eval'", "'unsafe-inline'", 'https://fixture.invalid', 'blob:', 'data:', '*']) {
    assert.throws(() => verifyFirefoxPackage(archive({...manifest,
      content_security_policy: policy.replace("'self' 'wasm-unsafe-eval'", "'self' 'wasm-unsafe-eval' " + token),
    }), version), /Unapproved token/);
  }
  for (const content_security_policy of [
    policy + " script-src 'none';", policy + " default-src 'self';", policy.replace("worker-src 'self'; ", ''),
    policy.replace("worker-src 'self'", "worker-src 'self' 'self'"),
  ]) assert.throws(() => verifyFirefoxPackage(archive({...manifest, content_security_policy}), version));

  for (const candidate of [
    {...manifest, permissions: [...manifest.permissions, 'cookies']},
    {...manifest, optional_permissions: ['cookies']},
    {...manifest, web_accessible_resources: [...manifest.web_accessible_resources, 'content.js']},
    {...manifest, background: {...manifest.background, persistent: true}},
    {...manifest, browser_specific_settings: {gecko: {...manifest.browser_specific_settings.gecko, strict_min_version: '152.0'}}},
    {...manifest, content_scripts: [{...manifest.content_scripts[0], all_frames: true}]},
    {...manifest, content_scripts: [{...manifest.content_scripts[0], exclude_matches: []}]},
  ]) assert.throws(() => verifyFirefoxPackage(archive(candidate), version), /approved package contract/);
  assert.throws(() => verifyFirefoxPackage(archive(manifest, {'unexpected.js':new Uint8Array()}), version), /Unexpected archive entry/);
});
