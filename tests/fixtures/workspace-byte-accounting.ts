import worker, { Workspace as ProductWorkspace } from '../../apps/gateway/src/index.js';
import { SqlRecords } from '../../apps/gateway/src/sql.js';
import { OperationStore } from '../../apps/gateway/src/operation-store.js';
import type { Env } from '../../apps/gateway/src/common.js';
import type { DurableObjectState } from '@cloudflare/workers-types';

export { Registry } from '../../apps/gateway/src/index.js';
export default worker;

interface FixtureInput {
  mode: 'legacy' | 'native';
  bytes: number;
  character: string;
  operationId: string;
  active?: boolean;
}
const encoder = new TextEncoder();
const bytesOf = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;

export class Workspace extends ProductWorkspace {
  constructor(private readonly fixtureState: DurableObjectState, env: Env) { super(fixtureState, env); }

  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname;
    if (action !== '/__e0_store_history' && action !== '/__e0_read_exact') return super.fetch(request);
    const { mode, bytes, character, operationId, active } = await request.json() as FixtureInput;
    const records = new SqlRecords(this.fixtureState.storage);
    const journal = new OperationStore(records, mode);
    if (action === '/__e0_read_exact') {
      const key = 'operation/' + operationId;
      const record = journal.get(key);
      if (!record) throw Error('Fixture operation is missing');
      return Response.json({
        phase: record.phase, hasResult: record.result !== undefined,
        digest: record.terminalResultDigest ?? journal.receiptDigest(key),
      });
    }

    // Keep each synthetic row below the real per-message envelope while
    // constructing a cohort on an exact aggregate byte boundary.
    const now = Date.now();
    let remaining = bytes, rows = 0;
    const encodedCharacterBytes = bytesOf(character) - 2; // Strip JSON quotes.
    const rowLimit = active ? 350_000 : 160_000;
    records.transaction(() => {
      while (remaining > 0) {
        const bytes = Math.min(rowLimit, remaining);
        const id = 'synthetic-history-' + rows;
        const args = { files: [{ path: 'scratch/synthetic.txt', encoding: 'utf8', content: '', ifAbsent: true }] };
        const result = { operationId: id, status: 'SUCCEEDED', effectState: 'NONE', data: { text: '' } };
        const payload = active ? args : result;
        const budget = bytes - bytesOf(payload);
        if (budget < 0) throw Error('Invalid fixture row size');
        const content = character.repeat(Math.floor(budget / encodedCharacterBytes)) + 'a'.repeat(budget % encodedCharacterBytes);
        if (active) args.files[0]!.content = content;
        else result.data.text = content;
        if (bytesOf(payload) !== bytes) throw Error('Encoded fixture size differs');
        const row = {
          operationId: id, sequence: rows, createdAt: now, deadlineMs: now + 30_000,
          ...(active ? { tool: 'write', phase: 'ADMITTED', args, mutating: true } :
            { tool: 'read', phase: 'SUCCEEDED', terminalAt: now, terminalNotified: true, result }),
        };
        journal.put('operation/' + id, row);
        rows++;
        remaining -= bytes;
      }
    });
    return Response.json({ rows, exactBytes: bytes, native: journal.native });
  }
}
