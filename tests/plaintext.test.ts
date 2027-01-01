import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppInstance } from '../server/app.js';
import { SecretBox } from '../server/crypto.js';
import { Store } from '../server/db.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `prism-${label}-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('database without encryption (plain-text provider secrets)', () => {
  it('fresh installs never create master.key and store keys/headers in plain columns', async () => {
    const dataDir = tempDir('plain-fresh');
    const instance: AppInstance = createApp({ dataDir, adminPassword: 'admin123', breakerCooldownMs: 1000 });
    cleanups.push(() => instance.close());

    expect(fs.existsSync(path.join(dataDir, 'master.key'))).toBe(false);

    const login = instance.app;
    const server = login.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    cleanups.push(() => server.close());

    const lr = await fetch(`${base}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    const cookie = (lr.headers.get('set-cookie') ?? '').split(';')[0];

    const pr = await fetch(`${base}/api/admin/providers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'PlainProvider',
        type: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-plaintext-upstream-key-12345',
        extraHeaders: { 'X-Custom': 'hello-world' },
      }),
    });
    expect(pr.status).toBe(201);

    const row = instance.store.get<{ api_key: string; extra_headers: string; api_key_enc: string | null }>(
      'SELECT api_key, extra_headers, api_key_enc FROM providers WHERE name = ?',
      'PlainProvider',
    );
    expect(row?.api_key).toBe('sk-plaintext-upstream-key-12345');
    expect(JSON.parse(row?.extra_headers ?? '{}')).toEqual({ 'x-custom': 'hello-world' });
    expect(row?.api_key_enc).toBeNull();
    expect(fs.existsSync(path.join(dataDir, 'master.key'))).toBe(false);
  });

  it('auto-migrates legacy encrypted rows into plain columns on startup', () => {
    const dataDir = tempDir('legacy-enc');
    // Simulate an older installation that wrote encrypted rows with a master.key file.
    const store = new Store(path.join(dataDir, 'gateway.db'));
    const legacyBox = SecretBox.load(dataDir);
    store.run(
      `INSERT INTO providers (id, name, type, base_url, api_key_enc, api_key_hint, extra_headers_enc, timeout_ms, enabled, created_at, updated_at)
       VALUES ('legacy-1', 'LegacyEnc', 'openai', 'https://legacy.test/v1', ?, '••••abcd', ?, 60000, 1, 1, 1)`,
      legacyBox.encrypt('sk-legacy-secret-abcd'),
      legacyBox.encrypt(JSON.stringify({ 'X-Legacy': 'yes' })),
    );
    store.close();

    const instance = createApp({ dataDir, adminPassword: 'admin123' });
    cleanups.push(() => instance.close());

    const row = instance.store.get<{ api_key: string; extra_headers: string; api_key_enc: string | null; extra_headers_enc: string | null }>(
      'SELECT api_key, extra_headers, api_key_enc, extra_headers_enc FROM providers WHERE id = ?',
      'legacy-1',
    );
    expect(row?.api_key).toBe('sk-legacy-secret-abcd');
    expect(JSON.parse(row?.extra_headers ?? '{}')).toEqual({ 'X-Legacy': 'yes' });
    expect(row?.api_key_enc).toBeNull();
    expect(row?.extra_headers_enc).toBeNull();
  });
});
