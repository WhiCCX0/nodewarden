import assert from 'node:assert/strict';
import test from 'node:test';
import { buildVaultImportPayload } from '../webapp/src/hooks/useVaultSendActions';
import {
  buildCipherImportPayload,
  encryptFolderImportName,
  type CiphersImportPayload,
} from '../webapp/src/lib/api/vault';
import { importCipherToDraft } from '../webapp/src/lib/app-support';
import { bytesToBase64, decryptStr, sha256Base64 } from '../webapp/src/lib/crypto';
import { t as translate } from '../webapp/src/lib/i18n';
import type { SessionState } from '../webapp/src/lib/types';

function makeSession(seed: number): { session: SessionState; enc: Uint8Array; mac: Uint8Array } {
  const enc = new Uint8Array(32).map((_, idx) => (seed * 31 + idx) & 0xff);
  const mac = new Uint8Array(32).map((_, idx) => (seed * 67 + idx + 7) & 0xff);
  const session = {
    symEncKey: bytesToBase64(enc),
    symMacKey: bytesToBase64(mac),
  } as SessionState;
  return { session, enc, mac };
}

test('buildVaultImportPayload preserves folder deduplication, relationship precedence, ordering, and round-trip equivalence', async () => {
  const { session, enc, mac } = makeSession(11);

  const payload: CiphersImportPayload = {
    folders: [
      { id: 'f-empty', name: '   ' },
      { id: 'f-work-1', name: 'Work' },
      { id: 'f-personal', name: 'Personal' },
      { id: 'f-work-2', name: 'Work' },
      { id: 'f-finance', name: 'Finance' },
    ],
    folderRelationships: [
      // Cipher 0: first relation points to an empty folder (invalid), second points to Finance (valid), third points to Work (ignored)
      { key: 0, value: 0 },
      { key: 0, value: 4 },
      { key: 0, value: 1 },
      // Cipher 1: out-of-range folder index -> falls back to folderId ('f-work-2' -> deduplicated index 0)
      { key: 1, value: 99 },
    ],
    ciphers: [
      {
        id: 'src-login-0',
        type: 1,
        name: 'GitHub',
        notes: 'Primary account',
        favorite: true,
        reprompt: 1,
        login: {
          username: 'octocat',
          password: 'login-value-0',
          totp: 'otpauth://totp/example',
          uris: [
            { uri: 'https://Example.com/login', match: 0 },
            { uri: 'https://example.com/login', match: 1 },
            { uri: 'https://api.example.com', match: 3 },
          ],
        },
        fields: [
          { name: 'Env', value: 'prod', type: 0 },
          { name: 'Pin', value: '4242', type: 1 },
          { name: '', value: '', type: 0 },
        ],
      },
      {
        id: 'src-card-1',
        type: 3,
        name: 'Corporate Card',
        folderId: 'f-work-2',
        card: {
          cardholderName: 'Ada Lovelace',
          number: '4111111111111111',
          brand: 'Visa',
          expMonth: '12',
          expYear: '2030',
          code: '123',
        },
      },
      {
        id: 'src-note-2',
        type: 2,
        name: 'Recovery Notes',
        notes: 'Keep safe',
        folder: 'Personal',
      },
      {
        id: 'src-ssh-3',
        type: 5,
        name: 'Deploy Key',
        sshKey: {
          privateKey: 'private-key-material',
          publicKey: 'ssh-ed25519 AAAA',
          keyFingerprint: 'SHA256:abc123',
        },
      },
    ],
  };

  const result = await buildVaultImportPayload(session, payload, {
    folderMode: 'original',
    targetFolderId: null,
  });

  // Folders deduplicated in original order: Work (0), Personal (1), Finance (2)
  assert.equal(result.folders.length, 3);
  const decryptedFolders = await Promise.all(
    result.folders.map((folder) => decryptStr(String((folder as Record<string, unknown>).name), enc, mac))
  );
  assert.deepEqual(decryptedFolders, ['Work', 'Personal', 'Finance']);

  // Folder relationships preserve precedence and fallbacks
  assert.deepEqual(result.folderRelationships, [
    { key: 0, value: 2 }, // Finance (first valid relation)
    { key: 1, value: 0 }, // Work via legacy folderId 'f-work-2'
    { key: 2, value: 1 }, // Personal via folder name fallback
  ]);

  // Ciphers preserve exact order and sourceId
  assert.equal(result.ciphers.length, 4);
  assert.deepEqual(
    result.ciphers.map((cipher) => (cipher as Record<string, unknown>).id),
    ['src-login-0', 'src-card-1', 'src-note-2', 'src-ssh-3']
  );

  // Round-trip verify login cipher fields, URIs, URI deduplication order, checksums, and custom fields
  const loginCipher = result.ciphers[0] as Record<string, any>;
  assert.equal(loginCipher.type, 1);
  assert.equal(loginCipher.favorite, true);
  assert.equal(loginCipher.reprompt, 1);
  assert.equal(await decryptStr(loginCipher.name, enc, mac), 'GitHub');
  assert.equal(await decryptStr(loginCipher.notes, enc, mac), 'Primary account');
  assert.equal(await decryptStr(loginCipher.login.username, enc, mac), 'octocat');
  assert.equal(await decryptStr(loginCipher.login.password, enc, mac), 'login-value-0');
  assert.equal(await decryptStr(loginCipher.login.totp, enc, mac), 'otpauth://totp/example');

  assert.equal(loginCipher.login.uris.length, 2);
  assert.equal(await decryptStr(loginCipher.login.uris[0].uri, enc, mac), 'https://Example.com/login');
  assert.equal(
    await decryptStr(loginCipher.login.uris[0].uriChecksum, enc, mac),
    await sha256Base64('https://Example.com/login')
  );
  assert.equal(loginCipher.login.uris[0].match, 0);
  assert.equal(await decryptStr(loginCipher.login.uris[1].uri, enc, mac), 'https://api.example.com');
  assert.equal(
    await decryptStr(loginCipher.login.uris[1].uriChecksum, enc, mac),
    await sha256Base64('https://api.example.com')
  );
  assert.equal(loginCipher.login.uris[1].match, 3);

  assert.equal(loginCipher.fields.length, 2);
  assert.equal(await decryptStr(loginCipher.fields[0].name, enc, mac), 'Env');
  assert.equal(await decryptStr(loginCipher.fields[0].value, enc, mac), 'prod');
  assert.equal(loginCipher.fields[0].type, 0);
  assert.equal(await decryptStr(loginCipher.fields[1].name, enc, mac), 'Pin');
  assert.equal(await decryptStr(loginCipher.fields[1].value, enc, mac), '4242');
  assert.equal(loginCipher.fields[1].type, 1);

  // Round-trip verify card cipher
  const cardCipher = result.ciphers[1] as Record<string, any>;
  assert.equal(await decryptStr(cardCipher.name, enc, mac), 'Corporate Card');
  assert.equal(await decryptStr(cardCipher.card.cardholderName, enc, mac), 'Ada Lovelace');
  assert.equal(await decryptStr(cardCipher.card.number, enc, mac), '4111111111111111');
  assert.equal(await decryptStr(cardCipher.card.code, enc, mac), '123');

  // Round-trip verify secure note cipher
  const noteCipher = result.ciphers[2] as Record<string, any>;
  assert.equal(await decryptStr(noteCipher.name, enc, mac), 'Recovery Notes');
  assert.equal(await decryptStr(noteCipher.notes, enc, mac), 'Keep safe');
  assert.deepEqual(noteCipher.secureNote, { type: 0 });

  // Round-trip verify sshKey cipher
  const sshCipher = result.ciphers[3] as Record<string, any>;
  assert.equal(await decryptStr(sshCipher.sshKey.privateKey, enc, mac), 'private-key-material');
  assert.equal(await decryptStr(sshCipher.sshKey.publicKey, enc, mac), 'ssh-ed25519 AAAA');
  assert.equal(await decryptStr(sshCipher.sshKey.keyFingerprint, enc, mac), 'SHA256:abc123');
  assert.equal(sshCipher.sshKey.fingerprint, sshCipher.sshKey.keyFingerprint);
});

