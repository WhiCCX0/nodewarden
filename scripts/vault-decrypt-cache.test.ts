import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { bytesToBase64, encryptBw } from '../webapp/src/lib/crypto';
import type { Cipher, Folder } from '../webapp/src/lib/types';
import {
  buildVaultDecryptScopeKey,
  createVaultDecryptCache,
  decryptVaultCore,
  mergeIncrementalVaultDecrypt,
  planIncrementalVaultDecrypt,
  type DecryptVaultCoreResult,
  type VaultDecryptCache,
} from '../webapp/src/lib/vault-decrypt';

const encKeyA = new Uint8Array(32).fill(11);
const macKeyA = new Uint8Array(32).fill(22);
const encKeyAB64 = bytesToBase64(encKeyA);
const macKeyAB64 = bytesToBase64(macKeyA);

const encKeyB = new Uint8Array(32).fill(33);
const macKeyB = new Uint8Array(32).fill(44);
const encKeyBB64 = bytesToBase64(encKeyB);
const macKeyBB64 = bytesToBase64(macKeyB);

const encryptWithA = (value: string) => encryptBw(new TextEncoder().encode(value), encKeyA, macKeyA);
const encryptWithB = (value: string) => encryptBw(new TextEncoder().encode(value), encKeyB, macKeyB);

async function makeEncryptedFolder(
  id: string,
  plainName: string,
  revisionDate = '2026-10-04T00:00:00.000Z',
  encryptFn = encryptWithA
): Promise<Folder> {
  return {
    id,
    name: await encryptFn(plainName),
    revisionDate,
    creationDate: '2026-10-01T00:00:00.000Z',
  };
}

async function makeEncryptedCipher(
  id: string,
  plainName: string,
  options: {
    revisionDate?: string;
    folderId?: string | null;
    favorite?: boolean;
    deletedDate?: string | null;
    archivedDate?: string | null;
    reprompt?: number;
    organizationId?: string | null;
    key?: string | null;
    encryptFn?: (value: string) => Promise<string>;
  } = {}
): Promise<Cipher> {
  const encryptFn = options.encryptFn ?? encryptWithA;
  const cipher: Cipher & { organizationId?: string | null } = {
    id,
    type: 1,
    name: await encryptFn(plainName),
    notes: await encryptFn(`notes-${id}`),
    key: options.key ?? null,
    folderId: options.folderId ?? null,
    favorite: options.favorite ?? false,
    deletedDate: options.deletedDate ?? null,
    archivedDate: options.archivedDate ?? null,
    reprompt: options.reprompt ?? 0,
    revisionDate: options.revisionDate === undefined ? '2026-10-04T00:00:00.000Z' : options.revisionDate,
    creationDate: '2026-10-01T00:00:00.000Z',
    login: {
      username: await encryptFn(`user-${id}`),
      password: await encryptFn(`pass-${id}`),
    },
  };
  if (options.organizationId !== undefined) {
    cipher.organizationId = options.organizationId;
  }
  return cipher;
}

async function runIncrementalDecrypt(
  cache: VaultDecryptCache,
  vaultCacheKey: string,
  symEncKeyB64: string,
  symMacKeyB64: string,
  folders: Folder[],
  ciphers: Cipher[]
) {
  const scopeKey = buildVaultDecryptScopeKey(vaultCacheKey, symEncKeyB64, symMacKeyB64);
  const plan = planIncrementalVaultDecrypt(cache, scopeKey, folders, ciphers);
  let workerCalls = 0;
  let decryptedMisses: DecryptVaultCoreResult = { folders: [], ciphers: [], keyMismatchCipherIds: [], uriChecksumCipherIds: [] };
  if (plan.missFolders.length > 0 || plan.missCiphers.length > 0) {
    workerCalls += 1;
    decryptedMisses = await decryptVaultCore({
      folders: plan.missFolders,
      ciphers: plan.missCiphers,
      symEncKeyB64,
      symMacKeyB64,
    });
  }
  const merged = mergeIncrementalVaultDecrypt(plan, decryptedMisses);
  return {
    ...merged,
    workerCalls,
    decryptedFolderCount: plan.missFolders.length,
    decryptedCipherCount: plan.missCiphers.length,
  };
}

