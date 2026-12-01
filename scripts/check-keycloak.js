import { getServiceToken, createKeycloakAuth } from '../ilm/auth.js';
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) console.error(`This repository requires Node.js 24 or newer; running ${process.version}. Upgrade before running the full pilot.`);
try {
  const issuer = new URL(process.env.KEYCLOAK_ISSUER);
  issuer.username = ''; issuer.password = ''; issuer.search = ''; issuer.hash = '';
  console.log(JSON.stringify({ issuer: issuer.href, client_id: process.env.ILM_PILOT_CLIENT_ID || 'ilm-pilot', client_secret_configured: Boolean(process.env.ILM_PILOT_CLIENT_SECRET) }));
  const token = await getServiceToken();
  const principal = await createKeycloakAuth()(`Bearer ${token}`);
  const roles = ['ilm-submit', 'ilm-read', 'ilm-audit-read'].filter(role => principal.roles.has(role));
  console.log(JSON.stringify({ token_obtained: true, signature_issuer_audience_valid: true, roles }));
  if (roles.length !== 3) { console.error('The pilot service account is missing one or more ILM client roles.'); process.exitCode = 1; }
} catch (error) {
  console.error(error instanceof TypeError ? 'Configure KEYCLOAK_ISSUER as a valid realm URL in .env.local.' : error.message);
  process.exitCode = 1;
}
