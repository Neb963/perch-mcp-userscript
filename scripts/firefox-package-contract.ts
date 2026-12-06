import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';

const csp = new Map([
  ['script-src', ["'self'", "'wasm-unsafe-eval'"]],
  ['worker-src', ["'self'"]],
  ['object-src', ["'none'"]],
]);

function verifyCsp(policy: unknown): void {
  assert.equal(typeof policy, 'string', 'Missing Firefox content security policy');
  const directives = new Map<string, string[]>();
  for (const value of (policy as string).trim().replace(/;$/, '').split(';')) {
    const [name, ...tokens] = value.trim().split(/[\t\n\f\r ]+/);
    assert.ok(name && csp.has(name) && !directives.has(name), 'Unexpected or duplicate Firefox CSP directive');
    assert.equal(new Set(tokens).size, tokens.length, 'Duplicate Firefox CSP token');
    directives.set(name, tokens.sort());
  }
  assert.equal(directives.size, csp.size, 'Firefox CSP is incomplete');
  for (const [name, tokens] of csp)
    assert.deepEqual(directives.get(name), tokens, 'Unapproved token in Firefox ' + name);
}

export function verifyArchivePaths(files: Record<string, Uint8Array>, required: string[], licenses = false): void {
  for (const name of Object.keys(files)) {
    assert.ok(!name.startsWith('/') && !name.split('/').includes('..') && !name.includes('\\'));
    assert.ok(required.includes(name) ||
      (licenses && /^licenses\/[A-Za-z0-9_.-]+\/(?:licen[cs]e|copying|notice)(?:\.[^/]+)?$/i.test(name)),
    'Unexpected archive entry: ' + name);
  }
  for (const name of required) assert.ok(Object.hasOwn(files, name), 'Missing archive entry: ' + name);
}

/** Keep the approved verification contract independent of the manifest generator. */
export function verifyFirefoxPackage(bytes: Uint8Array, version: string): Record<string, Uint8Array> {
  const files = unzipSync(bytes);
  verifyArchivePaths(files, [
    'background.js', 'compute-worker.js', 'content.js', 'manager.html', 'manager.js', 'manifest.json',
    'THIRD_PARTY_NOTICES.md',
  ], true);
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(files['manifest.json']!));
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'Invalid Firefox manifest');
  const {content_security_policy, ...manifest} = parsed as Record<string, unknown>;
  verifyCsp(content_security_policy);
  assert.deepEqual(manifest, {
    manifest_version: 2,
    name: 'Perch MCP — owner-gated verification candidate',
    version,
    description: 'Firefox integration candidate. Off by default; requires operator cutover and real-browser acceptance.',
    homepage_url: 'https://github.com/Neb963/perch-mcp-userscript',
    browser_specific_settings: {gecko: {id: 'perch-mcp@neb963.local', strict_min_version: '153.0'}},
    permissions: ['storage', 'tabs', 'alarms', '<all_urls>'],
    web_accessible_resources: ['compute-worker.js'],
    background: {scripts: ['background.js'], persistent: false},
    browser_action: {default_title: 'Perch MCP — manager'},
    options_ui: {page: 'manager.html', open_in_tab: true},
    content_scripts: [{
      matches: ['https://perchance.org/*'],
      exclude_matches: [
        'https://perchance.org/ai-agent*', 'https://perchance.org/upload*',
        'https://perchance.org/login*', 'https://perchance.org/signup*',
      ],
      js: ['content.js'], run_at: 'document_start', all_frames: false,
    }],
  }, 'Firefox manifest differs from the approved package contract');
  return files;
}
