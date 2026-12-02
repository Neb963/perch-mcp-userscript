import {startPerchMcpExtension,type BrowserPlatform} from "../../apps/extension/src/main.js";
// Only bundled by synthetic tests, never a packaged extension entrypoint.
declare const __fixturePlatform:BrowserPlatform;
startPerchMcpExtension(__fixturePlatform);
