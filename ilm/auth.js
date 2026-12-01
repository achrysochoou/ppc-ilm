import { createPublicKey, verify } from 'node:crypto';

export class AuthenticationError extends Error {}
export class IdentityProviderError extends Error {}
export class TokenRequestError extends Error {
  constructor(code, detail, status) {
    super('Could not obtain a Keycloak service token: ' + detail);
    this.name = 'TokenRequestError'; this.code = code; this.status = status;
  }
}

async function boundedJson(response) {
  const chunks = []; let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 262144) throw new Error('Identity provider response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createKeycloakAuth({ issuer = process.env.KEYCLOAK_ISSUER, audience = process.env.ILM_AUDIENCE || 'ilm-api', jwksUrl = process.env.KEYCLOAK_JWKS_URL || (issuer ? `${issuer}/protocol/openid-connect/certs` : undefined), fetcher = fetch, now = () => Date.now(), cacheMs = 300000 } = {}) {
  if (!issuer || !audience || !jwksUrl) throw new Error('KEYCLOAK_ISSUER and ILM_AUDIENCE must be configured');
  for (const endpoint of [issuer, jwksUrl]) {
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error('Invalid Keycloak endpoint configuration');
  }
  let keys = [], expiresAt = 0, pending, lastRefresh = -Infinity;
  async function refresh() {
    if (pending) return pending;
    pending = (async () => {
      lastRefresh = now();
      try {
        const response = await fetcher(jwksUrl, { signal: AbortSignal.timeout(5000), redirect: 'error' });
        if (!response.ok) throw new Error();
        const body = await boundedJson(response);
        if (!Array.isArray(body.keys) || body.keys.length > 100) throw new Error();
        const next = body.keys.filter(k => k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256') && (!k.key_ops || k.key_ops.includes('verify'))).map(k => ({ kid: k.kid, key: createPublicKey({ key: k, format: 'jwk' }) }));
        if (!next.length) throw new Error();
        keys = next; expiresAt = now() + cacheMs;
      } catch { throw new IdentityProviderError('Identity provider unavailable'); }
    })();
    try { await pending; } finally { pending = undefined; }
  }
  return async function authenticate(header) {
    if (typeof header !== 'string' || !/^Bearer [A-Za-z0-9_.-]+$/i.test(header) || header.length > 16384) throw new AuthenticationError('Invalid bearer token');
    const token = header.slice(7), parts = token.split('.');
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) throw new AuthenticationError('Invalid bearer token');
    let protectedHeader, claims;
    try {
      protectedHeader = JSON.parse(Buffer.from(parts[0], 'base64url'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
    } catch { throw new AuthenticationError('Invalid bearer token'); }
    if (!protectedHeader || protectedHeader.alg !== 'RS256' || typeof protectedHeader.kid !== 'string' || protectedHeader.crit !== undefined || !claims || typeof claims !== 'object' || Array.isArray(claims)) throw new AuthenticationError('Invalid bearer token');
    if (now() >= expiresAt) {
      if (now() - lastRefresh < 1000 && !pending) throw new IdentityProviderError('Identity provider unavailable');
      await refresh();
    }
    let key = keys.find(k => k.kid === protectedHeader.kid);
    // Refresh once for a new signing key, rate-limited against random-kid floods.
    if (!key && now() - lastRefresh >= 1000) { await refresh(); key = keys.find(k => k.kid === protectedHeader.kid); }
    if (!key || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key.key, Buffer.from(parts[2], 'base64url'))) throw new AuthenticationError('Invalid bearer token');
    const seconds = now() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== issuer || !audiences.includes(audience) || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= seconds || typeof claims.sub !== 'string' || !claims.sub || (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || claims.nbf > seconds)) || (claims.iat !== undefined && (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat > seconds))) throw new AuthenticationError('Invalid bearer token');
    const roles = claims.resource_access?.[audience]?.roles;
    return { roles: new Set(Array.isArray(roles) ? roles.filter(r => typeof r === 'string') : []) };
  };
}

export async function getServiceToken({ issuer = process.env.KEYCLOAK_ISSUER, clientId = process.env.ILM_PILOT_CLIENT_ID || 'ilm-pilot', clientSecret = process.env.ILM_PILOT_CLIENT_SECRET, fetcher = fetch } = {}) {
  if (!issuer || !clientSecret) throw new Error('Configure KEYCLOAK_ISSUER and ILM_PILOT_CLIENT_SECRET; start Keycloak before running the pilot');
  try {
    const url = new URL(issuer);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || issuer.endsWith('/')) throw new Error();
  } catch { throw new TokenRequestError('KEYCLOAK_CONFIG', 'KEYCLOAK_ISSUER must be an HTTP(S) realm URL without credentials, query parameters or a trailing slash.'); }
  try {
    const response = await fetcher(`${issuer}/protocol/openid-connect/token`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret })
    });
    let body;
    try { body = await boundedJson(response); } catch {}
    if (!response.ok) {
      const allowed = new Set(['invalid_client', 'unauthorized_client', 'invalid_grant', 'invalid_request', 'invalid_scope', 'server_error', 'temporarily_unavailable']);
      const oauth = allowed.has(body?.error) ? body.error : undefined;
      const hint = response.status === 404 ? 'Check the published Keycloak port and that realm ppc-pilot was imported.' :
        oauth === 'invalid_client' || response.status === 401 ? 'Check ILM_PILOT_CLIENT_ID and that ILM_PILOT_CLIENT_SECRET matches the existing Keycloak client. Re-running setup-env does not update an already imported realm.' :
        oauth === 'unauthorized_client' ? 'Enable client authentication and service accounts for ilm-pilot (client_credentials).' :
        'Check Keycloak readiness, the realm configuration and any proxy or HTTPS requirements.';
      throw new TokenRequestError(oauth || 'KEYCLOAK_HTTP_ERROR', `HTTP ${response.status}${oauth ? ' (' + oauth + ')' : ''}. ${hint}`, response.status);
    }
    if (!body || typeof body.access_token !== 'string' || body.token_type?.toLowerCase() !== 'bearer') throw new TokenRequestError('KEYCLOAK_INVALID_RESPONSE', 'HTTP 200 without a valid bearer access token. Check that the URL points to Keycloak, not another application.', 200);
    return body.access_token;
  } catch (error) {
    if (error instanceof TokenRequestError) throw error;
    const safeCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);
    const code = error.name === 'TimeoutError' ? 'ETIMEDOUT' : safeCodes.has(error.cause?.code) ? error.cause.code : 'KEYCLOAK_NETWORK_ERROR';
    throw new TokenRequestError(code, `${code}. Check KEYCLOAK_ISSUER, DNS/TLS and the published Keycloak port. Host-run npm commands must use the host URL, not Docker's keycloak service name.`);
  }
}
