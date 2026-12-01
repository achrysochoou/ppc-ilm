import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startIssuer } from '../test-support/oidc.js';
import { startLedger } from '../test-support/ledger.js';

test('pilot sends and verifies one result per case on every run, continuing after a DL failure', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ilm-pilot-'));
  const provider = await startIssuer();
  const ledger = await startLedger();
  const keyPath = join(directory, 'signing-key.pem');
  writeFileSync(keyPath, generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const env = { ...process.env, KEYCLOAK_ISSUER: provider.issuer, KEYCLOAK_JWKS_URL: `${provider.issuer}/protocol/openid-connect/certs`, ILM_PILOT_CLIENT_SECRET: provider.secret, ILM_AUDIENCE: 'ilm-api', ILM_PILOT_CLIENT_ID: 'ilm-pilot', DL_BASE_URL: ledger.url, DL_SIGNING_KEY_FILE: keyPath, DL_REQUEST_TIMEOUT_MS: '1000' };
  const run = (...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/run-pilot.js', import.meta.url)), ...args], { cwd: directory, timeout: 60000, env });
  const artifact = name => JSON.parse(readFileSync(join(directory, 'runtime', name), 'utf8'));
  let previousBatch;
  try {
    for (let run = 0; run < 2; run++) {
      const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/run-pilot.js', import.meta.url))], { cwd: directory, timeout: 60000, env });
      const logs = readFileSync(join(directory, 'runtime/scenario1-http.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const httpLogs = logs.filter(row => row.event.startsWith('http.'));
      assert.equal(httpLogs.length, 2);
      assert.equal(httpLogs[0].event, 'http.request');
      assert.equal(httpLogs[1].event, 'http.response');
      assert.equal(httpLogs[0].request_id, httpLogs[1].request_id);
      assert.equal(httpLogs[1].status, 200);
      assert.equal(httpLogs[1].request.case_count, 12);
      assert.equal(httpLogs[1].response.case_count, 12);
      assert.equal(logs.filter(row => row.event === 'ledger.request' && row.method === 'POST').length, 12);
      assert.ok(stdout.includes('"event":"http.response"'));
      assert.equal(JSON.stringify(logs).includes('Bearer'), false);
      const output = JSON.parse(readFileSync(join(directory, 'runtime/scenario1-results.json'), 'utf8'));
      assert.equal(output.checks.length, 12);
      assert.ok(output.checks.every(c => c.passed));
      assert.notEqual(output.result.batch_id, previousBatch); previousBatch = output.result.batch_id;
      const report = artifact('scenario1-ledger-results.json');
      assert.equal(report.deliveries.length, 12);
      assert.ok(report.deliveries.every(row => row.status === 'anchored' && row.receipt));
      const documents = ledger.writes.slice(run * 12, (run + 1) * 12);
      assert.equal(documents.length, 12);
      for (const [index, document] of documents.entries()) {
        const result = output.result.items[index];
        const expected = Object.fromEntries(['case_id', 'decision', 'final_state', 'severity', 'mode', 'automatic_execution'].map(field => [field, result[field]]));
        assert.deepEqual(document.Metadata.ILMAudit.result, expected);
        assert.equal(document.Metadata.ILMAudit.schema, 'ilm-case-result/v1');
        assert.equal(JSON.stringify(document).includes('person_id'), false);
      }
    }
    ledger.fail('S1-JOINER-001');
    await assert.rejects(() => run(), error => error.code === 1);
    const failed = artifact('scenario1-ledger-results.json');
    assert.equal(ledger.writes.length, 36);
    assert.equal(failed.deliveries.find(row => row.case_id === 'S1-JOINER-001').status, 'pending');
    assert.equal(failed.deliveries.filter(row => row.status === 'anchored').length, 11);
    await run('--without-ledger');
    assert.equal(ledger.writes.length, 36);
    assert.ok(artifact('scenario1-ledger-results.json').deliveries.every(row => row.status === 'skipped'));
    env.DL_BASE_URL = '';
    await assert.rejects(() => run(), error => error.code === 1 && error.stderr.includes('Set DL_BASE_URL'));
  } finally { await provider.close(); await ledger.close(); rmSync(directory, { recursive: true, force: true }); }
});
