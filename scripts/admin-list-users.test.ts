import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleAdminListUsers } from '../src/handlers/admin';
import { StorageService } from '../src/services/storage';
import { resetAccountPasskeySchemaCacheForTests } from '../src/services/storage-account-passkey-repo';
import type { Env, User } from '../src/types';

function createCountingD1Shim(sqlite: DatabaseSync) {
  let queryCount = 0;

  const makeStatement = (sql: string, boundArgs: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return makeStatement(sql, args);
    },
    async all<T = Record<string, unknown>>() {
      queryCount += 1;
      const results = sqlite.prepare(sql).all(...(boundArgs as never[])) as T[];
      return { results, success: true, meta: {} };
    },
    async first<T = Record<string, unknown>>() {
      queryCount += 1;
      const row = sqlite.prepare(sql).get(...(boundArgs as never[])) as T | undefined;
      return row ?? null;
    },
    async run() {
      queryCount += 1;
      const info = sqlite.prepare(sql).run(...(boundArgs as never[]));
      return { success: true, meta: { changes: Number(info.changes || 0) } };
    },
  });

  const db = {
    prepare(sql: string) {
      return makeStatement(sql);
    },
  } as unknown as D1Database;

  return {
    db,
    getQueryCount: () => queryCount,
    resetQueryCount: () => {
      queryCount = 0;
    },
  };
}

