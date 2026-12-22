import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleAdminListUsers } from '../src/handlers/admin';
import { handleSync } from '../src/handlers/sync';
import { handleAuthenticatedRoute } from '../src/router-authenticated';
import {
  consumeAccountPasskeyChallenge,
  countAccountPasskeyCredentialsByUserId,
  listAccountPasskeyCredentialsByUserId,
  saveAccountPasskeyChallenge,
  saveAccountPasskeyCredential,
} from '../src/services/storage-account-passkey-repo';
import { ensureStorageSchema } from '../src/services/storage-schema';
import { StorageService } from '../src/services/storage';
import type { AccountPasskeyChallenge, AccountPasskeyCredential, Env, User } from '../src/types';

const INIT_MIGRATION_SQL = readFileSync(join(process.cwd(), 'migrations', '0001_init.sql'), 'utf8');

interface RecordedQuery {
  sql: string;
  method: 'run' | 'first' | 'all';
}

function createSqliteD1Adapter(sqlite: DatabaseSync) {
  const queries: RecordedQuery[] = [];

  const db = {
    prepare(sql: string) {
      let boundValues: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          boundValues = values;
          return stmt;
        },
        async run() {
          queries.push({ sql, method: 'run' });
          const info = sqlite.prepare(sql).run(...(boundValues as any[]));
          return {
            success: true,
            meta: { changes: Number(info.changes || 0) },
          };
        },
        async first<T = unknown>() {
          queries.push({ sql, method: 'first' });
          const row = sqlite.prepare(sql).get(...(boundValues as any[]));
          return (row ?? null) as T | null;
        },
        async all<T = unknown>() {
          queries.push({ sql, method: 'all' });
          const rows = sqlite.prepare(sql).all(...(boundValues as any[]));
          return {
            success: true,
            results: rows as T[],
          };
        },
      };
      return stmt;
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      const results = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },
  } as unknown as D1Database;

  return {
    db,
    queries,
    resetQueries() {
      queries.length = 0;
    },
  };
}

function isDdlOrPragma(sql: string): boolean {
  return /^\s*(CREATE|ALTER|DROP|PRAGMA)\b/i.test(sql);
}

function isUsersQuery(sql: string): boolean {
  return /\bFROM\s+users\b/i.test(sql);
}

function makeUser(overrides: Partial<User> = {}): User {
  const now = '2026-12-22T00:00:00.000Z';
  return {
    id: 'user-1',
    email: 'user-1@example.test',
    name: 'User One',
    masterPasswordHint: null,
    masterPasswordHash: 'hash',
    key: 'enc-key',
    privateKey: null,
    publicKey: null,
    kdfType: 0,
    kdfIterations: 600000,
    kdfMemory: null,
    kdfParallelism: null,
    securityStamp: 'stamp-1',
    role: 'user',
    status: 'active',
    verifyDevices: false,
    totpSecret: null,
    totpRecoveryCode: null,
    yubikeyKey1: null,
    yubikeyKey2: null,
    yubikeyKey3: null,
    yubikeyKey4: null,
    yubikeyKey5: null,
    yubikeyNfc: false,
    apiKey: null,
    userKeyId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function insertUser(sqlite: DatabaseSync, user: User): void {
  sqlite
    .prepare(
      'INSERT INTO users (' +
        'id, email, name, master_password_hint, master_password_hash, key, private_key, public_key, ' +
        'kdf_type, kdf_iterations, kdf_memory, kdf_parallelism, security_stamp, role, status, verify_devices, ' +
        'totp_secret, totp_recovery_code, api_key, user_key_id, created_at, updated_at' +
        ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      user.id,
      user.email,
      user.name,
      user.masterPasswordHint,
      user.masterPasswordHash,
      user.key,
      user.privateKey,
      user.publicKey,
      user.kdfType,
      user.kdfIterations,
      user.kdfMemory,
      user.kdfParallelism,
      user.securityStamp,
      user.role,
      user.status,
      user.verifyDevices ? 1 : 0,
      user.totpSecret,
      user.totpRecoveryCode,
      user.apiKey,
      user.userKeyId,
      user.createdAt,
      user.updatedAt
    );
}

function installInMemoryCaches(ctx: test.TestContext): Map<string, Response> {
  const cache = new Map<string, Response>();
  const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        match: async (request: Request) => cache.get(request.url)?.clone() ?? undefined,
        put: async (request: Request, response: Response) => {
          cache.set(request.url, response.clone());
        },
      },
    },
  });
  ctx.after(() => {
    if (previousCaches) {
      Object.defineProperty(globalThis, 'caches', previousCaches);
    } else {
      Reflect.deleteProperty(globalThis, 'caches');
    }
  });
  return cache;
}

