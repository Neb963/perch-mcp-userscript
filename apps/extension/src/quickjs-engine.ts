import type pinned from '@jitl/quickjs-singlefile-browser-release-sync';
import { QuickJSFFI } from '@jitl/quickjs-singlefile-browser-release-sync/ffi';
import type { QuickJSRuntime } from 'quickjs-emscripten-core';

type RuntimePointer = Parameters<QuickJSFFI['QTS_NewContext']>[0];
type IntrinsicsFlags = Parameters<QuickJSFFI['QTS_NewContext']>[1];
const scopedContext = (1 << 20) as IntrinsicsFlags;

class PerchQuickJSFFI extends QuickJSFFI {
  readonly heapExhausted: (runtime: RuntimePointer) => number;

  constructor(module: ConstructorParameters<typeof QuickJSFFI>[0]) {
    super(module);
    const newRuntime = this.QTS_NewRuntime;
    this.QTS_NewRuntime = () => {
      const pointer = newRuntime();
      if (!pointer) throw new Error('QuickJS runtime allocation failed.');
      return pointer;
    };
    this.heapExhausted = module.cwrap('QTS_RuntimeHasHeapExhausted', 'number', ['number']);
  }
}

export const quickJSVariant = {
  type: 'sync',
  importFFI: () => Promise.resolve(PerchQuickJSFFI),
  importModuleLoader: () => import('../../../vendor/quickjs-emscripten/emscripten-module.browser.mjs').then(module => module.default),
} satisfies typeof pinned;

// Core 0.32.0 stores the owned runtime pointer and FFI in these protected
// properties. Keep this pinned bridge local to the two added C entry points.
function engineRuntime(runtime: QuickJSRuntime) {
  return runtime as unknown as { rt: { value: RuntimePointer }; ffi: PerchQuickJSFFI };
}

export function newComputeContext(runtime: QuickJSRuntime, scoped: boolean) {
  const { rt, ffi } = engineRuntime(runtime);
  const contextPointer = ffi.QTS_NewContext(rt.value, scoped ? scopedContext : 0 as IntrinsicsFlags);
  if (!contextPointer) throw new Error('QuickJS context allocation failed.');
  return runtime.newContext({ contextPointer });
}

export function quickJSHeapExhausted(runtime: QuickJSRuntime): boolean {
  const { rt, ffi } = engineRuntime(runtime);
  return ffi.heapExhausted(rt.value) === 1;
}
