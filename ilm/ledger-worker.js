import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Store } from './store.js';
import { createLogger } from './logging.js';
import { createAnchor, GryphonClient, LedgerError } from './ledger.js';

export class LedgerWorker {
  constructor({ store, client, privateKey, logger = { log() {} } }) {
    if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails.namedCurve !== 'secp256k1') throw new Error('Ledger signing key must use secp256k1');
    this.store = store; this.client = client; this.privateKey = privateKey; this.logger = logger;
  }
  async once(now = Date.now(), eventId = null) {
    const row = this.store.claimLedger(now, eventId);
    if (!row) return false;
    try {
      if (!this.store.verifyLocalAudit(row)) throw new LedgerError('ILM_AUDIT_HASH_MISMATCH', true);
      const document = row.document ? JSON.parse(row.document) : createAnchor(JSON.parse(row.commitment), this.privateKey);
      if (!row.document && !this.store.saveAnchor(row, document)) return true;
      const receipt = await this.client.deliver(document);
      this.store.completeLedger(row, receipt);
      try { this.logger.log({ level: 'info', event: 'ledger.anchored', event_id: row.event_id, attempts: row.attempts }); } catch {}
    } catch (error) {
      const safe = error instanceof LedgerError ? error : new LedgerError('DL_DELIVERY_FAILED');
      this.store.failLedger(row, safe, now);
      try { this.logger.log({ level: 'warn', event: 'ledger.delivery_failed', event_id: row.event_id, code: safe.code, blocked: safe.blocked }); } catch {}
    }
    return true;
  }
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/ilm/ledger-worker.js')) {
  const logger = createLogger(), store = new Store(process.env.ILM_DB);
  const privateKey = createPrivateKey(readFileSync(process.env.DL_SIGNING_KEY_FILE || 'runtime/ledger-signing-key.pem'));
  const worker = new LedgerWorker({ store, privateKey, client: new GryphonClient({ logger }), logger });
  let stopping = false, wake;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopping = true; wake?.(); });
  try {
    while (!stopping) {
      store.backfillLedger();
      if (!await worker.once()) await new Promise(resolve => {
        const timer = setTimeout(resolve, 2000);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  } finally { store.close(); await logger.close(); }
}