test('buildVaultImportPayload supports target and none folder modes while preserving order and sourceId', async () => {
  const { session, enc, mac } = makeSession(23);
  const payload: CiphersImportPayload = {
    folders: [{ id: 'f-1', name: 'Imported' }],
    folderRelationships: [{ key: 0, value: 0 }],
    ciphers: [
      { id: 'c-1', type: 1, name: 'First', login: { username: 'u1', password: 'p1' } },
      { id: 'c-2', type: 1, name: 'Second', login: { username: 'u2', password: 'p2' } },
    ],
  };

  const targetResult = await buildVaultImportPayload(session, payload, {
    folderMode: 'target',
    targetFolderId: 'existing-folder-42',
  });
  assert.deepEqual(targetResult.folders, []);
  assert.deepEqual(targetResult.folderRelationships, []);
  assert.deepEqual(
    targetResult.ciphers.map((c) => ({ id: (c as any).id, folderId: (c as any).folderId })),
    [
      { id: 'c-1', folderId: 'existing-folder-42' },
      { id: 'c-2', folderId: 'existing-folder-42' },
    ]
  );
  assert.equal(await decryptStr(String((targetResult.ciphers[0] as any).name), enc, mac), 'First');
  assert.equal(await decryptStr(String((targetResult.ciphers[1] as any).name), enc, mac), 'Second');

  const noneResult = await buildVaultImportPayload(session, payload, {
    folderMode: 'none',
    targetFolderId: 'ignored-folder',
  });
  assert.deepEqual(noneResult.folders, []);
  assert.deepEqual(noneResult.folderRelationships, []);
  assert.deepEqual(
    noneResult.ciphers.map((c) => ({ id: (c as any).id, folderId: (c as any).folderId })),
    [
      { id: 'c-1', folderId: null },
      { id: 'c-2', folderId: null },
    ]
  );
});

