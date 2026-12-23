import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleUntrustDevices, handleUpdateDeviceTrust } from '../src/handlers/devices';
import type { Env } from '../src/types';

const MAX_D1_SQL_VARIABLES = 100;

interface D1QueryRecord {
  kind: 'first' | 'all' | 'run' | 'batch';
  sql: string;
  bindCount: number;
  statementCount: number;
}

interface InstrumentedD1 {
  env: Env;
  sqlite: DatabaseSync;
  queries: D1QueryRecord[];
  resetMetrics: () => void;
  close: () => void;
}

function createTestD1(): InstrumentedD1 {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE devices (
      user_id TEXT NOT NULL,
      device_identifier TEXT NOT NULL,
      name TEXT NOT NULL,
      type INTEGER NOT NULL,
      session_stamp TEXT,
      encrypted_user_key TEXT,
      encrypted_public_key TEXT,
      encrypted_private_key TEXT,
      push_uuid TEXT,
      push_token TEXT,
      banned INTEGER NOT NULL DEFAULT 0,
      banned_at TEXT,
      device_note TEXT,
      last_seen_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, device_identifier)
    );
    CREATE TABLE trusted_two_factor_device_tokens (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_identifier TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT,
      action TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'system',
      level TEXT NOT NULL DEFAULT 'info',
      target_type TEXT,
      target_id TEXT,
      metadata TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const queries: D1QueryRecord[] = [];

  const assertBindLimits = (sql: string, params: unknown[]) => {
    if (params.length > MAX_D1_SQL_VARIABLES) {
      throw new Error(`D1 SQL variable limit exceeded (${params.length} > ${MAX_D1_SQL_VARIABLES}) for SQL: ${sql}`);
    }
    for (const value of params) {
      if (value === undefined) {
        throw new Error(`D1 bind() received undefined for SQL: ${sql}`);
      }
    }
  };

  const makeStmt = (sql: string, params: unknown[] = []) => ({
    sql,
    params,
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T = any>(): Promise<T | null> {
      assertBindLimits(sql, params);
      queries.push({ kind: 'first', sql, bindCount: params.length, statementCount: 1 });
      return (sqlite.prepare(sql).get(...(params as any[])) as T | undefined) ?? null;
    },
    async all<T = any>(): Promise<{ results: T[] }> {
      assertBindLimits(sql, params);
      queries.push({ kind: 'all', sql, bindCount: params.length, statementCount: 1 });
      return { results: sqlite.prepare(sql).all(...(params as any[])) as T[] };
    },
    async run(): Promise<{ meta: { changes: number } }> {
      assertBindLimits(sql, params);
      queries.push({ kind: 'run', sql, bindCount: params.length, statementCount: 1 });
      const res = sqlite.prepare(sql).run(...(params as any[]));
      return { meta: { changes: Number(res.changes ?? 0) } };
    },
  });

  const db = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: Array<{ sql: string; params: unknown[] }>) {
      let maxBind = 0;
      for (const stmt of stmts) {
        assertBindLimits(stmt.sql, stmt.params);
        if (stmt.params.length > maxBind) maxBind = stmt.params.length;
      }
      queries.push({
        kind: 'batch',
        sql: stmts[0]?.sql || '',
        bindCount: maxBind,
        statementCount: stmts.length,
      });
      return stmts.map((stmt) => {
        const res = sqlite.prepare(stmt.sql).run(...(stmt.params as any[]));
        return { meta: { changes: Number(res.changes ?? 0) } };
      });
    },
  };

  return {
    env: { DB: db } as unknown as Env,
    sqlite,
    queries,
    resetMetrics: () => {
      queries.length = 0;
    },
    close: () => sqlite.close(),
  };
}

