import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const path = process.env.DL_SIGNING_KEY_FILE || 'runtime/ledger-signing-key.pem';
if (!existsSync(path)) {
  mkdirSync(dirname(path), { recursive: true });
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
}
const key = createPrivateKey(readFileSync(path));
if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'secp256k1') throw new Error('Ledger key must use secp256k1');
console.log('Ledger signing key ready. Keep this private key outside source control and retain it across restarts.');
