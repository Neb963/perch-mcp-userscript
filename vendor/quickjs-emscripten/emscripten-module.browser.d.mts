import type pinned from '@jitl/quickjs-singlefile-browser-release-sync';

declare const loader: Awaited<ReturnType<typeof pinned.importModuleLoader>>;
export default loader;