test('incremental vault decrypt cache reuses unchanged items, evicts deletes, and preserves order', async () => {
  const folder1 = await makeEncryptedFolder('f-1', 'Work');
  const folder2 = await makeEncryptedFolder('f-2', 'Personal');
  const cipher1 = await makeEncryptedCipher('c-1', 'Alpha', { folderId: 'f-1' });
  const cipher2 = await makeEncryptedCipher('c-2', 'Beta', { folderId: 'f-2' });
  const cipher3 = await makeEncryptedCipher('c-3', 'Gamma');

  let cache = createVaultDecryptCache();

  // Initial decrypt: all items are cache misses.
  const initial = await runIncrementalDecrypt(
    cache,
    'user-1',
    encKeyAB64,
    macKeyAB64,
    [folder1, folder2],
    [cipher1, cipher2, cipher3]
  );
  cache = initial.cache;
  assert.equal(initial.workerCalls, 1);
  assert.equal(initial.decryptedFolderCount, 2);
  assert.equal(initial.decryptedCipherCount, 3);
  assert.deepEqual(initial.result.folders.map((f) => f.decName), ['Work', 'Personal']);
  assert.deepEqual(initial.result.ciphers.map((c) => c.decName), ['Alpha', 'Beta', 'Gamma']);

  // Single-cipher edit: only the edited cipher decrypts; unchanged references are preserved.
  const editedCipher2 = await makeEncryptedCipher('c-2', 'Beta Updated', {
    folderId: 'f-2',
    revisionDate: '2026-10-04T00:01:00.000Z',
  });
  const afterEdit = await runIncrementalDecrypt(
    cache,
    'user-1',
    encKeyAB64,
    macKeyAB64,
    [folder1, folder2],
    [cipher1, editedCipher2, cipher3]
  );
  cache = afterEdit.cache;
  assert.equal(afterEdit.workerCalls, 1);
  assert.equal(afterEdit.decryptedFolderCount, 0);
  assert.equal(afterEdit.decryptedCipherCount, 1);
  assert.equal(afterEdit.result.folders[0], initial.result.folders[0]);
  assert.equal(afterEdit.result.folders[1], initial.result.folders[1]);
  assert.equal(afterEdit.result.ciphers[0], initial.result.ciphers[0]);
  assert.notEqual(afterEdit.result.ciphers[1], initial.result.ciphers[1]);
  assert.equal(afterEdit.result.ciphers[1].decName, 'Beta Updated');
  assert.equal(afterEdit.result.ciphers[2], initial.result.ciphers[2]);

  // Single-cipher deletion: zero worker calls, deleted entry evicted, remaining references stable.
  const afterDelete = await runIncrementalDecrypt(
    cache,
    'user-1',
    encKeyAB64,
    macKeyAB64,
    [folder1, folder2],
    [cipher1, cipher3]
  );
  cache = afterDelete.cache;
  assert.equal(afterDelete.workerCalls, 0);
  assert.equal(afterDelete.decryptedFolderCount, 0);
  assert.equal(afterDelete.decryptedCipherCount, 0);
  assert.equal(afterDelete.result.ciphers.length, 2);
  assert.equal(afterDelete.result.ciphers[0], initial.result.ciphers[0]);
  assert.equal(afterDelete.result.ciphers[1], initial.result.ciphers[2]);
  assert.equal(cache.ciphers.has('c-2'), false);
  assert.equal(cache.ciphers.size, 2);

  // Re-adding previously deleted cipher must decrypt (it was evicted).
  const afterReAdd = await runIncrementalDecrypt(
    cache,
    'user-1',
    encKeyAB64,
    macKeyAB64,
    [folder2, folder1],
    [cipher3, editedCipher2, cipher1]
  );
  assert.equal(afterReAdd.workerCalls, 1);
  assert.equal(afterReAdd.decryptedFolderCount, 0);
  assert.equal(afterReAdd.decryptedCipherCount, 1);
  // Exact input order is preserved even when items are reordered.
  assert.deepEqual(afterReAdd.result.folders.map((f) => f.id), ['f-2', 'f-1']);
  assert.equal(afterReAdd.result.folders[0], initial.result.folders[1]);
  assert.equal(afterReAdd.result.folders[1], initial.result.folders[0]);
  assert.deepEqual(afterReAdd.result.ciphers.map((c) => c.id), ['c-3', 'c-2', 'c-1']);
  assert.equal(afterReAdd.result.ciphers[0], initial.result.ciphers[2]);
  assert.equal(afterReAdd.result.ciphers[2], initial.result.ciphers[0]);
});

