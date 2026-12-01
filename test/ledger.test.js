import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../ilm/store.js';
import { GryphonClient, canonical } from '../ilm/ledger.js';
import { LedgerWorker } from '../ilm/ledger-worker.js';
const dataset = JSON.parse(readFileSync(new URL('../data/RECITALS_PPC_PoC_Package/recitals_scenario1_compact_normalized_dataset.json', import.meta.url)));
const key = () => generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).privateKey;

// Models the inspected upstream HTTP/chaincode contract, not a Fabric consensus network.
async function ledgerFixture({ loseReply = false, mismatch = false, readFailure = false } = {}) {
  const documents = new Map(), payloads = []; let creates = 0;
  const server = http.createServer(async (req, res) => {
    const send = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'GET') {
      const did = decodeURIComponent(req.url.slice('/did/getDID/'.length));
      if (!documents.has(did) || readFailure) return send(500, { error: 'Error querying DID data structure from DLT' });
      const doc = structuredClone(documents.get(did));
      if (mismatch) doc.Metadata.ILMAudit.audit_sha256 = 'tampered';
      return send(200, doc);
    }
    assert.equal(req.url, '/did/createDIDDataStruct');
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text), doc = body.DIDDataStructure;
    payloads.push(body); creates++;
    assert.equal(body.publicKey, doc.DID_PubKey);
    assert.equal(verify('sha256', Buffer.from(doc.Metadata.Action + doc.Metadata.DIDCreationTimestamp), doc.DID_PubKey, Buffer.from(doc.Metadata.Signature, 'hex')), true);
    assert.equal(verify('sha256', Buffer.from(canonical(doc.Metadata.ILMAudit)), doc.DID_PubKey, Buffer.from(doc.Metadata.ILMAuditSignature, 'hex')), true);
    if (documents.has(doc.DID)) return send(500, { error: 'already exists' });
    documents.set(doc.DID, doc);
    if (loseReply) { req.socket.destroy(); return; }
    send(200, doc);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { documents, payloads, creates: () => creates, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

test('audit and outbox commit atomically and batch retries do not duplicate events', () => {
  const store = new Store(':memory:');
  try {
    store.submit(dataset, { mode: 'replay' }); store.submit(dataset, { mode: 'replay' });
    assert.equal(store.ledgerStatus(dataset.batch_id).length, 12);
    store.db.exec("CREATE TRIGGER reject_outbox BEFORE INSERT ON ledger_outbox BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    assert.throws(() => store.submit({ ...dataset, batch_id: 'must-roll-back' }, { mode: 'plan' }));
    assert.equal(store.get('must-roll-back'), null); assert.equal(store.audit('must-roll-back').length, 0);
  } finally { store.close(); }
});

test('12 lifecycle commitments are signed, transmitted, read back and free of identity payloads', async () => {
  const fixture = await ledgerFixture(), store = new Store(':memory:');
  const entries = [];
  const worker = new LedgerWorker({ store, privateKey: key(), client: new GryphonClient({ baseUrl: fixture.url, logger: { log(e) { entries.push(e); } } }) });
  try {
    store.submit(dataset, { mode: 'replay' });
    for (let i = 0; i < 12; i++) assert.equal(await worker.once(), true);
    assert.equal(await worker.once(), false);
    assert.equal(fixture.creates(), 12);
    assert.ok(store.ledgerStatus(dataset.batch_id).every(row => row.status === 'anchored' && row.receipt.type === 'did_readback'));
    const payload = JSON.stringify(fixture.payloads);
    for (const secret of ['person_id', 'upn', 'expected_recitals', 'ground_truth', 'current_access', 'alex.marinou', dataset.batch_id]) assert.equal(payload.includes(secret), false);
    assert.ok(fixture.payloads.every(p => p.DIDDataStructure.Metadata.ILMAudit.mode === 'replay'));
    assert.ok(entries.some(e => e.event === 'ledger.request'));
    assert.equal(JSON.stringify(entries).includes('ILMAuditSignature'), false);
  } finally { store.close(); await fixture.close(); }
});

test('lost commit response survives a restart and key change without a second create', async () => {
  const fixture = await ledgerFixture({ loseReply: true });
  const directory = mkdtempSync(join(tmpdir(), 'ilm-ledger-')), path = join(directory, 'store.sqlite');
  let store = new Store(path);
  const batch = { ...dataset, items: [dataset.items[0]] };
  try {
    store.submit(batch, { mode: 'plan' });
    await new LedgerWorker({ store, privateKey: key(), client: new GryphonClient({ baseUrl: fixture.url }) }).once();
    assert.equal(store.ledgerStatus(batch.batch_id)[0].status, 'pending');
    const document = store.db.prepare('SELECT document FROM ledger_outbox').get().document;
    store.close(); store = new Store(path);
    await new LedgerWorker({ store, privateKey: key(), client: new GryphonClient({ baseUrl: fixture.url }) }).once(Date.now() + 3000);
    assert.equal(store.ledgerStatus(batch.batch_id)[0].status, 'anchored');
    assert.equal(store.db.prepare('SELECT document FROM ledger_outbox').get().document, document);
    assert.equal(fixture.creates(), 1);
  } finally { store.close(); await fixture.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('mismatched readback is blocked; POST success alone cannot mark an anchor verified', async () => {
  for (const options of [{ mismatch: true }, { readFailure: true }]) {
    const fixture = await ledgerFixture(options), store = new Store(':memory:');
    try {
      store.submit({ ...dataset, items: [dataset.items[0]] }, { mode: 'plan' });
      await new LedgerWorker({ store, privateKey: key(), client: new GryphonClient({ baseUrl: fixture.url }) }).once();
      const row = store.ledgerStatus(dataset.batch_id)[0];
      assert.equal(row.status, options.mismatch ? 'blocked' : 'pending'); assert.equal(row.receipt, null);
    } finally { store.close(); await fixture.close(); }
  }
});

test('leases prevent concurrent delivery and stale acknowledgements; local tampering is blocked', async () => {
  const store = new Store(':memory:');
  try {
    store.submit({ ...dataset, items: [dataset.items[0]] }, { mode: 'plan' });
    const first = store.claimLedger(1000);
    assert.equal(store.claimLedger(1001), undefined);
    const reclaimed = store.claimLedger(301001);
    assert.notEqual(first.lease_token, reclaimed.lease_token);
    store.completeLedger(first, { type: 'stale' });
    assert.equal(store.ledgerStatus(dataset.batch_id)[0].status, 'delivering');
    store.failLedger(reclaimed, { code: 'DL_UNAVAILABLE' }, 301001);
    store.db.exec("UPDATE audit SET status='tampered'");
    let calls = 0;
    await new LedgerWorker({ store, privateKey: key(), client: { async deliver() { calls++; } } }).once(999999);
    assert.equal(calls, 0); assert.equal(store.ledgerStatus(dataset.batch_id)[0].status, 'blocked');
  } finally { store.close(); }
});

test('backfill safely queues historical records once', () => {
  const store = new Store(':memory:');
  try {
    store.submit(dataset, { mode: 'replay' }); store.db.exec('DELETE FROM ledger_outbox');
    assert.equal(store.backfillLedger(), 12); assert.equal(store.backfillLedger(), 0);
    assert.equal(store.ledgerStatus(dataset.batch_id).length, 12);
  } finally { store.close(); }
});