function seedDevice(
  sqlite: DatabaseSync,
  userId: string,
  deviceIdentifier: string,
  keys: {
    encryptedUserKey?: string | null;
    encryptedPublicKey?: string | null;
    encryptedPrivateKey?: string | null;
  } = {}
): void {
  const now = '2026-01-01T00:00:00.000Z';
  sqlite
    .prepare(
      `INSERT INTO devices (
        user_id, device_identifier, name, type, session_stamp,
        encrypted_user_key, encrypted_public_key, encrypted_private_key,
        push_uuid, push_token, banned, banned_at, device_note, last_seen_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, NULL, ?, ?, ?)`
    )
    .run(
      userId,
      deviceIdentifier,
      `Device ${deviceIdentifier}`,
      14,
      `stamp-${deviceIdentifier}`,
      keys.encryptedUserKey ?? null,
      keys.encryptedPublicKey ?? null,
      keys.encryptedPrivateKey ?? null,
      now,
      now,
      now
    );
}

function seedToken(sqlite: DatabaseSync, token: string, userId: string, deviceIdentifier: string): void {
  sqlite
    .prepare('INSERT INTO trusted_two_factor_device_tokens (token, user_id, device_identifier, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, userId, deviceIdentifier, 9999999999999);
}

function readDeviceKeys(sqlite: DatabaseSync, userId: string, deviceIdentifier: string) {
  const row = sqlite
    .prepare(
      'SELECT encrypted_user_key, encrypted_public_key, encrypted_private_key FROM devices WHERE user_id = ? AND device_identifier = ?'
    )
    .get(userId, deviceIdentifier) as {
    encrypted_user_key: string | null;
    encrypted_public_key: string | null;
    encrypted_private_key: string | null;
  } | undefined;
  return row ? { ...row } : undefined;
}

test('handleUpdateDeviceTrust merges partial keys, clears explicit nulls, ignores missing devices, and handles duplicates', async (ctx) => {
  const d1 = createTestD1();
  ctx.after(() => d1.close());

  seedDevice(d1.sqlite, 'user-1', 'dev-current', {
    encryptedUserKey: 'orig-cur-uk',
    encryptedPublicKey: 'orig-cur-pk',
    encryptedPrivateKey: 'orig-cur-sk',
  });
  seedDevice(d1.sqlite, 'user-1', 'dev-partial', {
    encryptedUserKey: 'orig-part-uk',
    encryptedPublicKey: 'orig-part-pk',
    encryptedPrivateKey: 'orig-part-sk',
  });
  seedDevice(d1.sqlite, 'user-1', 'dev-dup', {
    encryptedUserKey: 'orig-dup-uk',
    encryptedPublicKey: 'orig-dup-pk',
    encryptedPrivateKey: 'orig-dup-sk',
  });
  seedDevice(d1.sqlite, 'user-2', 'dev-other-user', {
    encryptedUserKey: 'other-uk',
    encryptedPublicKey: 'other-pk',
    encryptedPrivateKey: 'other-sk',
  });

  const request = new Request('http://localhost/api/devices/update-trust', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Identifier': ' dev-current ',
    },
    body: JSON.stringify({
      currentDevice: {
        encryptedUserKey: 'new-cur-uk',
        encryptedPrivateKey: null,
        // encryptedPublicKey omitted -> preserved
      },
      otherDevices: [
        {
          deviceId: 'dev-partial',
          encryptedPublicKey: 'new-part-pk',
          // encryptedUserKey & encryptedPrivateKey omitted -> preserved
        },
        {
          deviceId: 'dev-missing',
          encryptedUserKey: 'missing-uk',
        },
        {
          deviceId: 'dev-other-user',
          encryptedUserKey: 'should-not-update',
        },
        {
          deviceId: '   ',
          encryptedUserKey: 'ignored-blank',
        },
        // Duplicate deviceId: first sets userKey, second omits userKey and sets publicKey.
        // Because both fall back to the pre-request DB snapshot, the second update restores
        // encryptedUserKey to 'orig-dup-uk' and updates encryptedPublicKey to 'dup-pk-2'.
        {
          deviceId: 'dev-dup',
          encryptedUserKey: 'dup-uk-1',
        },
        {
          deviceId: 'dev-dup',
          encryptedPublicKey: 'dup-pk-2',
        },
      ],
    }),
  });

  const response = await handleUpdateDeviceTrust(request, d1.env, 'user-1');
  assert.equal(response.status, 200);
  // 1 (dev-current) + 1 (dev-partial) + 0 (dev-missing) + 0 (dev-other-user) + 2 (dev-dup twice) = 4
  assert.deepEqual(await response.json(), { success: true, updated: 4 });

  assert.deepEqual(readDeviceKeys(d1.sqlite, 'user-1', 'dev-current'), {
    encrypted_user_key: 'new-cur-uk',
    encrypted_public_key: 'orig-cur-pk',
    encrypted_private_key: null,
  });
  assert.deepEqual(readDeviceKeys(d1.sqlite, 'user-1', 'dev-partial'), {
    encrypted_user_key: 'orig-part-uk',
    encrypted_public_key: 'new-part-pk',
    encrypted_private_key: 'orig-part-sk',
  });
  assert.deepEqual(readDeviceKeys(d1.sqlite, 'user-1', 'dev-dup'), {
    encrypted_user_key: 'orig-dup-uk',
    encrypted_public_key: 'dup-pk-2',
    encrypted_private_key: 'orig-dup-sk',
  });
  // Other user's device must remain untouched
  assert.deepEqual(readDeviceKeys(d1.sqlite, 'user-2', 'dev-other-user'), {
    encrypted_user_key: 'other-uk',
    encrypted_public_key: 'other-pk',
    encrypted_private_key: 'other-sk',
  });
});

