const encoder = new TextEncoder();

/**
 * Constant-time string comparison using SHA-256 digests so neither string
 * content nor string length leaks via timing.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  if (typeof (crypto.subtle as any).timingSafeEqual === 'function') {
    return (crypto.subtle as any).timingSafeEqual(digestA, digestB);
  }
  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  if (bytesA.byteLength !== bytesB.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.byteLength; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

/**
 * Fail-closed secret verification. Returns false if either provided or
 * expected secret is missing or empty.
 */
export async function verifySecret(provided: unknown, expected: unknown): Promise<boolean> {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  if (typeof expected !== 'string' || expected.length === 0) return false;
  return timingSafeEqualStrings(provided, expected);
}

export function extractApiKey(request: Request, url?: URL): string | null {
  const headerKey = request.headers.get('X-API-Key');
  if (headerKey) return headerKey;
  const parsedUrl = url ?? new URL(request.url);
  return parsedUrl.searchParams.get('api_key');
}

export function isLocalOrigin(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host === 'internal.local' ||
    host.endsWith('.localhost')
  );
}

export function hasSameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get('Origin');
  if (origin) {
    return origin === url.origin;
  }
  const secFetchSite = request.headers.get('Sec-Fetch-Site');
  if (secFetchSite === 'same-origin' || secFetchSite === 'none') {
    return true;
  }
  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      return new URL(referer).origin === url.origin;
    } catch {
      return false;
    }
  }
  return false;
}

interface AccessEnv {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_MIN_REFRESH_MS = 60 * 1000;
let jwks = new Map<string, JsonWebKey>();
let jwksFetchedAt = 0;

async function getAccessKey(teamDomain: string, kid: string, fetchImpl: typeof fetch): Promise<JsonWebKey | undefined> {
  const age = Date.now() - jwksFetchedAt;
  // Unknown key ids may trigger a refresh (key rotation), but at most once a minute.
  if (age > JWKS_TTL_MS || (!jwks.has(kid) && age > JWKS_MIN_REFRESH_MS)) {
    try {
      const response = await fetchImpl(`https://${teamDomain}/cdn-cgi/access/certs`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { keys } = await response.json() as { keys: Array<JsonWebKey & { kid: string }> };
      jwks = new Map(keys.map((key) => [key.kid, key]));
      jwksFetchedAt = Date.now();
    } catch (error) {
      console.error('Unable to refresh Cloudflare Access keys:', error);
    }
  }
  return jwks.get(kid);
}

async function isValidAccessJwt(token: string, env: AccessEnv, fetchImpl: typeof fetch): Promise<boolean> {
  const { ACCESS_TEAM_DOMAIN: teamDomain, ACCESS_AUD: aud } = env;
  if (!teamDomain || !aud) return false;
  try {
    const [rawHeader, rawPayload, rawSignature] = token.split('.');
    const decode = (part: string) => Uint8Array.from(
      atob(part.replace(/-/g, '+').replace(/_/g, '/')),
      (char) => char.charCodeAt(0),
    );
    const parse = (part: string) => JSON.parse(new TextDecoder().decode(decode(part)));
    const header = parse(rawHeader);
    const payload = parse(rawPayload);
    const now = Date.now() / 1000;
    if (
      header.alg !== 'RS256' ||
      payload.iss !== `https://${teamDomain}` ||
      ![payload.aud].flat().includes(aud) ||
      !(payload.exp > now) ||
      payload.nbf > now + 60
    ) return false;

    const jwk = await getAccessKey(teamDomain, header.kid, fetchImpl);
    if (!jwk) return false;
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', jwk, algorithm, false, ['verify']);
    return await crypto.subtle.verify(algorithm, key, decode(rawSignature), encoder.encode(`${rawHeader}.${rawPayload}`));
  } catch {
    return false;
  }
}

/**
 * Returns the request's verified Cloudflare Access token, or null.
 * Access only fronts /admin*, so /api/* requests can carry anything: the
 * signature must be checked here rather than trusting a header or cookie.
 */
export async function getVerifiedAccessJwt(
  request: Request,
  env: AccessEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const cookies = request.headers.get('Cookie') ?? '';
  const candidates = [
    request.headers.get('Cf-Access-Jwt-Assertion'),
    ...['CF_Authorization', '__admin_session'].map(
      (name) => new RegExp(`(?:^|;\\s*)${name}=([^;\\s]+)`).exec(cookies)?.[1],
    ),
  ];
  for (const token of candidates) {
    if (token && await isValidAccessJwt(token, env, fetchImpl)) return token;
  }
  return null;
}

export function isProtectedAdminRoute(pathname: string, method: string): boolean {
  const upperMethod = method.toUpperCase();
  const isMutation = upperMethod !== 'GET' && upperMethod !== 'HEAD' && upperMethod !== 'OPTIONS';

  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    return true;
  }
  if (pathname === '/api/admin-posts' || pathname.startsWith('/api/admin/')) {
    return true;
  }
  if (pathname === '/api/crawl-accounts') {
    return true;
  }
  if (pathname === '/api/storage-stats' && isMutation) {
    return true;
  }
  if ((pathname === '/api/images' || pathname.startsWith('/api/images/')) && isMutation) {
    return true;
  }
  return false;
}
