import { strict as assert } from 'node:assert';
import test from 'node:test';
import { encryptBw, hkdfExpand } from '../webapp/src/lib/crypto';
import { loadProfileSnapshot, saveProfileSnapshot, saveSession } from '../webapp/src/lib/api/auth';
import {
  clearOfflineUnlockRecord, loadOfflineProfileSnapshot, saveOfflineUnlockRecord, unlockOfflineVaultWithMasterKey,
} from '../webapp/src/lib/offline-auth';

test('session, profile and offline snapshots exclude transient credentials and nested account keys', async (t) => {
  const data = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  const email = 'sample@example.test';
  const master = crypto.getRandomValues(new Uint8Array(32));
  const keys = crypto.getRandomValues(new Uint8Array(64));
  const wrapped = await encryptBw(keys, await hkdfExpand(master, 'enc', 32), await hkdfExpand(master, 'mac', 32));
  const profile = {
    id: 'example', name: 'Example', email, role: 'user' as const, key: wrapped, masterPasswordHint: 'reminder',
    privateKey: 'unused-private', accountKeys: { publicKeyEncryptionKeyPair: { wrappedPrivateKey: 'unused-copy' } },
  };
  const session = { email, authMode: 'token' as const, accessToken: 'transient-access', refreshToken: 'transient-refresh' };
  saveSession(session);
  saveProfileSnapshot(profile);
  saveOfflineUnlockRecord({ email, profile, profileKey: wrapped, kdfIterations: 600000 });
  assert.equal(data.size, 3);
  const snapshots = [...data.values()].map(value => JSON.parse(value));
  assert.deepEqual(snapshots.find(value => value.authMode), { email, authMode: 'token' });
  assert.equal(loadProfileSnapshot(email)?.masterPasswordHint, 'reminder');
  const pair = [...data].find(([, value]) => JSON.parse(value).profileKey);
  assert.ok(pair);
  const [name, json] = pair;
  const record = JSON.parse(json);
  assert.equal(record.profileKey, wrapped);
  assert.equal(record.profile.key, '');
  assert.equal(record.profile.privateKey, null);
  assert.equal([...data.values()].some(value => /unused-|transient-|accountKeys/.test(value)), false, 'extra credential fields stored');
  assert.equal(loadOfflineProfileSnapshot('different@example.test'), null);

  data.set(name, JSON.stringify({ ...record, profile: { ...record.profile, accountKeys: profile.accountKeys } }));
  const denied = t.mock.method(localStorage, 'setItem', () => { throw new Error('read-only'); });
  assert.equal(loadOfflineProfileSnapshot(email)?.id, profile.id);
  assert.equal(denied.mock.callCount(), 1);
  denied.mock.restore();
  const unlocked = await unlockOfflineVaultWithMasterKey(session, null, master);
  assert.equal(unlocked.session.symEncKey, Buffer.from(keys.slice(0, 32)).toString('base64'));
  assert.equal(unlocked.session.symMacKey, Buffer.from(keys.slice(32)).toString('base64'));
  assert.equal(unlocked.session.accessToken, undefined);
  assert.equal(unlocked.session.refreshToken, undefined);
  assert.equal(unlocked.profile.accountKeys, undefined);
  assert.deepEqual(JSON.parse(data.get(name)!), record);
  const writes = t.mock.method(localStorage, 'setItem');
  assert.equal(loadOfflineProfileSnapshot(email)?.id, profile.id);
  assert.equal(writes.mock.callCount(), 0);
  clearOfflineUnlockRecord();
  assert.equal(loadOfflineProfileSnapshot(email), null);
});
