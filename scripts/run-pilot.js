import { readFileSync, mkdirSync, writeFileSync, createWriteStream } from 'node:fs';
import { getServiceToken } from '../ilm/auth.js';
import { createPrivateKey, randomUUID } from 'node:crypto';
import { GryphonClient } from '../ilm/ledger.js';
import { LedgerWorker } from '../ilm/ledger-worker.js';
import { finished } from 'node:stream/promises';
import { Store } from '../ilm/store.js';
import { createServer } from '../ilm/server.js';
import { createLogger } from '../ilm/logging.js';
import { stripLabels } from '../ilm/engine.js';
import { evaluate } from '../ilm/engine.js';
import { PilotTargets } from '../ilm/simulator.js';
const source = JSON.parse(readFileSync(new URL('../data/RECITALS_PPC_PoC_Package/recitals_scenario1_compact_normalized_dataset.json', import.meta.url), 'utf8'));
const withoutLedger = process.argv.includes('--without-ledger');
if (!withoutLedger && !process.env.DL_BASE_URL) throw new Error('Set DL_BASE_URL to the running ledger backend and run npm run ledger:setup first. Use npm run pilot:local only when you explicitly want no DL delivery.');
const privateKey = withoutLedger ? null : createPrivateKey(readFileSync(process.env.DL_SIGNING_KEY_FILE || 'runtime/ledger-signing-key.pem'));
// Authenticate with Keycloak before creating local output or starting the API.
const token = await getServiceToken();
// Expected answers remain in this evaluation harness, outside the processor.
const store = new Store('runtime/pilot.sqlite');
mkdirSync('runtime', { recursive: true });
// Each run uses a temporary loopback API validating the real Keycloak token.
const logFile = createWriteStream('runtime/scenario1-http.jsonl', { flags: 'w', mode: 0o600 });
const terminalLogger = createLogger(), fileLogger = createLogger({ sink: logFile });
const logger = { log(entry) { terminalLogger.log(entry); fileLogger.log(entry); } };
const server = createServer({ store, allowReplay: true, logger });
// Every invocation is a new test execution. Retries within the run retain their
// persisted event IDs/documents; older hash-only anchors are never overwritten.
const batch = { ...stripLabels(source), batch_id: source.batch_id + '-run-' + randomUUID() };
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/identity-lifecycle/cases/batch?mode=replay&as_of=2027-01-02T00%3A00%3A00Z`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': batch.batch_id },
    body: JSON.stringify(batch),
    signal: AbortSignal.timeout(15000)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`Pilot API returned HTTP ${response.status}`);
  const checks = result.items.map((item, i) => ({ case_id: item.case_id, decision: item.decision, final_state: item.final_state, passed: item.decision === source.items[i].expected_recitals.decision && item.final_state === source.items[i].expected_recitals.final_state }));
  mkdirSync('runtime', { recursive: true });
  writeFileSync('runtime/scenario1-results.json', JSON.stringify({ result, checks }, null, 2));
  const targets = new PilotTargets();
  const simulations = source.items.map(raw => {
    const c = stripLabels(raw);
    if (c.current_access.length) targets.seed(c.subject, c.current_access);
    const plan = evaluate(c, { asOf: '2027-01-02T00:00:00Z' });
    return targets.execute(c.subject, plan, { failAt: c.case_type === 'provisioning_failure' ? 1 : -1 });
  });
  writeFileSync('runtime/scenario1-simulation.json', JSON.stringify({ simulations, identities: Object.fromEntries(targets.identities) }, null, 2));
  if (!withoutLedger) {
    const client = new GryphonClient({ logger, timeoutMs: Number(process.env.DL_REQUEST_TIMEOUT_MS || 80000) });
    const worker = new LedgerWorker({ store, privateKey, client, logger });
    // Target each event explicitly: a failed case must not prevent the remaining
    // cases from being attempted or cause an older queue entry to be sent instead.
    for (const row of store.ledgerStatus(batch.batch_id)) await worker.once(Date.now(), row.event_id);
    const deliveries = store.ledgerStatus(batch.batch_id).map(row => ({ case_id: row.commitment.result.case_id, result: row.commitment.result, event_id: row.event_id, status: row.status, attempts: row.attempts, error: row.last_error, receipt: row.receipt }));
    writeFileSync('runtime/scenario1-ledger-results.json', JSON.stringify({ batch_id: batch.batch_id, source_batch_id: source.batch_id, mode: 'replay', deliveries }, null, 2));
    console.table(deliveries.map(row => ({ case_id: row.case_id, ledger_status: row.status, attempts: row.attempts, error: row.error })));
    if (deliveries.length !== result.items.length || deliveries.some(row => row.status !== 'anchored')) process.exitCode = 1;
    console.log('Per-case DL delivery results: runtime/scenario1-ledger-results.json. Pending failures remain in runtime/pilot.sqlite for retry.');
  } else {
    const deliveries = store.ledgerStatus(batch.batch_id).map(row => ({ case_id: row.commitment.result.case_id, result: row.commitment.result, event_id: row.event_id, status: 'skipped', attempts: 0, error: null, receipt: null }));
    writeFileSync('runtime/scenario1-ledger-results.json', JSON.stringify({ batch_id: batch.batch_id, source_batch_id: source.batch_id, mode: 'replay', delivery_mode: 'skipped', deliveries }, null, 2));
    console.log('DL delivery explicitly skipped (--without-ledger); the delivery report marks every case skipped.');
  }
  console.table(checks);
  console.log('Synthetic evidence replay. No identity changes were executed. Results: runtime/scenario1-results.json');
  console.log('ILM and DL request/response summaries: runtime/scenario1-http.jsonl (replaced on each run). The temporary pilot API is separate from Docker.');
  if (checks.some(c => !c.passed)) process.exitCode = 1;
} finally {
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await Promise.all([terminalLogger.close(), fileLogger.close()]);
  logFile.end();
  await finished(logFile);
  store.close();
}