function initializeTables(sqlite: DatabaseSync): void {
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT,
      master_password_hint TEXT,
      master_password_hash TEXT NOT NULL,
      key TEXT NOT NULL,
      private_key TEXT,
      public_key TEXT,
      kdf_type INTEGER NOT NULL,
      kdf_iterations INTEGER NOT NULL,
      kdf_memory INTEGER,
      kdf_parallelism INTEGER,
      security_stamp TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'active',
      verify_devices INTEGER NOT NULL DEFAULT 0,
      totp_secret TEXT,
      totp_recovery_code TEXT,
      yubikey_key1 TEXT,
      yubikey_key2 TEXT,
      yubikey_key3 TEXT,
      yubikey_key4 TEXT,
      yubikey_key5 TEXT,
      yubikey_nfc INTEGER NOT NULL DEFAULT 0,
      api_key TEXT,
      user_key_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE webauthn_credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'login',
      name TEXT NOT NULL,
      public_key TEXT NOT NULL,
      credential_id TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      type TEXT,
      aa_guid TEXT,
      transports TEXT,
      encrypted_user_key TEXT,
      encrypted_public_key TEXT,
      encrypted_private_key TEXT,
      supports_prf INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE webauthn_challenges (
      challenge_hash TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      user_id TEXT,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at INTEGER NOT NULL
    );
  `);
}

interface SeededUserExpectation {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'user';
  status: 'active' | 'banned';
  twoFactorEnabled: boolean;
  creationDate: string;
  revisionDate: string;
}

function seedUsers(sqlite: DatabaseSync, count: number): SeededUserExpectation[] {
  const insertUser = sqlite.prepare(`
    INSERT INTO users (
      id, email, name, master_password_hash, key, kdf_type, kdf_iterations,
      security_stamp, role, status, totp_secret,
      yubikey_key1, yubikey_key2, yubikey_key3, yubikey_key4, yubikey_key5,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertPasskey = sqlite.prepare(`
    INSERT INTO webauthn_credentials (
      id, user_id, purpose, name, public_key, credential_id, counter, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const expectations: SeededUserExpectation[] = [];
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);

  for (let i = 0; i < count; i += 1) {
    const id = `user-${String(i).padStart(4, '0')}`;
    const email = `user${i}@example.test`;
    const name = `User ${i}`;
    const role: 'admin' | 'user' = i === 0 ? 'admin' : 'user';
    const status: 'active' | 'banned' = 'active';
    const createdAt = new Date(baseTime + i * 1000).toISOString();
    const updatedAt = new Date(baseTime + i * 1000 + 500).toISOString();

    const kind = i % 5;
    const totpSecret = kind === 0 ? 'JBSWY3DPEHPK3PXP' : null;
    const yubikeySlot = kind === 1 ? ((i % 5) + 1) : 0;
    const yubikeyKey1 = yubikeySlot === 1 ? 'ccccccbcgujh' : null;
    const yubikeyKey2 = yubikeySlot === 2 ? 'ccccccbcguji' : null;
    const yubikeyKey3 = yubikeySlot === 3 ? 'ccccccbcgujj' : null;
    const yubikeyKey4 = yubikeySlot === 4 ? 'ccccccbcgujk' : null;
    const yubikeyKey5 = yubikeySlot === 5 ? 'ccccccbcgujl' : null;

    insertUser.run(
      id,
      email,
      name,
      'hash',
      'key',
      0,
      600000,
      `stamp-${i}`,
      role,
      status,
      totpSecret,
      yubikeyKey1,
      yubikeyKey2,
      yubikeyKey3,
      yubikeyKey4,
      yubikeyKey5,
      createdAt,
      updatedAt
    );

    if (kind === 2) {
      // User with one or more 'twoFactor' passkeys (plus a login passkey on the first one)
      insertPasskey.run(`pk-2fa-${i}-a`, id, 'twoFactor', 'YubiKey 2FA A', 'pub', `cred-2fa-${i}-a`, 0, createdAt, updatedAt);
      if (i === 2) {
        insertPasskey.run(`pk-2fa-${i}-b`, id, 'twoFactor', 'YubiKey 2FA B', 'pub', `cred-2fa-${i}-b`, 0, createdAt, updatedAt);
      }
    } else if (kind === 3) {
      // User with ONLY a 'login' passkey -> twoFactorEnabled must be false
      insertPasskey.run(`pk-login-${i}`, id, 'login', 'Login Passkey', 'pub', `cred-login-${i}`, 0, createdAt, updatedAt);
    }
    // kind === 4: no 2FA method at all -> twoFactorEnabled must be false

    expectations.push({
      id,
      email,
      name,
      role,
      status,
      twoFactorEnabled: kind === 0 || kind === 1 || kind === 2,
      creationDate: createdAt,
      revisionDate: updatedAt,
    });
  }

  return expectations;
}

const activeAdmin = {
  id: 'user-0000',
  email: 'user0@example.test',
  role: 'admin',
  status: 'active',
} as User;

for (const userCount of [10, 50, 100] as const) {
  test(`handleAdminListUsers executes constant 13 cold / 2 warm D1 queries for ${userCount} users`, async (ctx) => {
    const sqlite = new DatabaseSync(':memory:');
    ctx.after(() => sqlite.close());

    initializeTables(sqlite);
    const expectations = seedUsers(sqlite, userCount);
    const shim = createCountingD1Shim(sqlite);
    const env = { DB: shim.db } as unknown as Env;

    // Cold isolate check: 1 users query + 11 one-time schema checks + 1 bulk passkey lookup = 13
    resetAccountPasskeySchemaCacheForTests();
    shim.resetQueryCount();
    const coldResponse = await handleAdminListUsers(
      new Request('http://localhost/api/admin/users', { method: 'GET' }),
      env,
      activeAdmin
    );
    assert.equal(coldResponse.status, 200);
    assert.equal(shim.getQueryCount(), 13);

    const coldPayload = await coldResponse.json() as {
      data: Array<Record<string, unknown>>;
      object: string;
      continuationToken: null;
    };
    assert.equal(coldPayload.object, 'list');
    assert.equal(coldPayload.continuationToken, null);
    assert.equal(coldPayload.data.length, userCount);
    assert.deepEqual(
      coldPayload.data,
      expectations.map((expected) => ({ ...expected, object: 'user' }))
    );

    // Warm isolate check: 1 users query + 1 bulk passkey lookup = 2
    shim.resetQueryCount();
    const warmResponse = await handleAdminListUsers(
      new Request('http://localhost/api/admin/users', { method: 'GET' }),
      env,
      activeAdmin
    );
    assert.equal(warmResponse.status, 200);
    assert.equal(shim.getQueryCount(), 2);

    const warmPayload = await warmResponse.json();
    assert.deepEqual(warmPayload, coldPayload);
  });
}

test('handleAdminListUsers rejects non-admin and banned admin users with 403', async (ctx) => {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  initializeTables(sqlite);
  const shim = createCountingD1Shim(sqlite);
  const env = { DB: shim.db } as unknown as Env;

  const nonAdminRes = await handleAdminListUsers(
    new Request('http://localhost/api/admin/users', { method: 'GET' }),
    env,
    { id: 'u1', email: 'u1@example.test', role: 'user', status: 'active' } as User
  );
  assert.equal(nonAdminRes.status, 403);

  const bannedAdminRes = await handleAdminListUsers(
    new Request('http://localhost/api/admin/users', { method: 'GET' }),
    env,
    { id: 'u2', email: 'u2@example.test', role: 'admin', status: 'banned' } as User
  );
  assert.equal(bannedAdminRes.status, 403);
  assert.equal(shim.getQueryCount(), 0);
});

test('ensureAccountPasskeySchema deduplicates concurrent cold-start calls', async (ctx) => {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  initializeTables(sqlite);
  seedUsers(sqlite, 10);

  const shim = createCountingD1Shim(sqlite);
  const storage = new StorageService(shim.db);

  resetAccountPasskeySchemaCacheForTests();
  shim.resetQueryCount();

  const [count0, count2, count3, twoFactorUserIds, loginUserIds] = await Promise.all([
    storage.countAccountPasskeyCredentialsByUserId('user-0000', 'twoFactor'),
    storage.countAccountPasskeyCredentialsByUserId('user-0002', 'twoFactor'),
    storage.countAccountPasskeyCredentialsByUserId('user-0003', 'twoFactor'),
    storage.getAccountPasskeyUserIdsByPurpose('twoFactor'),
    storage.getAccountPasskeyUserIdsByPurpose('login'),
  ]);

  // 11 one-time schema checks + 5 actual queries = 16 (not 11 * 5 + 5 = 60)
  assert.equal(shim.getQueryCount(), 16);
  assert.equal(count0, 0);
  assert.equal(count2, 2);
  assert.equal(count3, 0);
  assert.deepEqual([...twoFactorUserIds].sort(), ['user-0002', 'user-0007']);
  assert.deepEqual([...loginUserIds].sort(), ['user-0003', 'user-0008']);
});
