import type { ExtensionSender } from './state-broker.js';
import { COMPUTE_WORKER_CHANNEL } from './protocol.js';

export interface ExtensionWorkerPort {
  name?: string;
  sender?: ExtensionSender;
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}

export interface BridgedComputeWorker {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

const MAX_PENDING = 16;

/** Content-side adapter tunneling compute Worker messages over an authenticated runtime.Port. */
export function createExtensionComputeWorker(
  connect: (name: string) => ExtensionWorkerPort,
): BridgedComputeWorker {
  const port = connect(COMPUTE_WORKER_CHANNEL);
  let terminated = false;
  const fail = () => {
    if (terminated) return;
    terminated = true;
    handle.onerror?.({} as ErrorEvent);
  };
  const handle: BridgedComputeWorker = {
    onmessage: null,
    onerror: null,
    postMessage(message: unknown) {
      if (terminated) throw new Error('Compute Worker terminated.');
      port.postMessage({ type: 'msg', payload: message });
    },
    terminate() {
      if (terminated) return;
      terminated = true;
      try { port.postMessage({ type: 'terminate' }); } catch { /* Port already closed. */ }
      try { port.disconnect(); } catch { /* Ignore disconnect race. */ }
    },
  };
  port.onMessage.addListener((raw) => {
    if (terminated || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const msg = raw as { type?: unknown; payload?: unknown };
    if (msg.type === 'msg') {
      handle.onmessage?.({ data: msg.payload } as MessageEvent);
    } else if (msg.type === 'error') {
      fail();
      try { port.disconnect(); } catch { /* Ignore. */ }
    }
  });
  port.onDisconnect.addListener(fail);
  return handle;
}

/** Background-side host spawning an extension-origin QuickJS Worker per verified editor session. */
export function handleComputeWorkerConnection(
  port: ExtensionWorkerPort,
  verifySender: (sender: ExtensionSender | undefined) => Promise<boolean>,
  createWorker: () => BridgedComputeWorker,
): void {
  if (port.name !== COMPUTE_WORKER_CHANNEL) return;
  let closed = false;
  let ready = false;
  let worker: BridgedComputeWorker | undefined;
  const queued: unknown[] = [];
  const cleanup = () => {
    if (closed) return;
    closed = true;
    queued.length = 0;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      try { worker.terminate(); } catch { /* Ignore. */ }
      worker = undefined;
    }
    try { port.disconnect(); } catch { /* Ignore. */ }
  };
  port.onDisconnect.addListener(cleanup);
  port.onMessage.addListener((raw) => {
    if (closed || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const msg = raw as { type?: unknown; payload?: unknown };
    if (msg.type === 'terminate') { cleanup(); return; }
    if (msg.type !== 'msg') return;
    if (!ready) {
      if (queued.length >= MAX_PENDING) { cleanup(); return; }
      queued.push(msg.payload);
      return;
    }
    try { worker?.postMessage(msg.payload); }
    catch {
      try { port.postMessage({ type: 'error' }); } catch { /* Ignore. */ }
      cleanup();
    }
  });
  void verifySender(port.sender).then((ok) => {
    if (closed || !ok) { cleanup(); return; }
    try {
      worker = createWorker();
    } catch {
      try { port.postMessage({ type: 'error' }); } catch { /* Ignore. */ }
      cleanup();
      return;
    }
    worker.onmessage = (event) => {
      if (closed) return;
      try { port.postMessage({ type: 'msg', payload: event.data }); }
      catch { cleanup(); }
    };
    worker.onerror = () => {
      if (closed) return;
      try { port.postMessage({ type: 'error' }); } catch { /* Ignore. */ }
      cleanup();
    };
    ready = true;
    while (!closed && queued.length) {
      const payload = queued.shift();
      try { worker.postMessage(payload); }
      catch {
        try { port.postMessage({ type: 'error' }); } catch { /* Ignore. */ }
        cleanup();
        return;
      }
    }
  }).catch(cleanup);
}
