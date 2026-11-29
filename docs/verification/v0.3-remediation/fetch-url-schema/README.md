# fetch_url schema compatibility — offline forensic evidence

## Authority and baseline

Owner captured ChatGPT backend `apps_sdk_error/mcp_validation`, "Invalid MCP tool schema for tool 'fetch_url'". Minimal (1) succeeded; Full (19) and Without batch (18) failed. This identifies the tool, not the exact rejected keyword. No change to OAuth, browser connectivity, leases, Grants, assignments, storage, authorization, or catalog selection is justified.

- Main: `3d9be3cc93f1919037ea514640cd59968f2b9043`; test-only checkpoint `9147735d64a9031d4aed499fe1bfe87bcb6f989b`.
- [Baseline offline CI](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46292171005), job 141437992785, Node 22, locked Zod 3.25.76.
- npm ci --no-fund: success; npm run typecheck: success. npm test: exit 1, 896 total / 893 passed / 2 failed / 1 skipped. Only the two intended schema assertions failed (undefined !== 1); runtime equivalence and synthetic permission/effect tests passed. Build and artifact checks not reached in red run.
- [Actual complete serialized baseline catalog](baseline-catalog.json) contains all 19 distinct descriptors, reconstructed from sanitized TAP log by unescaping TAP backslash/hash escapes; original per-descriptor SHA-256 values recorded. No credentials or workspace state.
- Existing harness proved older HTTP and modern MCP descriptors/profile equivalence before the expected shape failure.

## Mechanism

Pinned [Zod tuple serializer](https://github.com/colinhacks/zod/blob/v3.25.76/packages/zod/src/v4/core/to-json-schema.ts#L338-L377) emits array-valued items in Draft 7. Canonical `developmentToolDefinitions`, actual `discoveryInputSchema`, and the serialized harness output all exhibit the same nested tuple. Exact JSON path: `$.inputSchema.properties.requests.anyOf[1].items`; type: array, one object. The POST branch also omits minItems/maxItems; the runtime tuple still requires exactly one. This is valid Draft 7 syntax but the leading ChatGPT converter incompatibility hypothesis, not direct proof of the private converter's rejection criterion.

Actual baseline POST alternative:

```json
{
  "type": "array",
  "items": [
    {
      "type": "object",
      "properties": {
        "method": {
          "type": "string",
          "const": "POST"
        },
        "url": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2048
        },
        "path": {
          "type": "string",
          "minLength": 1,
          "maxLength": 512
        },
        "body": {
          "type": "string",
          "maxLength": 262144
        },
        "ifAbsent": {
          "type": "boolean",
          "const": true
        },
        "ifSha256": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}$"
        }
      },
      "required": [
        "method",
        "url",
        "path",
        "body"
      ],
      "additionalProperties": false
    }
  ]
}
```

Change only `z.tuple([postRequest])` to `z.array(postRequest).min(1).max(1)`. Preserve homogeneous GET 1–8 or singleton POST, original method-specific validators, parsed JSON/ordering, delivery fields, annotations, permissions, and effect inputs. Browser execution calls parseDevelopmentCall before permission checks and re-parses before retrieve; retrieve derives public-post from first request only after validation. Both mixed directions remain impossible. The independent nested batch GET-only schema is unchanged. No new dependency or persistence migration. Repository search for BrowserToolArgs found the type declaration and browser development-v2 consumer; retrieve uses optional indexing and iteration, not tuple-only operations. Corrected-head typecheck remains required.

## Bounded sibling inspection of actual baseline catalog

All 19 wire descriptors scanned recursively. The only array-valued items path is the POST branch above. No prefixItems, additionalItems, oneOf, allOf, not, if/then/else, $ref, $defs or definitions were observed. Other anyOf sites (not proven incompatible):

| Tool | JSON path (relative to inputSchema) | Observed alternatives |
|---|---|---|
| read | properties.files.items.properties.range.anyOf | Two objects (unit, offset, length) or (unit, start, count) |
| write | properties.mode.anyOf | Five string const values: inline, start, chunk, commit, abort |
| fetch_url | properties.requests.anyOf | GET homogeneous 1–8; POST tuple (targeted fix) |
| batch | properties.actions.items.anyOf | Fourteen distinct object branches with tool/args; read/write/delete/rename/list_files/page_eval/page_refresh/preview_diagnostics/set_viewport_size/capture_page_image/execute_js/fetch_url/fetch_generator/generator_info |
| batch | properties.actions.items.anyOf[0].properties.args.properties.files.items.properties.range.anyOf | Same two read ranges |
| batch | properties.actions.items.anyOf[8].properties.args.anyOf | Two objects: reset or width/height |

Exact complete values retained in the JSON catalog. Nested unions, const, optional fields and regex constraints may be client-sensitive; no independent rejection evidence, so do not rewrite them.

## Review/owner procedure

1. Require corrected exact-head offline CI (typecheck, suite, build, verify:artifacts, offline capacity and requirement inventory, Wrangler dry-run) and compare all 19 hashes/JSON; only fetch_url may differ. The corrected POST array must be 1–1, object-valued items. No live testing by implementation agent.
2. Review unmerged draft PR, verify RELEASE.json source SHA/tree and package hashes. Owner alone may merge/deploy via existing main-linked Cloudflare process. Preserve actual XPI, Connector, Workspace, permissions, current pairing, bindings and settings. Back up native draft/recovery and preserve any Holds. Record prior compatible Worker deployment version for rollback.
3. Confirm deployed Worker exact commit or Cloudflare deployment ID correlated with that commit (version 0.3.0 alone insufficient), then Full (19) in Connectors > Manage Connector > Diagnostic catalog.
4. Refresh ChatGPT app; only if needed perform fresh installation using the same Connector, OAuth and current consent path. Capture sanitized backend response, compare with prior mcp_validation. Verify 19 registered descriptors, then enumerate actual callable tools in a new conversation. Gateway MCP_TOOLS_19 or OAuth success alone is insufficient.
5. Invoke nonmutating workspace_status, optionally operation_status for an authorized known operation. Record exact callable list and results separately from catalog acceptance. Export sanitized diagnostics, no bearer/PKCE/HAR/private generator bytes.
6. If fetch_url still rejected, preserve exact response and isolate the next schema keyword, no speculative stacked fixes. If a different tool is rejected, open separate defect. If runtime regression, pause new admissions, settle or preserve ACTIVE/UNKNOWN/PARTIAL Holds, restore prior compatible Worker deployment without data/credential reset, confirm deployment identity, and restore Full or diagnostic Minimal only as appropriate. Never replay an uncertain effect. No automatic migration or re-pairing.

Status at patch preparation: baseline observed; corrected CI and real ChatGPT acceptance pending. See PR conversation for exact-head results.
