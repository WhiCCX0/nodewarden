import assert from 'node:assert/strict';
import test from 'node:test';
import { LIMITS } from '../src/config/limits';
import { handleRequest } from '../src/router';
import { AuthService } from '../src/services/auth';
import { StorageService } from '../src/services/storage';
import type { Env, User } from '../src/types';

function installMemoryCaches(ctx: test.TestContext): void {
  const stores = new Map<string, Map<string, { body: string; headers: [string, string][] }>>();
  const previousCaches = (globalThis as Record<string, unknown>).caches;
  (globalThis as Record<string, unknown>).caches = {
    open: async (name: string) => {
      let store = stores.get(name);
      if (!store) {
        store = new Map();
        stores.set(name, store);
      }
      return {
        match: async (request: Request | string) => {
          const key = typeof request === 'string' ? request : request.url;
          const entry = store.get(key);
          if (!entry) return undefined;
          return new Response(entry.body, { headers: entry.headers });
        },
        put: async (request: Request | string, response: Response) => {
          const key = typeof request === 'string' ? request : request.url;
          const body = await response.clone().text();
          store.set(key, {
            body,
            headers: Array.from(response.headers.entries()),
          });
        },
      };
    },
  };
  ctx.after(() => {
    if (previousCaches === undefined) {
      delete (globalThis as Record<string, unknown>).caches;
    } else {
      (globalThis as Record<string, unknown>).caches = previousCaches;
    }
  });
}

function setupAuthedTestEnv(ctx: test.TestContext, userId: string): Env {
  installMemoryCaches(ctx);
  // Pin clock inside a single fixed rate-limit window to avoid flaky minute rollovers.
  ctx.mock.method(Date, 'now', () => 1_700_000_005_000);

  const user = {
    id: userId,
    email: `${userId}@example.test`,
    status: 'active',
    revisionDate: '2026-01-01T00:00:00.000Z',
  } as User;

  ctx.mock.method(AuthService.prototype, 'verifyAccessTokenWithUser', async () => ({
    payload: { sub: userId, did: 'device-1' },
    user,
  }) as unknown as Awaited<ReturnType<AuthService['verifyAccessTokenWithUser']>>);

  ctx.mock.method(StorageService.prototype, 'getUser', async () => user);
  ctx.mock.method(StorageService.prototype, 'getCipherForUser', async () => null);
  ctx.mock.method(StorageService.prototype, 'getAllFolders', async () => []);
  ctx.mock.method(StorageService.prototype, 'getRevisionDate', async () => '2026-01-01T00:00:01.000Z');
  ctx.mock.method(StorageService.prototype, 'updateRevisionDate', async () => '2026-01-01T00:00:01.000Z');

  return {
    JWT_SECRET: 'test-secret-that-is-definitely-longer-than-32-chars',
    DB: {
      prepare: () => ({
        bind: () => ({
          all: async () => ({ results: [] }),
          first: async () => null,
          run: async () => ({ meta: { changes: 0 } }),
        }),
      }),
    } as unknown as D1Database,
    NOTIFICATIONS_HUB: {
      idFromName: () => 'hub-id',
      get: () => ({
        fetch: async () => new Response(null, { status: 204 }),
      }),
    },
  } as unknown as Env;
}

const CIPHER_ID = '11111111-1111-4111-8111-111111111111';
const ATTACHMENT_ID = '22222222-2222-4222-8222-222222222222';

test('POST /api/ciphers/import enforces bounded import rate limit even with X-NodeWarden-Import: 1', async (ctx) => {
  const env = setupAuthedTestEnv(ctx, 'user-import-ciphers');
  const limit = LIMITS.rateLimit.importRequestsPerMinute;

  for (let i = 1; i <= limit; i++) {
    const req = new Request('https://vault.example.test/api/ciphers/import', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.10',
        'X-NodeWarden-Import': '1',
      },
      body: JSON.stringify({ ciphers: [], folders: [], folderRelationships: [] }),
    });
    const resp = await handleRequest(req, env);
    assert.equal(resp.status, 200, `expected request ${i}/${limit} to succeed`);
  }

  const blocked = await handleRequest(
    new Request('https://vault.example.test/api/ciphers/import', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.10',
        'X-NodeWarden-Import': '1',
      },
      body: JSON.stringify({ ciphers: [], folders: [], folderRelationships: [] }),
    }),
    env
  );
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('X-RateLimit-Remaining'), '0');
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
});

