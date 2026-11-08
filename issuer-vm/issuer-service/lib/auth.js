import crypto from 'crypto';
import fetch from 'node-fetch';

const ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || 'ssi-3vm-secure-admin-token-secret-2026-production';
const AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID;
const AZURE_TENANT_ID = process.env.AZURE_TENANT_ID;

// In-memory cache for Microsoft Entra ID public JWKS keys
let jwksCache = { keys: [], fetchedAt: 0 };

/**
 * Signs an administrative session JWT using native HMAC-SHA256.
 */
export function signAdminToken(payload, expiresInSeconds = 7200) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const fullPayload = {
    ...payload,
    iat: now,
    exp: now + expiresInSeconds,
    role: payload.role || 'admin',
  };

  const headerB64 = Buffer.from(JSON.stringify(header)).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', ADMIN_JWT_SECRET)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');

  return `${headerB64}.${payloadB64}.${signature}`;
}

/**
 * Cryptographically verifies an administrative session JWT.
 */
export function verifyAdminToken(token) {
  if (!token || typeof token !== 'string') {
    throw new Error('Token is missing or not a string');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT structure');
  }

  const [headerB64, payloadB64, signature] = parts;

  // Compute expected HMAC signature
  const expectedSig = crypto
    .createHmac('sha256', ADMIN_JWT_SECRET)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expectedSig);

  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new Error('Invalid token signature');
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (e) {
    throw new Error('Failed to parse token payload');
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < now) {
    throw new Error('Token has expired');
  }

  if (payload.role !== 'admin') {
    throw new Error('Insufficient permissions: Admin role required');
  }

  return payload;
}

/**
 * Express Middleware to protect administrative endpoints.
 */
export function requireAdminAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: 'Unauthorized: Missing or malformed Bearer token.',
      code: 'AUTH_TOKEN_MISSING'
    });
  }

  const token = authHeader.substring(7).trim();
  try {
    const decoded = verifyAdminToken(token);
    req.user = decoded;
    next();
  } catch (err) {
    const isForbidden = err.message.includes('Insufficient permissions');
    return res.status(isForbidden ? 403 : 401).json({
      error: `Authentication failed: ${err.message}`,
      code: isForbidden ? 'FORBIDDEN' : 'INVALID_TOKEN'
    });
  }
}

/**
 * Fetches Microsoft Entra ID public keys from Microsoft JWKS endpoint.
 */
async function getMicrosoftJwks(tenantId = 'common') {
  const now = Date.now();
  // Cache for 1 hour
  if (jwksCache.keys.length > 0 && now - jwksCache.fetchedAt < 3600000) {
    return jwksCache.keys;
  }

  const jwksUrl = `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`;
  const resp = await fetch(jwksUrl);
  if (!resp.ok) {
    throw new Error(`Failed to fetch Microsoft JWKS: HTTP ${resp.status}`);
  }
  const data = await resp.json();
  jwksCache = { keys: data.keys || [], fetchedAt: now };
  return jwksCache.keys;
}

/**
 * Validates real Microsoft Entra ID (Azure AD) OIDC idToken.
 */
export async function verifyMicrosoftEntraIdToken(idToken, expectedTenantId = AZURE_TENANT_ID, expectedClientId = AZURE_CLIENT_ID) {
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('Missing Microsoft Entra ID idToken');
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed idToken');
  }

  let header, payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch (e) {
    throw new Error('Cannot decode idToken header/payload');
  }

  if (header.alg !== 'RS256') {
    throw new Error(`Unsupported idToken algorithm: ${header.alg}. Expected RS256.`);
  }

  const keys = await getMicrosoftJwks(expectedTenantId || 'common');
  const matchingKey = keys.find(k => k.kid === header.kid);
  if (!matchingKey) {
    throw new Error(`Matching Microsoft signing key not found for kid: ${header.kid}`);
  }

  let publicKey;
  if (matchingKey.n && matchingKey.e) {
    publicKey = crypto.createPublicKey({
      key: {
        kty: 'RSA',
        n: matchingKey.n,
        e: matchingKey.e
      },
      format: 'jwk'
    });
  } else if (matchingKey.x5c && matchingKey.x5c.length > 0) {
    const cert = `-----BEGIN CERTIFICATE-----\n${matchingKey.x5c[0]}\n-----END CERTIFICATE-----`;
    publicKey = crypto.createPublicKey(cert);
  } else {
    throw new Error('Unable to construct RSA public key from JWKS entry');
  }

  // Cryptographically verify RS256 signature
  const signingInput = `${parts[0]}.${parts[1]}`;
  const signatureBuf = Buffer.from(parts[2], 'base64url');
  const isValidSig = crypto.verify('RSA-SHA256', Buffer.from(signingInput), publicKey, signatureBuf);

  if (!isValidSig) {
    throw new Error('Invalid Microsoft Entra ID cryptographic signature');
  }

  // Check claims
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < now) {
    throw new Error('Microsoft Entra ID token has expired');
  }
  if (payload.nbf && payload.nbf > now + 60) {
    throw new Error('Microsoft Entra ID token not active yet');
  }

  if (expectedClientId && payload.aud !== expectedClientId) {
    throw new Error(`Audience mismatch: expected ${expectedClientId}, got ${payload.aud}`);
  }

  if (expectedTenantId && expectedTenantId !== 'common') {
    if (payload.tid && payload.tid !== expectedTenantId) {
      throw new Error(`Tenant mismatch: expected ${expectedTenantId}, got ${payload.tid}`);
    }
  }

  return {
    verified: true,
    email: payload.preferred_username || payload.upn || payload.email,
    tid: payload.tid,
    sub: payload.sub,
    name: payload.name,
    oidcClaims: payload
  };
}

/**
 * Validates local admin credentials when Azure AD credentials are not provisioned in development.
 */
export function verifyLocalAdminCredentials(email, password) {
  const configuredEmail = (process.env.ADMIN_EMAIL || 'admin@mit.edu').toLowerCase().trim();
  const configuredPassword = process.env.ADMIN_PASSWORD || 'Admin@Secure2026!';

  if (!email || !password) return false;

  const emailMatch = email.toLowerCase().trim() === configuredEmail;
  if (!emailMatch) return false;

  const passBuf = Buffer.from(password);
  const confBuf = Buffer.from(configuredPassword);

  if (passBuf.length !== confBuf.length) return false;
  return crypto.timingSafeEqual(passBuf, confBuf);
}