test('cold-start and warm handleSync cache hits with currentUser execute <= 3 D1 queries and 0 DDL/PRAGMA/users queries', async (ctx) => {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  sqlite.exec(INIT_MIGRATION_SQL);

  const user = makeUser({ id: 'sync-user-1', email: 'sync@example.test' });
  insertUser(sqlite, user);
  sqlite
    .prepare('INSERT INTO user_revisions (user_id, revision_date) VALUES (?, ?)')
    .run(user.id, '2026-12-22T01:02:03.000Z');

  const adapter = createSqliteD1Adapter(sqlite);
  const env = { DB: adapter.db } as unknown as Env;
  const cache = installInMemoryCaches(ctx);

  // Prime the sync cache via a full miss first.
  const primeReq = new Request('https://vault.example.test/api/sync?excludeDomains=true&excludeSends=true');
  const primeResp = await handleSync(primeReq, env, user.id, user);
  assert.equal(primeResp.status, 200);
  const primeBody = (await primeResp.json()) as any;
  assert.equal(primeBody.object, 'sync');
  assert.equal(primeBody.profile.id, user.id);
  assert.equal(cache.size, 1);

  // Cold-start cache hit via handleAuthenticatedRoute (forwards currentUser).
  adapter.resetQueries();
  const coldResp = await handleAuthenticatedRoute(
    new Request('https://vault.example.test/api/sync?excludeDomains=true&excludeSends=true'),
    env,
    user.id,
    user,
    '/api/sync',
    'GET'
  );
  assert.ok(coldResp);
  assert.equal(coldResp.status, 200);
  assert.deepEqual(await coldResp.json(), primeBody);

  const coldDdl = adapter.queries.filter((q) => isDdlOrPragma(q.sql));
  const coldUsers = adapter.queries.filter((q) => isUsersQuery(q.sql));
  assert.equal(coldDdl.length, 0, `Expected 0 DDL/PRAGMA queries, saw: ${coldDdl.map((q) => q.sql).join('; ')}`);
  assert.equal(coldUsers.length, 0, `Expected 0 users queries, saw: ${coldUsers.map((q) => q.sql).join('; ')}`);
  assert.ok(
    adapter.queries.length <= 3,
    `Expected <= 3 total D1 queries on cold-start cache hit, got ${adapter.queries.length}: ${adapter.queries.map((q) => q.sql).join('; ')}`
  );

  // Warm-isolate cache hit with currentUser supplied.
  adapter.resetQueries();
  const warmResp = await handleSync(
    new Request('https://vault.example.test/api/sync?excludeDomains=true&excludeSends=true'),
    env,
    user.id,
    user
  );
  assert.equal(warmResp.status, 200);
  assert.deepEqual(await warmResp.json(), primeBody);
  assert.equal(adapter.queries.filter((q) => isDdlOrPragma(q.sql)).length, 0);
  assert.equal(adapter.queries.filter((q) => isUsersQuery(q.sql)).length, 0);
  assert.ok(
    adapter.queries.length <= 3,
    `Expected <= 3 total D1 queries on warm cache hit, got ${adapter.queries.length}`
  );
});

