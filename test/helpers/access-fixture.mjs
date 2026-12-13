// Synthetic Access issuer, RSA key and JWTs. Never reads production credentials.
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

export async function createAccessFixture() {
  const issuer = `https://test-${crypto.randomUUID()}.cloudflareaccess.com`;
  const audience = 'a'.repeat(64);
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwks = {
    keys: [
      {
        ...(await exportJWK(publicKey)),
        kid: 'test-key',
        alg: 'RS256',
        use: 'sig',
      },
    ],
  };
  async function sign(overrides = {}, header = {}) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      aud: [audience],
      sub: 'test-operator',
      type: 'app',
      email: 'operator@example.invalid',
      iat: now,
      nbf: now,
      exp: now + 3600,
      ...overrides,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key', ...header })
      .sign(privateKey);
  }
  const token = await sign();
  return {
    issuer,
    audience,
    jwks,
    token,
    sign,
    env: { ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience },
    certsUrl: `${issuer}/cdn-cgi/access/certs`,
  };
}
