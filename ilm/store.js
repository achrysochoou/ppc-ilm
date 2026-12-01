import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { evaluate, stripLabels, validateBatch } from './engine.js';
import { canonical, sha256 } from './ledger.js';
export class Conflict extends Error {}
export class Store {
  constructor(path = 'runtime/ilm.sqlite') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL); CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, batch_id TEXT, timestamp TEXT, component TEXT, status TEXT, result TEXT);');
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS ledger_outbox (
        event_id TEXT PRIMARY KEY, audit_id INTEGER NOT NULL UNIQUE,
        nonce TEXT NOT NULL, commitment TEXT NOT NULL, document TEXT,
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0,
        lease_token TEXT, last_error TEXT, receipt TEXT);
      CREATE INDEX IF NOT EXISTS ledger_pending ON ledger_outbox(status,next_attempt,lease_until);`);
  }
  submit(raw, options) {
    const batch = stripLabels(raw);
    validateBatch(batch);
    const digest = createHash('sha256').update(JSON.stringify({ batch, options })).digest('hex');
    const existing = this.db.prepare('SELECT * FROM batches WHERE id = ?').get(batch.batch_id);
    if (existing) {
      if (existing.digest !== digest) throw new Conflict('batch_id already exists with different input or execution options');
      return JSON.parse(existing.result);
    }
    const result = { batch_id: batch.batch_id, mode: options.mode, processed_at: new Date().toISOString(), component: 'identity_lifecycle_manager', execution: 'no_live_target_changes', items: batch.items.map(c => evaluate(c, options)) };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO batches VALUES (?, ?, ?)').run(batch.batch_id, digest, JSON.stringify(result));
      const insert = this.db.prepare('INSERT INTO audit (batch_id,timestamp,component,status,result) VALUES (?,?,?,?,?)');
      for (const item of result.items) {
        const row = insert.run(batch.batch_id, result.processed_at, result.component, item.final_state, JSON.stringify(item));
        this.enqueueAudit(Number(row.lastInsertRowid));
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return result;
  }
  get(id) { const row = this.db.prepare('SELECT result FROM batches WHERE id=?').get(id); return row ? JSON.parse(row.result) : null; }
  audit(id) { return this.db.prepare('SELECT * FROM audit WHERE batch_id=? ORDER BY id').all(id).map(x => ({ ...x, result: JSON.parse(x.result) })); }
  enqueueAudit(id) {
    const row = this.db.prepare('SELECT * FROM audit WHERE id=?').get(id);
    const nonce = randomBytes(32).toString('hex'), eventId = randomUUID();
    const snapshot = { ...row, result: JSON.parse(row.result) };
    const result = Object.fromEntries(['case_id', 'decision', 'final_state', 'severity', 'mode', 'automatic_execution'].filter(field => Object.hasOwn(snapshot.result, field)).map(field => [field, snapshot.result[field]]));
    const commitment = { event_id: eventId, recorded_at: row.timestamp, mode: snapshot.result.mode, result, audit_sha256: sha256(canonical({ nonce, audit: snapshot })) };
    this.db.prepare('INSERT INTO ledger_outbox (event_id,audit_id,nonce,commitment) VALUES (?,?,?,?)').run(eventId, id, nonce, canonical(commitment));
  }
  backfillLedger() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare('SELECT id FROM audit WHERE id NOT IN (SELECT audit_id FROM ledger_outbox) ORDER BY id LIMIT 100').all();
      for (const row of rows) this.enqueueAudit(row.id);
      this.db.exec('COMMIT'); return rows.length;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  claimLedger(now = Date.now(), eventId = null) {
    return this.db.prepare(`UPDATE ledger_outbox SET status='delivering',attempts=attempts+1,lease_until=?,lease_token=?
      WHERE event_id=(SELECT event_id FROM ledger_outbox WHERE ((status='pending' AND next_attempt<=?) OR (status='delivering' AND lease_until<=?)) AND (? IS NULL OR event_id=?) ORDER BY rowid LIMIT 1)
      RETURNING *`).get(now + 300000, randomUUID(), now, now, eventId, eventId);
  }
  saveAnchor(row, document) {
    return this.db.prepare('UPDATE ledger_outbox SET document=? WHERE event_id=? AND lease_token=?').run(canonical(document), row.event_id, row.lease_token).changes === 1;
  }
  completeLedger(row, receipt) {
    this.db.prepare("UPDATE ledger_outbox SET status='anchored',receipt=?,last_error=NULL,lease_until=0 WHERE event_id=? AND lease_token=?").run(JSON.stringify(receipt), row.event_id, row.lease_token);
  }
  failLedger(row, error, now = Date.now()) {
    const delay = Math.min(300000, 1000 * 2 ** Math.min(row.attempts, 8));
    this.db.prepare('UPDATE ledger_outbox SET status=?,last_error=?,next_attempt=?,lease_until=0 WHERE event_id=? AND lease_token=?').run(error.blocked ? 'blocked' : 'pending', error.code || 'DL_DELIVERY_FAILED', now + delay, row.event_id, row.lease_token);
  }
  verifyLocalAudit(row) {
    const audit = this.db.prepare('SELECT * FROM audit WHERE id=?').get(row.audit_id);
    return audit && sha256(canonical({ nonce: row.nonce, audit: { ...audit, result: JSON.parse(audit.result) } })) === JSON.parse(row.commitment).audit_sha256;
  }
  ledgerStatus(batchId) {
    return this.db.prepare('SELECT o.event_id,o.audit_id,o.commitment,o.nonce,o.status,o.attempts,o.last_error,o.receipt FROM ledger_outbox o JOIN audit a ON a.id=o.audit_id WHERE a.batch_id=? ORDER BY a.id').all(batchId).map(row => ({ ...row, commitment: JSON.parse(row.commitment), receipt: row.receipt ? JSON.parse(row.receipt) : null }));
  }
  close() { this.db.close(); }
}
