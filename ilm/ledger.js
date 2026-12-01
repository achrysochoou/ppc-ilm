import { createHash, createPublicKey, sign, verify } from 'node:crypto';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
// Canonicalization contract: recursively sort JSON object keys; preserve array order.
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
function base58(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = BigInt('0x' + bytes.toString('hex')), result = '';
  while (number) { result = alphabet[Number(number % 58n)] + result; number /= 58n; }
  for (const byte of bytes) { if (byte !== 0) break; result = '1' + result; }
  return result;
}
export class LedgerError extends Error {
  constructor(code, blocked = false) { super(code); this.code = code; this.blocked = blocked; }
}
export function createAnchor(commitment, privateKey) {
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
  const DID = 'did:hlf:' + base58(createHash('sha256').update(commitment.event_id).digest());
  const proof = { schema: commitment.result ? 'ilm-case-result/v1' : 'ilm-audit-anchor/v1', did: DID, ...commitment };
  return {
    DID, DID_PubKey: publicKey, Controller: DID, DC_flag_version: 'v1.0',
    Metadata: {
      DIDCreationTimestamp: commitment.recorded_at, DIDUpdateTimestamp: 'NA', Action: 'CreateDID',
      // Required by the existing upstream DID chaincode (it signs only action/time).
      Signature: sign('sha256', Buffer.from('CreateDID' + commitment.recorded_at), privateKey).toString('hex'),
      // Additional ILM proof binds the complete commitment and DID together.
      ILMAudit: proof,
      ILMAuditSignature: sign('sha256', Buffer.from(canonical(proof)), privateKey).toString('hex')
    }
  };
}
export function verifyAnchor(actual, expected) {
  try {
    if (canonical(actual) !== canonical(expected)) return false;
    const meta = actual.Metadata;
    return verify('sha256', Buffer.from(meta.Action + meta.DIDCreationTimestamp), actual.DID_PubKey, Buffer.from(meta.Signature, 'hex')) &&
      verify('sha256', Buffer.from(canonical(meta.ILMAudit)), actual.DID_PubKey, Buffer.from(meta.ILMAuditSignature, 'hex'));
  } catch { return false; }
}

export class GryphonClient {
  constructor({ baseUrl = process.env.DL_BASE_URL, timeoutMs = 80000, fetcher = fetch, logger = { log() {} } } = {}) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid DL_BASE_URL');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('Invalid ledger timeout');
    this.baseUrl = baseUrl.replace(/\/$/, ''); this.timeoutMs = timeoutMs; this.fetcher = fetcher; this.logger = logger;
  }
  async request(method, path, body, eventId) {
    const start = performance.now(); let status = null;
    try { this.logger.log({ level: 'info', event: 'ledger.request', event_id: eventId, method, route: method === 'POST' ? '/did/createDIDDataStruct' : '/did/getDID/:did' }); } catch {}
    try {
      const response = await this.fetcher(this.baseUrl + path, { method, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs), headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      status = response.status;
      const chunks = []; let size = 0;
      for await (const chunk of response.body) { size += chunk.length; if (size > 65536) throw new LedgerError('DL_RESPONSE_TOO_LARGE'); chunks.push(chunk); }
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      return { status, data };
    } catch (error) { throw error instanceof LedgerError ? error : new LedgerError('DL_UNAVAILABLE'); }
    finally {
      try { this.logger.log({ level: status === 200 ? 'info' : 'warn', event: 'ledger.response', event_id: eventId, method, route: method === 'POST' ? '/did/createDIDDataStruct' : '/did/getDID/:did', status, duration_ms: Math.round(performance.now() - start) }); } catch {}
    }
  }
  async deliver(document) {
    const path = '/did/getDID/' + encodeURIComponent(document.DID);
    const eventId = document.Metadata.ILMAudit.event_id;
    const existing = await this.request('GET', path, undefined, eventId);
    if (existing.status === 200) {
      if (!verifyAnchor(existing.data, document)) throw new LedgerError('DL_ANCHOR_CONFLICT', true);
      return this.receipt(document);
    }
    // Upstream returns 500 for both a missing DID and a Fabric read failure.
    if (![404, 500].includes(existing.status)) throw new LedgerError('DL_READ_HTTP_' + existing.status);
    const created = await this.request('POST', '/did/createDIDDataStruct', { publicKey: document.DID_PubKey, DIDDataStructure: document }, eventId);
    // A duplicate or lost response can occur after commit: always reconcile by GET.
    if (![200, 500].includes(created.status)) throw new LedgerError('DL_CREATE_HTTP_' + created.status, created.status === 400 || created.status === 501);
    const readback = await this.request('GET', path, undefined, eventId);
    if (readback.status !== 200) throw new LedgerError('DL_READBACK_HTTP_' + readback.status);
    if (!verifyAnchor(readback.data, document)) throw new LedgerError('DL_ANCHOR_CONFLICT', true);
    return this.receipt(document);
  }
  receipt(document) {
    // Upstream does not return Fabric transaction IDs or block confirmation proofs.
    return { type: 'did_readback', did: document.DID, verified_at: new Date().toISOString(), document_sha256: sha256(canonical(document)) };
  }
}
