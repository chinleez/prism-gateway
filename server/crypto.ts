import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** AES-256-GCM encryption for upstream provider secrets stored in SQLite. */
export class SecretBox {
  private readonly key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('SecretBox requires a 32-byte key');
    this.key = key;
  }

  static load(dataDir: string, explicitKey?: string): SecretBox {
    if (explicitKey && explicitKey.length > 0) {
      return new SecretBox(scryptSync(explicitKey, 'prism-gateway:master:v1', 32));
    }

    fs.mkdirSync(dataDir, { recursive: true });
    const keyPath = path.join(dataDir, 'master.key');
    let hex: string;
    if (fs.existsSync(keyPath)) {
      hex = fs.readFileSync(keyPath, 'utf8').trim();
      if (!/^[0-9a-f]{64}$/i.test(hex)) {
        throw new Error(`Invalid master key file: ${keyPath}`);
      }
    } else {
      hex = randomBytes(32).toString('hex');
      fs.writeFileSync(keyPath, `${hex}\n`, { mode: 0o600 });
    }
    return new SecretBox(Buffer.from(hex, 'hex'));
  }

  /** Loads an existing master key without ever creating one (used only to migrate legacy ciphertext). */
  static loadExisting(dataDir: string, explicitKey?: string): SecretBox | null {
    if (explicitKey && explicitKey.length > 0) {
      return new SecretBox(scryptSync(explicitKey, 'prism-gateway:master:v1', 32));
    }
    const keyPath = path.join(dataDir, 'master.key');
    if (!fs.existsSync(keyPath)) return null;
    try {
      const hex = fs.readFileSync(keyPath, 'utf8').trim();
      if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
      return new SecretBox(Buffer.from(hex, 'hex'));
    } catch {
      return null;
    }
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
  }

  decrypt(payload: string): string {
    const parts = payload.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new Error('Unsupported ciphertext format');
    }
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
}

const SCRYPT_KEYLEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'base64url');
    const expected = Buffer.from(parts[2], 'base64url');
    const actual = scryptSync(password, salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export const API_KEY_PREFIX = 'sk-prism-';

export function generateApiKey(): { key: string; hash: string; prefix: string } {
  const key = `${API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return {
    key,
    hash: sha256Hex(key),
    prefix: `${key.slice(0, 15)}…`,
  };
}

/** Returns a short unmistakeable hint (last 4 chars) for a stored secret. */
export function secretHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}