test('handleUpdateDeviceTrust handles empty and invalid payloads with zero D1 round-trips', async (ctx) => {
  const d1 = createTestD1();
  ctx.after(() => d1.close());

  for (const rawBody of ['{}', '{"otherDevices":[]}', '{"otherDevices":[{"deviceId":"   "}]}', 'not-valid-json']) {
    d1.resetMetrics();
    const request = new Request('http://localhost/api/devices/update-trust', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    });
    const response = await handleUpdateDeviceTrust(request, d1.env, 'user-1');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, updated: 0 });
    assert.equal(d1.queries.length, 0);
  }
});

test('handleUpdateDeviceTrust uses at most 2 D1 round-trips for 50 devices', async (ctx) => {
  const d1 = createTestD1();
  ctx.after(() => d1.close());

  const ids: string[] = [];
  for (let i = 0; i < 50; i++) {
    const id = `dev-${String(i).padStart(3, '0')}`;
    ids.push(id);
    seedDevice(d1.sqlite, 'user-1', id, {
      encryptedUserKey: `uk-${i}`,
      encryptedPublicKey: `pk-${i}`,
      encryptedPrivateKey: `sk-${i}`,
    });
  }

  const request = new Request('http://localhost/api/devices/update-trust', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Device-Identifier': ids[0],
    },
    body: JSON.stringify({
      currentDevice: { encryptedUserKey: 'rotated-uk-0' },
      otherDevices: ids.slice(1).map((id) => ({
        deviceId: id,
        encryptedUserKey: `rotated-uk-${id}`,
      })),
    }),
  });

  const response = await handleUpdateDeviceTrust(request, d1.env, 'user-1');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, updated: 50 });
  assert.ok(d1.queries.length <= 2, `Expected <= 2 D1 round-trips, got ${d1.queries.length}`);
  assert.equal(d1.queries.filter((q) => q.kind === 'batch').length, 1);

  assert.deepEqual(readDeviceKeys(d1.sqlite, 'user-1', ids[0]), {
    encrypted_user_key: 'rotated-uk-0',
    encrypted_public_key: 'pk-0',
    encrypted_private_key: 'sk-0',
  });
  assert.deepEqual(readDeviceKeys(d1.sqlite, 'user-1', ids[49]), {
    encrypted_user_key: `rotated-uk-${ids[49]}`,
    encrypted_public_key: 'pk-49',
    encrypted_private_key: 'sk-49',
  });
});