test('incremental vault decrypt cache invalidates on metadata changes without revisionDate change and on sync clones', async () => {
  const folder = await makeEncryptedFolder('f-1', 'Work');
  const cipher = await makeEncryptedCipher('c-1', 'Alpha', {
    folderId: 'f-1',
    favorite: false,
    deletedDate: null,
    archivedDate: null,
    reprompt: 0,
    organizationId: null,
  });

  const initial = await runIncrementalDecrypt(
    createVaultDecryptCache(),
    'user-1',
    encKeyAB64,
    macKeyAB64,
    [folder],
    [cipher]
  );
  let cache = initial.cache;

  // Fresh JSON-parsed clones from /api/sync with identical revisionDate + metadata should hit cache.
  const folderClone: Folder = { ...folder };
  const cipherClone: Cipher = { ...cipher, login: cipher.login ? { ...cipher.login } : null };
  const afterSyncClone = await runIncrementalDecrypt(
    cache,
    'user-1',
    encKeyAB64,
    macKeyAB64,
    [folderClone],
    [cipherClone]
  );
  cache = afterSyncClone.cache;
  assert.equal(afterSyncClone.workerCalls, 0);
  assert.equal(afterSyncClone.result.folders[0], initial.result.folders[0]);
  assert.equal(afterSyncClone.result.ciphers[0], initial.result.ciphers[0]);

  // Optimistic metadata mutations without revisionDate change must invalidate the affected cipher.
  const metadataMutations: Array<[string, Cipher]> = [
    ['password', { ...cipherClone, login: { ...cipherClone.login!, password: await encryptWithA('changed') } }],
    ['notes', { ...cipherClone, notes: await encryptWithA('changed note') }],
    ['favorite', { ...cipherClone, favorite: true }],
    ['folderId', { ...cipherClone, folderId: null }],
    ['deletedDate', { ...cipherClone, deletedDate: '2026-10-05T00:00:00.000Z' }],
    ['archivedDate', { ...cipherClone, archivedDate: '2026-10-05T00:00:00.000Z' }],
    ['reprompt', { ...cipherClone, reprompt: 1 }],
    ['organizationId', { ...cipherClone, organizationId: 'org-1' } as Cipher],
    ['name', { ...cipherClone, name: await encryptWithA('Alpha Renamed') }],
    ['empty revisionDate', { ...cipherClone, revisionDate: '' }],
  ];

  for (const [label, mutated] of metadataMutations) {
    const res = await runIncrementalDecrypt(
      cache,
      'user-1',
      encKeyAB64,
      macKeyAB64,
      [folderClone],
      [mutated]
    );
    assert.equal(res.decryptedCipherCount, 1, `expected cache miss when ${label} changes`);
    assert.notEqual(res.result.ciphers[0], initial.result.ciphers[0], `expected fresh decrypted object when ${label} changes`);
  }

  // Folder name change without revisionDate change must also invalidate the folder.
  const renamedFolder: Folder = { ...folderClone, name: await encryptWithA('Work Renamed') };
  const afterFolderRename = await runIncrementalDecrypt(
    cache,
    'user-1',
    encKeyAB64,
    macKeyAB64,
    [renamedFolder],
    [cipherClone]
  );
  assert.equal(afterFolderRename.decryptedFolderCount, 1);
  assert.equal(afterFolderRename.decryptedCipherCount, 0);
  assert.equal(afterFolderRename.result.folders[0].decName, 'Work Renamed');
  assert.equal(afterFolderRename.result.ciphers[0], initial.result.ciphers[0]);
});

test('pending URI repair survives cache hits, disappears on removal and is not stored on the cipher', async () => {
  const cipher = await makeEncryptedCipher('c-1', 'Test');
  cipher.login!.uris = [{ uri: await encryptWithA('https://example.test'), match: null }];
  const run = (cache: VaultDecryptCache, ciphers: Cipher[]) =>
    runIncrementalDecrypt(cache, 'u', encKeyAB64, macKeyAB64, [], ciphers);
  const first = await run(createVaultDecryptCache(), [cipher]);
  assert.deepEqual(first.result.uriChecksumCipherIds, ['c-1']);
  const hit = await run(first.cache, [structuredClone(cipher)]);
  assert.equal(hit.workerCalls, 0);
  assert.deepEqual(hit.result.uriChecksumCipherIds, ['c-1']);
  assert.equal('needsUriChecksumRepair' in hit.result.ciphers[0], false);
  const removed = await run(hit.cache, []);
  assert.deepEqual(removed.result.uriChecksumCipherIds, []);
});

