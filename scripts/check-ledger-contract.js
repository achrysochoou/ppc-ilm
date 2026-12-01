import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createAnchor, canonical, verifyAnchor } from '../ilm/ledger.js';

// Optional compatibility check against the actual downloaded DID implementation.
// Only its external imports, decorators and Contract base class are substituted;
// transaction methods run unchanged against an in-memory Fabric state interface.
const root = resolve(process.env.DL_REPO_PATH || '.external/recitals-distributed-ledger');
let source = readFileSync(join(root, 'chaincodeDID/src/DID.ts'), 'utf8');
source = source.replace(/^import .*;\r?\n/gm, '')
  .replace('const { Contract, Transaction } = fabricContractApi;', 'class Contract {}')
  .replace(/^\s*@Transaction\([^\n]*\)\r?\n/gm, '');
const js = "import * as crypto from 'node:crypto';\nconst stringify=JSON.stringify; const sortKeysRecursive=value=>value;\n" + stripTypeScriptTypes(source, { mode: 'strip' });
const { default: DID } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
const state = new Map();
const ctx = { stub: { async getState(id) { return state.get(id) || Buffer.alloc(0); }, async putState(id, data) { state.set(id, data); } } };
const contract = new DID();
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
const anchor = createAnchor({ event_id: randomUUID(), recorded_at: new Date().toISOString(), mode: 'plan', result: { case_id: 'S1-CONTRACT-CHECK', decision: 'approve_and_provision', final_state: 'planned', severity: 'informational', mode: 'plan', automatic_execution: false }, audit_sha256: 'a'.repeat(64) }, privateKey);
await contract.storeDIDdataStruct(ctx, JSON.stringify(anchor.DID), canonical(anchor));
const readback = JSON.parse(await contract.getDIDDataStructure(ctx, JSON.stringify(anchor.DID)));
assert.equal(verifyAnchor(readback, anchor), true);
await assert.rejects(() => contract.storeDIDdataStruct(ctx, JSON.stringify(anchor.DID), canonical(anchor)), /already exists/);
const invalid = structuredClone(anchor); invalid.DID += 'bad'; invalid.Metadata.Signature = '00';
await assert.rejects(() => contract.storeDIDdataStruct(ctx, JSON.stringify(invalid.DID), canonical(invalid)), /signature is not valid/);
console.log('Upstream DID transaction compatibility passed: accepted signature, complete metadata readback, duplicate rejection and invalid-signature rejection. State was in memory; no Fabric network or consensus was tested.');