test('handleUpdateDeviceTrust chunks >100 reads and >200 batch writes safely within D1 limits', async (ctx) => {
  const d1 = createTestD1();
  ctx.after(() => d1.close());

  const count = 205;
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = `dev-${String(i).padStart(4, '0')}`;
    ids.push(id);
    seedDevice(d1.sqlite, 'user-1', id, {
      encryptedUserKey: `uk-${i}`,
      encryptedPublicKey: `pk-${i}`,
      encryptedPrivateKey: `sk-${i}`,
    });
  }

  const request = new Request('http://localhost/api/devices/update-trust', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      otherDevices: ids.map((id) => ({
        deviceId: id,
        encryptedUserKey: `new-${id}`,
      })),
    }),
  });

  const response = await handleUpdateDeviceTrust(request, d1.env, 'user-1');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, updated: count });

  // 205 IDs -> 3 SELECT chunks (99 + 99 + 7) + 2 batch calls (200 + 5) = 5 round-trips
  const selectQueries = d1.queries.filter((q) => q.kind === 'all');
  const batchQueries = d1.queries.filter((q) => q.kind === 'batch');
  assert.equal(selectQueries.length, 3);
  assert.equal(batchQueries.length, 2);
  assert.deepEqual(batchQueries.map((q) => q.statementCount), [200, 5]);
  for (const query of d1.queries) {
    assert.ok(query.bindCount <= MAX_D1_SQL_VARIABLES);
  }
  assert.equal(readDeviceKeys(d1.sqlite, 'user-1', ids[count - 1])?.encrypted_user_key, `new-${ids[count - 1]}`);
});

test('handleUntrustDevices handles valid, blank, and duplicate IDs with exact audit metadata and user scoping', async (ctx) => {
  const d1 = createTestD1();
  ctx.after(() => d1.close());
  ctx.mock.method(Math, 'random', () => 0.5);

  seedDevice(d1.sqlite, 'user-1', 'dev-a', { encryptedUserKey: 'uk-a', encryptedPublicKey: 'pk-a', encryptedPrivateKey: 'sk-a' });
  seedDevice(d1.sqlite, 'user-1', 'dev-b', { encryptedUserKey: 'uk-b', encryptedPublicKey: 'pk-b', encryptedPrivateKey: 'sk-b' });
  seedDevice(d1.sqlite, 'user-1', 'dev-keep', { encryptedUserKey: 'uk-k', encryptedPublicKey: 'pk-k', encryptedPrivateKey: 'sk-k' });
  seedDevice(d1.sqlite, 'user-2', 'dev-a', { encryptedUserKey: 'u2-uk', encryptedPublicKey: 'u2-pk', encryptedPrivateKey: 'u2-sk' });

  seedToken(d1.sqlite, 'tok-a1', 'user-1', 'dev-a');
  seedToken(d1.sqlite, 'tok-a2', 'user-1', 'dev-a');
  seedToken(d1.sqlite, 'tok-b1', 'user-1', 'dev-b');
  seedToken(d1.sqlite, 'tok-keep', 'user-1', 'dev-keep');
  seedToken(d1.sqlite, 'tok-u2', 'user-2', 'dev-a');

  const request = new Request('http://localhost/api/devices/untrust', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '203.0.113.10',
      'User-Agent': 'NodeWardenTest/1.0',
    },
    body: JSON.stringify({
      devices: [' dev-a ', '', '   ', 'dev-a', 'dev-b', 'dev-nonexistent'],
    }),
  });

  const response = await handleUntrustDevices(request, d1.env, 'user-1');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, removed: 2 });

  // Targeted devices for user-1 cleared
  assert.deepEqual(readDeviceKeys(d1.sqlite, 'user-1', 'dev-a'), {
    encrypted_user_key: null,
    encrypted_public_key: null,
    encrypted_private_key: null,
  });
  assert.deepEqual(readDeviceKeys(d1.sqlite, 'user-1', 'dev-b'), {
    encrypted_user_key: null,
    encrypted_public_key: null,
    encrypted_private_key: null,
  });
  // Untargeted device and other user's device untouched
  assert.equal(readDeviceKeys(d1.sqlite, 'user-1', 'dev-keep')?.encrypted_user_key, 'uk-k');
  assert.equal(readDeviceKeys(d1.sqlite, 'user-2', 'dev-a')?.encrypted_user_key, 'u2-uk');

  // Remaining 2FA tokens
  const remainingTokens = d1.sqlite
    .prepare('SELECT token FROM trusted_two_factor_device_tokens ORDER BY token')
    .all()
    .map((row: any) => row.token);
  assert.deepEqual(remainingTokens, ['tok-keep', 'tok-u2']);

  // Verify exact audit log entry
  const auditRow = d1.sqlite.prepare('SELECT * FROM audit_logs').get() as any;
  assert.equal(auditRow.actor_user_id, 'user-1');
  assert.equal(auditRow.action, 'device.trust.revoke_batch');
  assert.equal(auditRow.category, 'device');
  assert.equal(auditRow.level, 'security');
  assert.equal(auditRow.target_type, 'user');
  assert.equal(auditRow.target_id, 'user-1');
  assert.deepEqual(JSON.parse(auditRow.metadata), {
    requested: 6,
    removed: 2,
    method: 'POST',
    path: '/api/devices/untrust',
    ip: '203.0.113.10',
    userAgent: 'NodeWardenTest/1.0',
  });
});

