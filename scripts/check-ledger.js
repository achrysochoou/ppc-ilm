import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { getServiceToken } from '../ilm/auth.js';
import { stripLabels } from '../ilm/engine.js';

const token = await getServiceToken();
const source = JSON.parse(readFileSync(new URL('../data/RECITALS_PPC_PoC_Package/recitals_scenario1_compact_normalized_dataset.json', import.meta.url), 'utf8'));
const batch = { ...stripLabels(source), batch_id: 'ledger-check-' + randomUUID(), items: [stripLabels(source.items[0])] };
const base = process.env.ILM_BASE_URL || 'http://127.0.0.1:8000';
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': batch.batch_id };
const submit = await fetch(base + '/api/v1/identity-lifecycle/cases/batch', { method: 'POST', headers, body: JSON.stringify(batch), signal: AbortSignal.timeout(10000) });
assert.equal(submit.status, 200, 'Could not submit the synthetic plan'); await submit.arrayBuffer();
const deadline = Date.now() + 120000;
while (Date.now() < deadline) {
  const response = await fetch(base + '/api/v1/identity-lifecycle/batches/' + batch.batch_id + '/ledger', { headers, signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  const rows = await response.json();
  if (rows.some(row => row.status === 'blocked')) throw new Error('Ledger anchor is blocked; inspect delivery status for ' + batch.batch_id);
  if (rows.length === 1 && rows[0].status === 'anchored') {
    console.log(JSON.stringify({ batch_id: batch.batch_id, status: 'anchored', receipt: rows[0].receipt }));
    console.log('Synthetic plan audit commitment written and read back through the ledger API. No identity changes executed.');
    process.exit(0);
  }
  await pause(1000);
}
throw new Error('Ledger delivery did not complete within 120 seconds. Check the worker and Fabric network. Batch: ' + batch.batch_id);