test('POST /api/ciphers/{id}/attachment/v2 enforces bounded import rate limit with X-NodeWarden-Import: 1', async (ctx) => {
  const env = setupAuthedTestEnv(ctx, 'user-import-attach-v2');
  const limit = LIMITS.rateLimit.importRequestsPerMinute;

  for (let i = 1; i <= limit; i++) {
    const req = new Request(`https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/v2`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.11',
        'X-NodeWarden-Import': '1',
      },
      body: JSON.stringify({ fileName: 'enc-name', key: 'enc-key', fileSize: 16 }),
    });
    const resp = await handleRequest(req, env);
    assert.notEqual(resp.status, 429, `expected request ${i}/${limit} not to be rate-limited`);
  }

  const blocked = await handleRequest(
    new Request(`https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/v2`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.11',
        'X-NodeWarden-Import': '1',
      },
      body: JSON.stringify({ fileName: 'enc-name', key: 'enc-key', fileSize: 16 }),
    }),
    env
  );
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('X-RateLimit-Remaining'), '0');
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
});

test('POST /api/ciphers/{id}/attachment/{id} enforces bounded import rate limit with X-NodeWarden-Import: 1', async (ctx) => {
  const env = setupAuthedTestEnv(ctx, 'user-import-attach-upload');
  const limit = LIMITS.rateLimit.importRequestsPerMinute;

  for (let i = 1; i <= limit; i++) {
    const req = new Request(`https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/${ATTACHMENT_ID}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/octet-stream',
        'CF-Connecting-IP': '198.51.100.12',
        'X-NodeWarden-Import': '1',
      },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    const resp = await handleRequest(req, env);
    assert.notEqual(resp.status, 429, `expected request ${i}/${limit} not to be rate-limited`);
  }

  const blocked = await handleRequest(
    new Request(`https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/${ATTACHMENT_ID}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/octet-stream',
        'CF-Connecting-IP': '198.51.100.12',
        'X-NodeWarden-Import': '1',
      },
      body: new Uint8Array([1, 2, 3, 4]),
    }),
    env
  );
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('X-RateLimit-Remaining'), '0');
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
});

test('import bucket is isolated from standard API bucket and X-NodeWarden-Import does not bypass API limits', async (ctx) => {
  const env = setupAuthedTestEnv(ctx, 'user-bucket-isolation');

  // Exhaust import bucket.
  for (let i = 0; i < LIMITS.rateLimit.importRequestsPerMinute; i++) {
    const resp = await handleRequest(
      new Request('https://vault.example.test/api/ciphers/import', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '198.51.100.13',
        },
        body: JSON.stringify({ ciphers: [], folders: [], folderRelationships: [] }),
      }),
      env
    );
    assert.equal(resp.status, 200);
  }

  // Standard authenticated API route still succeeds using its own bucket.
  const apiResp = await handleRequest(
    new Request('https://vault.example.test/api/accounts/revision-date', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer test-token',
        'CF-Connecting-IP': '198.51.100.13',
        'X-NodeWarden-Import': '1',
      },
    }),
    env
  );
  assert.equal(apiResp.status, 200);

  // Exhaust remaining standard API bucket (even with X-NodeWarden-Import: 1).
  for (let i = 1; i < LIMITS.rateLimit.apiRequestsPerMinute; i++) {
    const resp = await handleRequest(
      new Request('https://vault.example.test/api/accounts/revision-date', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer test-token',
          'CF-Connecting-IP': '198.51.100.13',
          'X-NodeWarden-Import': '1',
        },
      }),
      env
    );
    assert.equal(resp.status, 200);
  }

  const blockedApi = await handleRequest(
    new Request('https://vault.example.test/api/accounts/revision-date', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer test-token',
        'CF-Connecting-IP': '198.51.100.13',
        'X-NodeWarden-Import': '1',
      },
    }),
    env
  );
  assert.equal(blockedApi.status, 429);
});
