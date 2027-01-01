import { describe, expect, it } from 'vitest';
import {
  API_KEY_PREFIX,
  generateApiKey,
  hashPassword,
  SecretBox,
  secretHint,
  sha256Hex,
  verifyPassword,
} from '../server/crypto.js';
import { orderCandidates, weightedPermutation, type RouteCandidate } from '../server/gateway/router.js';

describe('SecretBox', () => {
  it('encrypts and decrypts values and detects tampering', () => {
    const box = new SecretBox(Buffer.alloc(32, 7));
    const encrypted = box.encrypt('sk-super-secret-value');
    expect(encrypted).toMatch(/^v1\./);
    expect(encrypted).not.toContain('super-secret');
    expect(box.decrypt(encrypted)).toBe('sk-super-secret-value');

    const parts = encrypted.split('.');
    parts[3] = `${parts[3].slice(0, -2)}xx`;
    expect(() => box.decrypt(parts.join('.'))).toThrow();

    const other = new SecretBox(Buffer.alloc(32, 8));
    expect(() => other.decrypt(encrypted)).toThrow();
  });
});

describe('password hashing & API key helpers', () => {
  it('verifies only the correct password', () => {
    const hash = hashPassword('admin123');
    expect(hash).toMatch(/^scrypt\$/);
    expect(verifyPassword('admin123', hash)).toBe(true);
    expect(verifyPassword('wrong', hash)).toBe(false);
    expect(verifyPassword('admin123', 'garbage')).toBe(false);
  });

  it('generates opaque gateway keys with stable hashes and hints', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.key.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(a.key).not.toBe(b.key);
    expect(a.hash).toBe(sha256Hex(a.key));
    expect(a.key).not.toContain(a.hash);
    expect(a.prefix.endsWith('…')).toBe(true);
    expect(secretHint('sk-secret-abcd')).toBe('••••abcd');
  });
});

function candidate(
  id: string,
  priority: number,
  weight: number,
  options: { coolingDown?: boolean; cooldownUntil?: number; createdAt?: number } = {},
): RouteCandidate {
  return {
    route: {
      id,
      model_id: 'm1',
      provider_id: `p-${id}`,
      upstream_model: `up-${id}`,
      priority,
      weight,
      enabled: 1,
      created_at: options.createdAt ?? 1,
      updated_at: 1,
    },
    provider: {
      id: `p-${id}`,
      name: `provider-${id}`,
      type: 'openai',
      base_url: 'http://example.test/v1',
      api_key: null,
      extra_headers: null,
      api_key_enc: null,
      api_key_hint: null,
      extra_headers_enc: null,
      timeout_ms: 1000,
      enabled: 1,
      created_at: 1,
      updated_at: 1,
    },
    coolingDown: options.coolingDown ?? false,
    cooldownUntil: options.cooldownUntil ?? 0,
  };
}

const ids = (list: RouteCandidate[]): string[] => list.map((item) => item.route.id);

describe('weightedPermutation', () => {
  it('returns every item once and respects weights', () => {
    // rng 0.1 -> ticket 0.4 -> picks a (weight 1) first
    const low = weightedPermutation(
      [candidate('a', 1, 1), candidate('b', 1, 3)],
      (c) => c.route.weight,
      () => 0.1,
    );
    expect(low.map((c) => c.route.id)).toEqual(['a', 'b']);
    // rng 0.9 -> ticket 3.6 -> picks b (weight 3) first
    const high = weightedPermutation(
      [candidate('a', 1, 1), candidate('b', 1, 3)],
      (c) => c.route.weight,
      () => 0.9,
    );
    expect(high.map((c) => c.route.id)).toEqual(['b', 'a']);
  });
});

describe('orderCandidates', () => {
  it('priority strategy: lower priority first, weighted tie-break inside a tier', () => {
    const a = candidate('a', 1, 1);
    const b = candidate('b', 1, 3);
    const c = candidate('c', 2, 100);
    const order = orderCandidates([c, a, b], 'priority', 0, () => 0.9);
    expect(ids(order)).toEqual(['b', 'a', 'c']);
  });

  it('skips cooling routes when a healthy route exists', () => {
    const cooling = candidate('a', 1, 10, { coolingDown: true, cooldownUntil: Date.now() + 10_000 });
    const healthy = candidate('b', 5, 1);
    const order = orderCandidates([cooling, healthy], 'priority');
    expect(ids(order)).toEqual(['b', 'a']);
  });

  it('fails open when every route is cooling, soonest recovery first', () => {
    const a = candidate('a', 1, 1, { coolingDown: true, cooldownUntil: 20_000 });
    const b = candidate('b', 2, 1, { coolingDown: true, cooldownUntil: 10_000 });
    const order = orderCandidates([a, b], 'priority');
    expect(ids(order)).toEqual(['b', 'a']);
  });

  it('weighted strategy spreads across all priorities using weights', () => {
    const a = candidate('a', 1, 99);
    const b = candidate('b', 9, 1);
    const order = orderCandidates([a, b], 'weighted', 0, () => 0.995);
    expect(ids(order)).toEqual(['b', 'a']);
  });

  it('round robin rotates deterministically by priority and creation order', () => {
    const a = candidate('a', 1, 1, { createdAt: 1 });
    const b = candidate('b', 2, 1, { createdAt: 2 });
    const c = candidate('c', 3, 1, { createdAt: 3 });
    expect(ids(orderCandidates([c, a, b], 'round_robin', 0))).toEqual(['a', 'b', 'c']);
    expect(ids(orderCandidates([c, a, b], 'round_robin', 1))).toEqual(['b', 'c', 'a']);
    expect(ids(orderCandidates([c, a, b], 'round_robin', 2))).toEqual(['c', 'a', 'b']);
    expect(ids(orderCandidates([c, a, b], 'round_robin', 3))).toEqual(['a', 'b', 'c']);
  });
});
