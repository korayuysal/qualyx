import crypto from 'node:crypto';
import http from 'node:http';

/**
 * A stand-in OpenID Connect provider on localhost for the SSO tests: discovery, authorize (no login screen: it signs
 * in whoever a test chose with POST /__next-user), token with PKCE, JWKS and userinfo. Tokens are RS256-signed.
 */
export const OIDC_PORT = 3199;
export const OIDC_ISSUER = `http://127.0.0.1:${OIDC_PORT}`;
export const OIDC_CLIENT_ID = 'qualyx-e2e';
export const OIDC_CLIENT_SECRET = 'qualyx-e2e-secret';

type Claims = { sub: string; email?: string; email_verified?: boolean; name?: string };
/** emailOnlyInUserinfo: leave email out of the ID token, as some providers do. */
type NextUser = Claims & { emailOnlyInUserinfo?: boolean };

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

export function startOidcProvider(): Promise<http.Server> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = 'e2e-key';
  let nextUser: NextUser | null = null;
  const codes = new Map<string, { claims: NextUser; nonce?: string; challenge?: string; redirectUri: string }>();
  const accessTokens = new Map<string, NextUser>();

  function idToken({ emailOnlyInUserinfo, ...all }: NextUser, nonce?: string) {
    const claims: Claims = emailOnlyInUserinfo ? { sub: all.sub, name: all.name } : all;
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
    const payload = b64url(
      JSON.stringify({ ...claims, iss: OIDC_ISSUER, aud: OIDC_CLIENT_ID, iat: now, exp: now + 300, ...(nonce ? { nonce } : {}) }),
    );
    const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey);
    return `${header}.${payload}.${b64url(signature)}`;
  }

  function send(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  async function readBody(req: http.IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString();
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', OIDC_ISSUER);
    try {
      if (url.pathname === '/.well-known/openid-configuration') {
        return send(res, 200, {
          issuer: OIDC_ISSUER,
          authorization_endpoint: `${OIDC_ISSUER}/authorize`,
          token_endpoint: `${OIDC_ISSUER}/token`,
          userinfo_endpoint: `${OIDC_ISSUER}/userinfo`,
          jwks_uri: `${OIDC_ISSUER}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
          scopes_supported: ['openid', 'email', 'profile'],
        });
      }
      if (url.pathname === '/jwks') {
        return send(res, 200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] });
      }
      if (url.pathname === '/__next-user' && req.method === 'POST') {
        nextUser = JSON.parse(await readBody(req)) as NextUser;
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/authorize') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        if (url.searchParams.get('client_id') !== OIDC_CLIENT_ID || !nextUser) return send(res, 400, { error: 'invalid_request' });
        // Strict like a real provider: the app must send PKCE, state and nonce.
        for (const name of ['code_challenge', 'state', 'nonce']) {
          if (!url.searchParams.get(name)) return send(res, 400, { error: 'invalid_request', error_description: `${name} missing` });
        }
        if (url.searchParams.get('code_challenge_method') !== 'S256') return send(res, 400, { error: 'invalid_request' });
        const code = crypto.randomBytes(16).toString('hex');
        codes.set(code, {
          claims: nextUser,
          nonce: url.searchParams.get('nonce') ?? undefined,
          challenge: url.searchParams.get('code_challenge') ?? undefined,
          redirectUri,
        });
        const back = new URL(redirectUri);
        back.searchParams.set('code', code);
        const state = url.searchParams.get('state');
        if (state) back.searchParams.set('state', state);
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req));
        const basic = req.headers.authorization?.startsWith('Basic ')
          ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':').map(decodeURIComponent)
          : [form.get('client_id'), form.get('client_secret')];
        if (basic[0] !== OIDC_CLIENT_ID || basic[1] !== OIDC_CLIENT_SECRET) return send(res, 401, { error: 'invalid_client' });
        const grant = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        if (!grant || grant.redirectUri !== form.get('redirect_uri')) return send(res, 400, { error: 'invalid_grant' });
        const verifier = form.get('code_verifier') ?? '';
        if (b64url(crypto.createHash('sha256').update(verifier).digest()) !== grant.challenge) {
          return send(res, 400, { error: 'invalid_grant' });
        }
        const accessToken = crypto.randomBytes(16).toString('hex');
        accessTokens.set(accessToken, grant.claims);
        return send(res, 200, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 300,
          scope: 'openid email profile',
          id_token: idToken(grant.claims, grant.nonce),
        });
      }
      if (url.pathname === '/userinfo') {
        const claims = accessTokens.get(req.headers.authorization?.replace(/^Bearer /, '') ?? '');
        if (!claims) return send(res, 401, { error: 'invalid_token' });
        const { emailOnlyInUserinfo: _, ...userinfo } = claims as NextUser;
        return send(res, 200, userinfo);
      }
      send(res, 404, { error: 'not_found' });
    } catch (err) {
      console.error('[oidc stand-in]', err); // the details stay in the test log, not the response
      send(res, 500, { error: 'server_error' });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(OIDC_PORT, '127.0.0.1', () => resolve(server));
  });
}

/** Choose who the provider signs in next. */
export async function nextSsoUser(claims: NextUser) {
  const res = await fetch(`${OIDC_ISSUER}/__next-user`, { method: 'POST', body: JSON.stringify(claims) });
  if (!res.ok) throw new Error(`could not set the SSO user: ${res.status}`);
}
