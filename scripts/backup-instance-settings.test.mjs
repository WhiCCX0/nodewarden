import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { ensureStorageSchema } from '../src/services/storage-schema.ts';
import { buildBackupArchive, INSTANCE_SERVICE_KEYS } from '../src/services/backup-archive.ts';
import { importBackupArchiveBytes } from '../src/services/backup-import.ts';

async function fixture(ctx) {
  const sql = new DatabaseSync(':memory:');
  ctx.after(() => sql.close());
  const DB = {
    prepare(text) {
      let values = [];
      return {
        bind(...args) { values = args; return this; },
        async run() { return { success: true, meta: { changes: sql.prepare(text).run(...values).changes } }; },
        async all() { return { success: true, results: sql.prepare(text).all(...values) }; },
        async first() { return sql.prepare(text).get(...values) ?? null; },
      };
    },
    async batch(entries) {
      sql.exec('BEGIN');
      try {
        const results = [];
        for (const entry of entries) results.push(await entry.run());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  await ensureStorageSchema(DB);
  return {
    DB, sql,
    set(key, value) { sql.prepare('INSERT OR REPLACE INTO config(key,value) VALUES (?,?)').run(key, value); },
    get(key) { return sql.prepare('SELECT value FROM config WHERE key=?').get(key)?.value; },
  };
}

for (const configured of [false, true]) {
  test('instance settings stay local when restoring to a ' + (configured ? 'configured' : 'fresh') + ' target', async (ctx) => {
    const source = await fixture(ctx);
    const target = await fixture(ctx);
    source.set('sample-setting', 'portable');
    target.set('retired-setting', 'obsolete');
    for (const key of INSTANCE_SERVICE_KEYS) {
      source.set(key, 'source-fixture');
      if (configured) target.set(key, 'target-fixture');
    }
    source.sql.exec(`
      INSERT INTO users(id,email,master_password_hash,key,kdf_type,kdf_iterations,security_stamp,role,created_at,updated_at)
        VALUES ('u','sample@example.invalid','placeholder','sample',0,1,'demo','admin','2026-01-01','2026-01-01');
      INSERT INTO folders(id,user_id,name,created_at,updated_at)
        VALUES ('f','u','sample-folder','2026-01-01','2026-01-01');
      INSERT INTO ciphers(id,user_id,folder_id,type,name,data,created_at,updated_at)
        VALUES ('c','u','f',1,'sample-item','{}','2026-01-01','2026-01-01');`);
    const archive = await buildBackupArchive(source, new Date(0), { includeAttachments: false });
    const files = unzipSync(archive.bytes);
    const db = JSON.parse(new TextDecoder().decode(files['db.json']));
    assert.ok(!db.config.some(row => INSTANCE_SERVICE_KEYS.includes(row.key)));
    // An older exporter may have included its own instance settings.
    if (configured) {
      const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']));
      for (const key of INSTANCE_SERVICE_KEYS) db.config.push({ key, value: 'legacy-fixture' });
      manifest.tableCounts.config = db.config.length;
      files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
      files['db.json'] = new TextEncoder().encode(JSON.stringify(db));
    }
    const result = await importBackupArchiveBytes(configured ? zipSync(files) : archive.bytes, target, 'u', false);
    for (const table of ['users', 'folders', 'ciphers']) assert.equal(result.result.imported[table], 1);
    assert.equal(target.sql.prepare('SELECT name FROM ciphers WHERE folder_id=?').get('f').name, 'sample-item');
    assert.equal(target.get('sample-setting'), 'portable');
    assert.equal(target.get('retired-setting'), undefined);
    assert.deepEqual(target.sql.prepare('PRAGMA foreign_key_check').all(), []);
    for (const key of INSTANCE_SERVICE_KEYS) assert.equal(target.get(key), configured ? 'target-fixture' : undefined);
  });
}