test('buildCipherImportPayload rejects unlabelled custom fields with txt_field_label_is_required', async () => {
  const { session } = makeSession(37);
  const draft = importCipherToDraft(
    {
      type: 1,
      name: 'Broken Custom Field',
    },
    null
  );
  draft.customFields = [{ label: '   ', value: 'orphan-value', type: 0 }];

  await assert.rejects(
    () => buildCipherImportPayload(session, draft),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, translate('txt_field_label_is_required'));
      return true;
    }
  );
});

test('a failed import stops workers from starting more ciphers', async (ctx) => {
  const { session } = makeSession(47);
  const ciphers = Array.from({ length: 100 }, (_, i) => ({ type: 2, name: 'Note ' + i }));

  // Keep the failure and the other workers' completions in the same microtask queue.
  ctx.mock.method(crypto.subtle, 'importKey', async () => ({} as CryptoKey));
  ctx.mock.method(crypto.subtle, 'sign', async () => new ArrayBuffer(32));
  let started = 0;
  ctx.mock.method(crypto.subtle, 'encrypt', async () => {
    if (++started === 1) throw new Error('item encryption failed');
    return new ArrayBuffer(16);
  });

  await assert.rejects(
    buildVaultImportPayload(
      session,
      { ciphers, folders: [], folderRelationships: [] },
      { folderMode: 'none', targetFolderId: null }
    ),
    /item encryption failed/
  );
  const atFailure = started;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(atFailure < ciphers.length);
  assert.equal(started, atFailure);
});

test('buildVaultImportPayload calls crypto.subtle.importKey at most twice for a multi-item, multi-folder import', async (ctx) => {
  const { session, enc, mac } = makeSession(53);
  const folderCount = 20;
  const cipherCount = 60;

  const folders = Array.from({ length: folderCount }, (_, idx) => ({
    id: `folder-${idx}`,
    name: `Folder ${idx}`,
  }));
  const ciphers = Array.from({ length: cipherCount }, (_, idx) => ({
    id: `cipher-${idx}`,
    type: 1,
    name: `Login ${idx}`,
    notes: `Notes for item ${idx}`,
    login: {
      username: `user${idx}@example.test`,
      password: `pass-value-${idx}`,
      totp: '',
      uris: [{ uri: `https://service-${idx}.example.test/login`, match: 0 }],
    },
    fields: [{ name: 'Region', value: `zone-${idx % 4}`, type: 0 }],
  }));
  const folderRelationships = ciphers.map((_, idx) => ({
    key: idx,
    value: idx % folderCount,
  }));

  let importKeyCalls = 0;
  const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
  ctx.mock.method(crypto.subtle, 'importKey', (...args: Parameters<SubtleCrypto['importKey']>) => {
    importKeyCalls += 1;
    return originalImportKey(...args);
  });

  const result = await buildVaultImportPayload(
    session,
    { folders, ciphers, folderRelationships },
    { folderMode: 'original', targetFolderId: null }
  );

  assert.equal(result.folders.length, folderCount);
  assert.equal(result.ciphers.length, cipherCount);
  assert.equal(result.folderRelationships.length, cipherCount);
  assert.equal(
    importKeyCalls,
    2,
    `Expected exactly 2 crypto.subtle.importKey calls (AES-CBC + HMAC-SHA256), got ${importKeyCalls}`
  );

  // Spot check first and last cipher round-trip decryption
  assert.equal(await decryptStr(String((result.ciphers[0] as any).name), enc, mac), 'Login 0');
  assert.equal(await decryptStr(String((result.ciphers[cipherCount - 1] as any).name), enc, mac), `Login ${cipherCount - 1}`);
});

test('encryptFolderImportName and buildCipherImportPayload remain backward compatible without decodedKeys', async () => {
  const { session, enc, mac } = makeSession(71);
  const encryptedFolder = await encryptFolderImportName(session, 'Standalone Folder');
  assert.equal(await decryptStr(encryptedFolder, enc, mac), 'Standalone Folder');

  const draft = importCipherToDraft(
    {
      type: 1,
      name: 'Standalone Login',
      login: { username: 'alice', password: 'pw', uris: [{ uri: 'https://standalone.test' }] },
    },
    null
  );
  const cipherPayload = (await buildCipherImportPayload(session, draft)) as Record<string, any>;
  assert.equal(await decryptStr(cipherPayload.name, enc, mac), 'Standalone Login');
  assert.equal(await decryptStr(cipherPayload.login.username, enc, mac), 'alice');
});
