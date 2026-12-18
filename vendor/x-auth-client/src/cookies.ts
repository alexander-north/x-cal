const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const transactionCookie = "__Host-x-auth-transaction";
export const sessionCookie = "__Host-x-auth-session";

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid base64url");
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
  if (encode(bytes) !== value) throw new Error("Invalid base64url");
  return bytes;
}

export function readCookie(request: Request, name: string): string | undefined {
  const values = request.headers
    .get("cookie")
    ?.split(";")
    .map((field) => field.trim())
    .filter((field) => field.startsWith(name + "="));
  return values?.length === 1 ? values[0].slice(name.length + 1) : undefined;
}

export function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function createCookieCodec(secret: string, audience: string[]) {
  let rawKey: Uint8Array<ArrayBuffer>;
  try {
    rawKey = decode(secret);
    if (rawKey.length !== 32) throw new Error("Invalid key length");
  } catch {
    throw new Error("SESSION_SECRET must be a base64url-encoded 32-byte key");
  }

  let key: Promise<CryptoKey> | undefined;
  const loadKey = () => (key ??= crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt", "decrypt"]));
  const associatedData = (name: string) => encoder.encode(JSON.stringify(["x-auth", 1, name, ...audience]));

  return {
    async seal(name: string, value: object): Promise<string> {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: associatedData(name) },
        await loadKey(),
        encoder.encode(JSON.stringify(value)),
      );
      return `v1.${encode(iv)}.${encode(new Uint8Array(ciphertext))}`;
    },
    async open(name: string, token: string | undefined): Promise<unknown> {
      if (!token || token.length > 3800) return undefined;
      const parts = token.split(".");
      if (parts.length !== 3 || parts[0] !== "v1") return undefined;

      try {
        const iv = decode(parts[1]);
        if (iv.length !== 12) return undefined;
        const plaintext = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv, additionalData: associatedData(name) },
          await loadKey(),
          decode(parts[2]),
        );
        return JSON.parse(decoder.decode(plaintext));
      } catch {
        return undefined;
      }
    },
  };
}