test('handleUntrustDevices uses at most 3 D1 round-trips for 50 devices and chunks >100 devices cleanly', async (ctx) => {
  ctx.mock.method(Math, 'random', () => 0.5);

  // 50-device regression check
  {
    const d1 = createTestD1();
    ctx.after(() => d1.close());
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = `dev-${String(i).padStart(3, '0')}`;
      ids.push(id);
      seedDevice(d1.sqlite, 'user-1', id, { encryptedUserKey: `uk-${i}`, encryptedPublicKey: `pk-${i}` });
      seedToken(d1.sqlite, `tok-${i}`, 'user-1', id);
    }

    const request = new Request('http://localhost/api/devices/untrust', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ devices: ids }),
    });
    const response = await handleUntrustDevices(request, d1.env, 'user-1');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, removed: 50 });
    assert.ok(d1.queries.length <= 3, `Expected <= 3 D1 round-trips, got ${d1.queries.length}`);

    const remaining = d1.sqlite
      .prepare('SELECT COUNT(*) AS count FROM trusted_two_factor_device_tokens WHERE user_id = ?')
      .get('user-1') as { count: number };
    assert.equal(remaining.count, 0);
  }

  // 150-device chunking check (>100 D1 bind variable limit)
  {
    const d1 = createTestD1();
    ctx.after(() => d1.close());
    const ids: string[] = [];
    for (let i = 0; i < 150; i++) {
      const id = `dev-${String(i).padStart(4, '0')}`;
      ids.push(id);
      seedDevice(d1.sqlite, 'user-1', id, { encryptedUserKey: `uk-${i}`, encryptedPublicKey: `pk-${i}` });
      seedToken(d1.sqlite, `tok-${i}`, 'user-1', id);
    }

    const request = new Request('http://localhost/api/devices/untrust', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ devices: ids }),
    });
    const response = await handleUntrustDevices(request, d1.env, 'user-1');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, removed: 150 });

    // 2 UPDATE chunks (98 + 52) + 2 DELETE chunks (99 + 51) + 1 audit INSERT = 5 round-trips
    const updateQueries = d1.queries.filter((q) => q.sql.includes('UPDATE devices'));
    const deleteQueries = d1.queries.filter((q) => q.sql.includes('DELETE FROM trusted_two_factor_device_tokens'));
    assert.equal(updateQueries.length, 2);
    assert.equal(deleteQueries.length, 2);
    for (const query of d1.queries) {
      assert.ok(query.bindCount <= MAX_D1_SQL_VARIABLES);
    }

    const uncleared = d1.sqlite
      .prepare('SELECT COUNT(*) AS count FROM devices WHERE user_id = ? AND encrypted_user_key IS NOT NULL')
      .get('user-1') as { count: number };
    const remainingTokens = d1.sqlite
      .prepare('SELECT COUNT(*) AS count FROM trusted_two_factor_device_tokens WHERE user_id = ?')
      .get('user-1') as { count: number };
    assert.equal(uncleared.count, 0);
    assert.equal(remainingTokens.count, 0);
  }
});
