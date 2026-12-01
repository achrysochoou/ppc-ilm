import http from 'node:http';
import assert from 'node:assert/strict';
import { verifyAnchor } from '../ilm/ledger.js';

export async function startLedger() {
  const documents = new Map(), writes = []; let failCase;
  const server = http.createServer(async (req, res) => {
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.method === 'GET') {
      const did = decodeURIComponent(req.url.slice('/did/getDID/'.length));
      return documents.has(did) ? send(200, documents.get(did)) : send(500, { error: 'DID not found' });
    }
    assert.equal(req.url, '/did/createDIDDataStruct');
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text), doc = body.DIDDataStructure;
    assert.equal(verifyAnchor(doc, doc), true);
    writes.push(doc);
    if (doc.Metadata.ILMAudit.result.case_id === failCase) return send(503, { error: 'unavailable' });
    if (documents.has(doc.DID)) return send(500, { error: 'already exists' });
    documents.set(doc.DID, doc); send(200, doc);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { writes, documents, url: `http://127.0.0.1:${server.address().port}`, fail(caseId) { failCase = caseId; }, close: () => new Promise(resolve => server.close(resolve)) };
}
