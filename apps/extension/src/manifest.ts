/**
 * EX1 packaging authority only. This manifest deliberately does not activate
 * the legacy controller; EX2–EX5 must qualify runtime, storage and capture.
 */
export const FIREFOX_EXTENSION_ID = "perch-mcp@neb963.local" as const;
export const EX1_STATUS = "INACTIVE_EX1_PACKAGING_ONLY" as const;

export function createFirefoxManifest(version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new Error("Firefox extension requires a numeric package version.");
  return {
    manifest_version: 2,
    name: "Perch MCP — inactive EX1 verification shell",
    version,
    description: "Offline packaging verification only. No MCP or browser capture is active.",
    homepage_url: "https://github.com/Neb963/perch-mcp-userscript",
    browser_specific_settings: {
      gecko: { id: FIREFOX_EXTENSION_ID, strict_min_version: "153.0" },
    },
    permissions: ["storage", "tabs", "<all_urls>"],
    background: { scripts: ["background.js"], persistent: false },
    browser_action: { default_title: "Perch MCP — EX1 inactive" },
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
    content_security_policy: "script-src 'self'; object-src 'none';",
  } as const;
}
