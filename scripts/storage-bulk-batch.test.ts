import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { StorageService } from '../src/services/storage';
import type { Attachment, Cipher, Send } from '../src/types';

const owner = '00000000-0000-4000-8000-000000000001';
const otherOwner = '00000000-0000-4000-8000-000000000002';
const revision = '2026-10-04T00:00:00.000Z';

function createFixture(ctx: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE ciphers(id TEXT PRIMARY KEY, user_id TEXT, type INTEGER,
      folder_id TEXT, name TEXT, notes TEXT, favorite INTEGER, data TEXT,
      reprompt INTEGER, key TEXT, created_at TEXT, updated_at TEXT,
      archived_at TEXT, deleted_at TEXT);
    CREATE TABLE attachments(id TEXT PRIMARY KEY, cipher_id TEXT,
      file_name TEXT, size INTEGER, size_name TEXT, key TEXT);
    CREATE TABLE sends(id TEXT PRIMARY KEY, user_id TEXT, type INTEGER,
      name TEXT, notes TEXT, data TEXT, key TEXT, password_hash TEXT,
      password_salt TEXT, password_iterations INTEGER, auth_type INTEGER,
      emails TEXT, max_access_count INTEGER, access_count INTEGER,
      disabled INTEGER, hide_email INTEGER, created_at TEXT, updated_at TEXT,
      expiration_date TEXT, deletion_date TEXT);
  `);

  const stats = {
    batchCalls: 0,
    batchSizes: [] as number[],
    directRunCalls: 0,
    directAllCalls: 0,
    directFirstCalls: 0,
  };

  const resetStats = () => {
    stats.batchCalls = 0;
    stats.batchSizes = [];
    stats.directRunCalls = 0;
    stats.directAllCalls = 0;
    stats.directFirstCalls = 0;
  };

  const db: any = {
    async batch(statements: { _execBatch(): unknown }[]) {
      stats.batchCalls += 1;
      stats.batchSizes.push(statements.length);
      return statements.map((statement) => statement._execBatch());
    },
    prepare(sql: string) {
      let values: any[] = [];
      const isSelect = /^\s*SELECT\b/i.test(sql);
      const execRun = () => {
        const result = sqlite.prepare(sql).run(...values);
        return { success: true, meta: { changes: Number(result.changes) } };
      };
      const execAll = () => ({ success: true, results: sqlite.prepare(sql).all(...values) });
      const statement = {
        bind(...bound: any[]) {
          values = bound;
          return statement;
        },
        async run() {
          stats.directRunCalls += 1;
          return execRun();
        },
        async all() {
          stats.directAllCalls += 1;
          return execAll();
        },
        async first() {
          stats.directFirstCalls += 1;
          return sqlite.prepare(sql).get(...values) ?? null;
        },
        _execBatch() {
          return isSelect ? execAll() : execRun();
        },
      };
      return statement;
    },
  };

  let revisionCalls = 0;
  ctx.mock.method(StorageService.prototype, 'updateRevisionDate', async () => {
    revisionCalls += 1;
    return revision;
  });

  const storage = new StorageService(db);

  const seedCiphers = (count: number) => {
    const ids: string[] = [];
    const insert = sqlite.prepare(
      `INSERT INTO ciphers(id, user_id, type, folder_id, name, notes, favorite, data, reprompt, key, created_at, updated_at, archived_at, deleted_at)
       VALUES(?, ?, 1, NULL, ?, NULL, 0, ?, 0, NULL, ?, ?, NULL, NULL)`
    );
    for (let i = 0; i < count; i++) {
      const id = `cipher-${String(i).padStart(4, '0')}`;
      ids.push(id);
      insert.run(id, owner, `Cipher ${i}`, JSON.stringify({ login: { username: `user-${i}` } }), revision, revision);
    }
    insert.run('cipher-other', otherOwner, 'Other Cipher', JSON.stringify({ login: { username: 'other' } }), revision, revision);
    return ids;
  };

  const seedAttachments = (cipherIds: string[]) => {
    const attachmentIds: string[] = [];
    const insert = sqlite.prepare(
      'INSERT INTO attachments(id, cipher_id, file_name, size, size_name, key) VALUES(?, ?, ?, ?, ?, ?)'
    );
    for (let i = 0; i < cipherIds.length; i++) {
      const attId = `att-${String(i).padStart(4, '0')}`;
      attachmentIds.push(attId);
      insert.run(attId, cipherIds[i], `file-${i}.bin`, 10 + i, `${10 + i} B`, null);
    }
    insert.run('att-other', 'cipher-other', 'other.bin', 1, '1 B', null);
    return attachmentIds;
  };

  const seedSends = (count: number) => {
    const ids: string[] = [];
    const insert = sqlite.prepare(
      `INSERT INTO sends(id, user_id, type, name, notes, data, key, password_hash, password_salt, password_iterations, auth_type, emails, max_access_count, access_count, disabled, hide_email, created_at, updated_at, expiration_date, deletion_date)
       VALUES(?, ?, 0, ?, NULL, '{}', 'key', NULL, NULL, NULL, 0, NULL, NULL, 0, 0, NULL, ?, ?, NULL, '2027-01-01T00:00:00.000Z')`
    );
    for (let i = 0; i < count; i++) {
      const id = `send-${String(i).padStart(4, '0')}`;
      ids.push(id);
      insert.run(id, owner, `Send ${i}`, revision, revision);
    }
    insert.run('send-other', otherOwner, 'Other Send', revision, revision);
    return ids;
  };

  return {
    sqlite,
    storage,
    stats,
    resetStats,
    getRevisionCalls: () => revisionCalls,
    resetRevisionCalls: () => { revisionCalls = 0; },
    seedCiphers,
    seedAttachments,
    seedSends,
  };
}

test('multi-chunk bulk cipher operations execute one db.batch call and preserve behavior', async (ctx) => {
  const f = createFixture(ctx);
  const ids = f.seedCiphers(250);
  const idsWithOtherAndDupes = [...ids, ids[0], 'cipher-other', '   '];

  // 1. getCiphersByIds (chunkSize = 99 -> 3 chunks for 251 unique IDs)
  f.resetStats();
  const loaded: Cipher[] = await f.storage.getCiphersByIds(idsWithOtherAndDupes, owner);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directAllCalls, 0);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(loaded.length, 250);
  assert.deepEqual(loaded.map((c) => c.id).sort(), [...ids].sort());

  // 2. bulkMoveCiphers (chunkSize = 97 -> 3 chunks for 251 unique IDs)
  f.resetStats();
  f.resetRevisionCalls();
  assert.equal(await f.storage.bulkMoveCiphers(idsWithOtherAndDupes, 'folder-1', owner), revision);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(f.getRevisionCalls(), 1);
  assert.equal((f.sqlite.prepare("SELECT COUNT(*) AS n FROM ciphers WHERE user_id = ? AND folder_id = 'folder-1'").get(owner) as any).n, 250);
  assert.equal((f.sqlite.prepare("SELECT folder_id FROM ciphers WHERE id = 'cipher-other'").get() as any).folder_id, null);

  // 3. bulkArchiveCiphers (chunkSize = 97 -> 3 chunks)
  f.resetStats();
  f.resetRevisionCalls();
  assert.equal(await f.storage.bulkArchiveCiphers(idsWithOtherAndDupes, owner), revision);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(f.getRevisionCalls(), 1);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM ciphers WHERE user_id = ? AND archived_at IS NOT NULL').get(owner) as any).n, 250);
  assert.equal((f.sqlite.prepare("SELECT archived_at FROM ciphers WHERE id = 'cipher-other'").get() as any).archived_at, null);

  // 4. bulkUnarchiveCiphers (chunkSize = 98 -> 3 chunks)
  f.resetStats();
  f.resetRevisionCalls();
  assert.equal(await f.storage.bulkUnarchiveCiphers(idsWithOtherAndDupes, owner), revision);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(f.getRevisionCalls(), 1);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM ciphers WHERE user_id = ? AND archived_at IS NULL').get(owner) as any).n, 250);

  // 5. bulkSoftDeleteCiphers (chunkSize = 97 -> 3 chunks)
  f.resetStats();
  f.resetRevisionCalls();
  assert.equal(await f.storage.bulkSoftDeleteCiphers(idsWithOtherAndDupes, owner), revision);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(f.getRevisionCalls(), 1);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM ciphers WHERE user_id = ? AND deleted_at IS NOT NULL').get(owner) as any).n, 250);
  assert.equal((f.sqlite.prepare("SELECT deleted_at FROM ciphers WHERE id = 'cipher-other'").get() as any).deleted_at, null);

  // 6. bulkRestoreCiphers (chunkSize = 98 -> 3 chunks)
  f.resetStats();
  f.resetRevisionCalls();
  assert.equal(await f.storage.bulkRestoreCiphers(idsWithOtherAndDupes, owner), revision);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(f.getRevisionCalls(), 1);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM ciphers WHERE user_id = ? AND deleted_at IS NULL').get(owner) as any).n, 250);

  // 7. bulkDeleteCiphers (chunkSize = 99 -> 3 chunks)
  f.resetStats();
  f.resetRevisionCalls();
  assert.equal(await f.storage.bulkDeleteCiphers(idsWithOtherAndDupes, owner), revision);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(f.getRevisionCalls(), 1);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM ciphers WHERE user_id = ?').get(owner) as any).n, 0);
  assert.equal((f.sqlite.prepare("SELECT COUNT(*) AS n FROM ciphers WHERE id = 'cipher-other'").get() as any).n, 1);
});

test('multi-chunk bulk attachment operations execute one db.batch call and preserve behavior', async (ctx) => {
  const f = createFixture(ctx);
  const cipherIds = f.seedCiphers(250);
  const attachmentIds = f.seedAttachments(cipherIds);

  // 8. getAttachmentsByCipherIds (chunkSize = 100 -> 3 chunks for 250 unique IDs)
  f.resetStats();
  const grouped: Map<string, Attachment[]> = await f.storage.getAttachmentsByCipherIds([...cipherIds, cipherIds[0]]);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directAllCalls, 0);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(grouped.size, 250);
  assert.equal(grouped.get(cipherIds[0])?.[0]?.id, attachmentIds[0]);
  assert.equal(grouped.get(cipherIds[249])?.[0]?.id, attachmentIds[249]);

  // 9. bulkDeleteAttachmentsByIds (chunkSize = 100 -> 3 chunks for 250 unique IDs)
  f.resetStats();
  await f.storage.bulkDeleteAttachmentsByIds([...attachmentIds, attachmentIds[0], '  ']);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM attachments').get() as any).n, 1);
  assert.equal((f.sqlite.prepare("SELECT id FROM attachments WHERE id = 'att-other'").get() as any).id, 'att-other');
});

test('multi-chunk bulk send operations execute one db.batch call and preserve behavior', async (ctx) => {
  const f = createFixture(ctx);
  const sendIds = f.seedSends(250);
  const idsWithOtherAndDupes = [...sendIds, sendIds[0], 'send-other', ''];

  // 10. getSendsByIds (chunkSize = 99 -> 3 chunks for 251 unique IDs)
  f.resetStats();
  const loaded: Send[] = await f.storage.getSendsByIds(idsWithOtherAndDupes, owner);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directAllCalls, 0);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(loaded.length, 250);
  assert.deepEqual(loaded.map((s) => s.id).sort(), [...sendIds].sort());

  // 11. bulkDeleteSends (chunkSize = 99 -> 3 chunks for 251 unique IDs)
  f.resetStats();
  f.resetRevisionCalls();
  assert.equal(await f.storage.bulkDeleteSends(idsWithOtherAndDupes, owner), revision);
  assert.equal(f.stats.batchCalls, 1);
  assert.deepEqual(f.stats.batchSizes, [3]);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(f.getRevisionCalls(), 1);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM sends WHERE user_id = ?').get(owner) as any).n, 0);
  assert.equal((f.sqlite.prepare("SELECT COUNT(*) AS n FROM sends WHERE id = 'send-other'").get() as any).n, 1);
});

test('empty and whitespace-only ID inputs never call db.batch([]) and preserve return values', async (ctx) => {
  const f = createFixture(ctx);
  const blank = [' ', ''];

  // Empty arrays
  assert.equal(await f.storage.bulkSoftDeleteCiphers([], owner), null);
  assert.equal(await f.storage.bulkRestoreCiphers([], owner), null);
  assert.equal(await f.storage.bulkDeleteCiphers([], owner), null);
  assert.deepEqual(await f.storage.getCiphersByIds([], owner), []);
  assert.equal(await f.storage.bulkMoveCiphers([], 'folder-1', owner), null);
  assert.equal(await f.storage.bulkArchiveCiphers([], owner), null);
  assert.equal(await f.storage.bulkUnarchiveCiphers([], owner), null);
  assert.equal(await f.storage.bulkDeleteAttachmentsByIds([]), undefined);
  assert.equal((await f.storage.getAttachmentsByCipherIds([])).size, 0);
  assert.deepEqual(await f.storage.getSendsByIds([], owner), []);
  assert.equal(await f.storage.bulkDeleteSends([], owner), null);
  assert.equal(f.stats.batchCalls, 0);
  assert.equal(f.getRevisionCalls(), 0);

  // Whitespace-only arrays
  assert.equal(await f.storage.bulkSoftDeleteCiphers(blank, owner), null);
  assert.equal(await f.storage.bulkRestoreCiphers(blank, owner), null);
  assert.equal(await f.storage.bulkDeleteCiphers(blank, owner), null);
  assert.deepEqual(await f.storage.getCiphersByIds(blank, owner), []);
  assert.equal(await f.storage.bulkArchiveCiphers(blank, owner), null);
  assert.equal(await f.storage.bulkUnarchiveCiphers(blank, owner), null);
  assert.equal(await f.storage.bulkDeleteAttachmentsByIds(blank), undefined);
  assert.deepEqual(await f.storage.getSendsByIds(blank, owner), []);
  assert.equal(await f.storage.bulkDeleteSends(blank, owner), null);
  assert.equal(f.stats.batchCalls, 0);
  assert.equal(f.getRevisionCalls(), 0);

  // bulkMoveCiphers preserves historical behavior: skips D1 batch writes on whitespace-only IDs
  // while still updating revision date
  assert.equal(await f.storage.bulkMoveCiphers(blank, 'folder-1', owner), revision);
  assert.equal(f.stats.batchCalls, 0);
  assert.equal(f.stats.directRunCalls, 0);
  assert.equal(f.getRevisionCalls(), 1);
});