test('incremental vault decrypt cache resets on scope key change (account switch, key rotation, or lock)', async () => {
  const folder = await makeEncryptedFolder('f-1', 'Work');
  const cipher = await makeEncryptedCipher('c-1', 'Alpha');

  const initial = await runIncrementalDecrypt(
    createVaultDecryptCache(),
    'user-1',
    encKeyAB64,
    macKeyAB64,
    [folder],
    [cipher]
  );

  // Account switch (vaultCacheKey changes) forces full re-decryption even with same object refs.
  const afterAccountSwitch = await runIncrementalDecrypt(
    initial.cache,
    'user-2',
    encKeyAB64,
    macKeyAB64,
    [folder],
    [cipher]
  );
  assert.equal(afterAccountSwitch.workerCalls, 1);
  assert.equal(afterAccountSwitch.decryptedFolderCount, 1);
  assert.equal(afterAccountSwitch.decryptedCipherCount, 1);
  assert.notEqual(afterAccountSwitch.result.ciphers[0], initial.result.ciphers[0]);

  // Key rotation (symEncKey / symMacKey changes) forces full re-decryption.
  const cipherWithKeyB = await makeEncryptedCipher('c-1', 'Alpha B', { encryptFn: encryptWithB });
  const afterKeyRotation = await runIncrementalDecrypt(
    initial.cache,
    'user-1',
    encKeyBB64,
    macKeyBB64,
    [folder],
    [cipherWithKeyB]
  );
  assert.equal(afterKeyRotation.workerCalls, 1);
  assert.equal(afterKeyRotation.decryptedFolderCount, 1);
  assert.equal(afterKeyRotation.decryptedCipherCount, 1);
  assert.equal(afterKeyRotation.result.ciphers[0].decName, 'Alpha B');

  // Lock clears the cache to an empty scope, forcing full re-decryption on next unlock.
  const lockedCache = createVaultDecryptCache();
  assert.equal(lockedCache.folders.size, 0);
  assert.equal(lockedCache.ciphers.size, 0);
  const afterUnlock = await runIncrementalDecrypt(
    lockedCache,
    'user-1',
    encKeyAB64,
    macKeyAB64,
    [folder],
    [cipher]
  );
  assert.equal(afterUnlock.workerCalls, 1);
  assert.equal(afterUnlock.decryptedFolderCount, 1);
  assert.equal(afterUnlock.decryptedCipherCount, 1);
});

test('1,000-cipher vault single-item edit decrypts 1 cipher in under 50 ms and beats full decryption', async () => {
  const count = 1000;
  const folders = [await makeEncryptedFolder('f-1', 'Main')];
  const baseCipher = await makeEncryptedCipher('c-template', 'Template', { folderId: 'f-1' });
  const ciphers: Cipher[] = Array.from({ length: count }, (_, idx) => ({
    ...baseCipher,
    id: `c-${idx}`,
  }));

  const fullStart = performance.now();
  const initial = await runIncrementalDecrypt(
    createVaultDecryptCache(),
    'user-1',
    encKeyAB64,
    macKeyAB64,
    folders,
    ciphers
  );
  const fullMs = performance.now() - fullStart;
  assert.equal(initial.decryptedCipherCount, count);

  const edited = await makeEncryptedCipher('c-500', 'Edited 500', {
    folderId: 'f-1',
    revisionDate: '2026-10-04T00:05:00.000Z',
  });
  const nextCiphers = ciphers.slice();
  nextCiphers[500] = edited;

  const editStart = performance.now();
  const afterEdit = await runIncrementalDecrypt(
    initial.cache,
    'user-1',
    encKeyAB64,
    macKeyAB64,
    folders,
    nextCiphers
  );
  const editMs = performance.now() - editStart;

  assert.equal(afterEdit.workerCalls, 1);
  assert.equal(afterEdit.decryptedFolderCount, 0);
  assert.equal(afterEdit.decryptedCipherCount, 1);
  assert.equal(afterEdit.result.ciphers[500].decName, 'Edited 500');
  assert.equal(afterEdit.result.ciphers[0], initial.result.ciphers[0]);
  assert.equal(afterEdit.result.ciphers[999], initial.result.ciphers[999]);
  assert.ok(
    editMs < 50 && editMs < fullMs,
    `expected incremental single-cipher edit (${editMs.toFixed(2)} ms) to be far faster than full decrypt (${fullMs.toFixed(2)} ms)`
  );

  // Single-cipher deletion at 1,000 ciphers performs 0 decrypt calls.
  const afterDelete = await runIncrementalDecrypt(
    afterEdit.cache,
    'user-1',
    encKeyAB64,
    macKeyAB64,
    folders,
    nextCiphers.filter((c) => c.id !== 'c-500')
  );
  assert.equal(afterDelete.workerCalls, 0);
  assert.equal(afterDelete.decryptedCipherCount, 0);
  assert.equal(afterDelete.result.ciphers.length, count - 1);
  assert.equal(afterDelete.cache.ciphers.size, count - 1);
});