test('handleSync without currentUser or with mismatched currentUser falls back to storage.getUserById and returns 404 when missing', async (ctx) => {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  const adapter = createSqliteD1Adapter(sqlite);
  await ensureStorageSchema(adapter.db);

  const user = makeUser({ id: 'fallback-user', email: 'fallback@example.test' });
  const otherUser = makeUser({ id: 'other-user', email: 'other@example.test' });
  insertUser(sqlite, user);
  sqlite
    .prepare('INSERT INTO user_revisions (user_id, revision_date) VALUES (?, ?)')
    .run(user.id, '2026-12-22T01:02:03.000Z');

  const env = { DB: adapter.db } as unknown as Env;
  installInMemoryCaches(ctx);

  // Without currentUser: existing user succeeds after querying users table.
  adapter.resetQueries();
  const okResp = await handleSync(
    new Request('https://vault.example.test/api/sync?excludeDomains=true&excludeSends=true'),
    env,
    user.id
  );
  assert.equal(okResp.status, 200);
  assert.equal(adapter.queries.filter((q) => isUsersQuery(q.sql)).length, 1);

  // Without currentUser: non-existent user returns 404.
  adapter.resetQueries();
  const missingResp = await handleSync(
    new Request('https://vault.example.test/api/sync?excludeDomains=true&excludeSends=true'),
    env,
    'nonexistent-user'
  );
  assert.equal(missingResp.status, 404);
  assert.equal(adapter.queries.filter((q) => isUsersQuery(q.sql)).length, 1);

  // With mismatched currentUser: falls back to storage.getUserById(userId) and returns 404 for unknown userId.
  adapter.resetQueries();
  const mismatchResp = await handleSync(
    new Request('https://vault.example.test/api/sync?excludeDomains=true&excludeSends=true'),
    env,
    'nonexistent-user',
    otherUser
  );
  assert.equal(mismatchResp.status, 404);
  assert.equal(adapter.queries.filter((q) => isUsersQuery(q.sql)).length, 1);
});

test('concurrent passkey queries against a database missing webauthn_credentials run ensureAccountPasskeySchema once and return valid results', async (ctx) => {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  sqlite.exec('CREATE TABLE users (id TEXT PRIMARY KEY)');
  sqlite.prepare('INSERT INTO users (id) VALUES (?)').run('user-missing-table');

  const adapter = createSqliteD1Adapter(sqlite);

  const [credentials, twoFactorCount] = await Promise.all([
    listAccountPasskeyCredentialsByUserId(adapter.db, 'user-missing-table', 'login'),
    countAccountPasskeyCredentialsByUserId(adapter.db, 'user-missing-table', 'twoFactor'),
  ]);

  assert.deepEqual(credentials, []);
  assert.equal(twoFactorCount, 0);

  const createCredTableCalls = adapter.queries.filter((q) =>
    q.sql.includes('CREATE TABLE IF NOT EXISTS webauthn_credentials')
  );
  const pragmaCredCalls = adapter.queries.filter((q) =>
    q.sql.includes('PRAGMA table_info(webauthn_credentials)')
  );
  assert.equal(createCredTableCalls.length, 1, 'Expected ensureAccountPasskeySchema to run once concurrently');
  assert.equal(pragmaCredCalls.length, 1, 'Expected no duplicate PRAGMA table_info(webauthn_credentials) when no columns were added');

  // Subsequent calls run 0 DDL/PRAGMA statements.
  adapter.resetQueries();
  assert.deepEqual(await listAccountPasskeyCredentialsByUserId(adapter.db, 'user-missing-table', 'login'), []);
  assert.equal(adapter.queries.filter((q) => isDdlOrPragma(q.sql)).length, 0);
});

