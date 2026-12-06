/**
 * Firefox owner-gated XPI integration candidate. No automatic activation.
 * Privileged screenshot and storage services require explicit operator gate;
 * offline typecheck and fixtures do not qualify a real-browser release.
 */
export const FIREFOX_EXTENSION_ID = "perch-mcp@neb963.local" as const;
export const EXTENSION_CANDIDATE_STATUS = "XPI_OWNER_GATED_OFFLINE_CANDIDATE" as const;

export function createFirefoxManifest(version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new Error("Firefox extension requires a numeric package version.");
  return {
    manifest_version: 2,
    name: "Perch MCP — owner-gated verification candidate",
    version,
    description: "Firefox integration candidate. Off by default; requires operator cutover and real-browser acceptance.",
    homepage_url: "https://github.com/Neb963/perch-mcp-userscript",
    browser_specific_settings: {
      gecko: { id: FIREFOX_EXTENSION_ID, strict_min_version: "153.0" },
    },
    permissions: ["storage", "tabs", "alarms", "<all_urls>"],
    web_accessible_resources: ["compute-worker.js"],
    background: { scripts: ["background.js"], persistent: false },
    browser_action: { default_title: "Perch MCP — manager" },
    options_ui: { page: "manager.html", open_in_tab: true },
    content_scripts: [{
      matches: ["https://perchance.org/*"],
      exclude_matches: [
        "https://perchance.org/ai-agent*",
        "https://perchance.org/upload*",
        "https://perchance.org/login*",
        "https://perchance.org/signup*",
      ],
      js: ["content.js"],
      run_at: "document_start",
      all_frames: false,
    }],
    content_security_policy: "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'none';",
  } as const;
}