test('legacy passkey tables missing columns self-heal lazily on read and write', async (ctx) => {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY);
    INSERT INTO users (id) VALUES ('legacy-user');
    CREATE TABLE webauthn_credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      public_key TEXT NOT NULL,
      credential_id TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE webauthn_challenges (
      challenge_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
  `);

  const adapter = createSqliteD1Adapter(sqlite);
  const now = '2026-12-22T00:00:00.000Z';
  const cred: AccountPasskeyCredential = {
    id: 'cred-1',
    userId: 'legacy-user',
    purpose: 'twoFactor',
    name: 'Legacy Key',
    publicKey: 'pk-1',
    credentialId: 'cid-1',
    counter: 1,
    type: 'public-key',
    aaGuid: null,
    transports: ['internal'],
    encryptedUserKey: null,
    encryptedPublicKey: null,
    encryptedPrivateKey: null,
    supportsPrf: false,
    createdAt: now,
    updatedAt: now,
  };

  await saveAccountPasskeyCredential(
    adapter.db,
    (stmt, ...values) => stmt.bind(...values.map((v) => (v === undefined ? null : v))),
    cred
  );
  assert.equal(await countAccountPasskeyCredentialsByUserId(adapter.db, 'legacy-user', 'twoFactor'), 1);

  const challenge: AccountPasskeyChallenge = {
    challengeHash: 'hash-1',
    scope: 'twoFactorAssert',
    userId: 'legacy-user',
    expiresAt: Date.now() + 60_000,
    usedAt: null,
    createdAt: Date.now(),
  };
  await saveAccountPasskeyChallenge(adapter.db, challenge);
  const consumed = await consumeAccountPasskeyChallenge(
    adapter.db,
    'hash-1',
    'twoFactorAssert',
    'legacy-user',
    Date.now()
  );
  assert.ok(consumed);
  assert.equal(consumed.challengeHash, 'hash-1');
});

test('cold-start handleAdminListUsers across multiple users executes 0 DDL or PRAGMA queries on an initialized database', async (ctx) => {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  const adapter = createSqliteD1Adapter(sqlite);
  await ensureStorageSchema(adapter.db);

  const admin = makeUser({ id: 'admin-1', email: 'admin@example.test', role: 'admin' });
  const user2 = makeUser({ id: 'user-2', email: 'user2@example.test', role: 'user' });
  const user3 = makeUser({ id: 'user-3', email: 'user3@example.test', role: 'user', totpSecret: 'SECRET' });
  insertUser(sqlite, admin);
  insertUser(sqlite, user2);
  insertUser(sqlite, user3);

  sqlite
    .prepare(
      'INSERT INTO webauthn_credentials (id, user_id, purpose, name, public_key, credential_id, counter, supports_prf, created_at, updated_at) ' +
        "VALUES ('pk-2', 'user-2', 'twoFactor', 'YubiKey', 'pk', 'cid-2', 0, 0, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')"
    )
    .run();

  adapter.resetQueries();
  const env = { DB: adapter.db } as unknown as Env;

  const response = await handleAdminListUsers(
    new Request('https://vault.example.test/api/admin/users'),
    env,
    admin
  );
  assert.equal(response.status, 200);

  const ddlQueries = adapter.queries.filter((q) => isDdlOrPragma(q.sql));
  assert.equal(ddlQueries.length, 0, `Expected 0 DDL/PRAGMA queries, saw: ${ddlQueries.map((q) => q.sql).join('; ')}`);

  const body = (await response.json()) as { data: Array<{ id: string; twoFactorEnabled: boolean }> };
  const byId = new Map(body.data.map((u) => [u.id, u]));
  assert.equal(byId.get('admin-1')?.twoFactorEnabled, false);
  assert.equal(byId.get('user-2')?.twoFactorEnabled, true);
  assert.equal(byId.get('user-3')?.twoFactorEnabled, true);
});

test('StorageService.initializeDatabase upgrades legacy webauthn_credentials table and indexes', async (ctx) => {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO config (key, value) VALUES
      ('push.installation_id', 'test-installation-id'),
      ('push.installation_key', 'test-installation-key');
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT, master_password_hash TEXT NOT NULL, key TEXT NOT NULL, kdf_type INTEGER NOT NULL, kdf_iterations INTEGER NOT NULL, security_stamp TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE webauthn_credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      public_key TEXT NOT NULL,
      credential_id TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const adapter = createSqliteD1Adapter(sqlite);
  // Reset static flag so initializeDatabase runs in this isolated test.
  (StorageService as any).schemaVerified = false;
  const storage = new StorageService(adapter.db);
  await storage.initializeDatabase();

  const columns = new Set(
    (sqlite.prepare('PRAGMA table_info(webauthn_credentials)').all() as Array<{ name: string }>).map((r) => r.name)
  );
  for (const required of ['purpose', 'type', 'aa_guid', 'transports', 'encrypted_user_key', 'encrypted_public_key', 'encrypted_private_key', 'supports_prf']) {
    assert.ok(columns.has(required), `Expected webauthn_credentials to have column ${required}`);
  }
  const indexes = new Set(
    (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'webauthn_credentials'").all() as Array<{ name: string }>).map((r) => r.name)
  );
  assert.ok(indexes.has('idx_webauthn_credentials_id'));
  assert.ok(indexes.has('idx_webauthn_credentials_credential_id'));
  assert.ok(indexes.has('idx_webauthn_credentials_user'));
  assert.ok(indexes.has('idx_webauthn_credentials_user_updated'));
});
