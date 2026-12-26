import { strict as assert } from 'node:assert';
import test from 'node:test';
import { createBackupDestinationRecord } from '../shared/backup-schema';
import { normalizeEquivalentDomain } from '../shared/domain-normalize';
import { trimTrailingChar } from '../shared/trim-trailing';
import { remoteBackupFileExists } from '../src/services/backup-uploader';
import { normalizeAuthenticationResponse, normalizeRegistrationResponse } from '../src/utils/account-passkeys';

test('suffix trimming leaves internal separators and unrelated characters intact', () => {
  for (const char of ['.', '/', '=']) {
    assert.equal(trimTrailingChar('', char), '');
    assert.equal(trimTrailingChar(char.repeat(3), char), '');
    const value = char + 'one' + char + 'two';
    assert.equal(trimTrailingChar(value, char), value);
    assert.equal(trimTrailingChar(value + char.repeat(3), char), value);
  }
});

test('domain normalization preserves public suffix and wildcard semantics', () => {
  assert.equal(normalizeEquivalentDomain('https://www.example.org./path'), 'example.org');
  assert.equal(normalizeEquivalentDomain('*.example.co.uk...'), 'example.co.uk');
  assert.equal(normalizeEquivalentDomain('co.uk.'), '');
});

test('both WebAuthn response types convert base64 to unpadded base64url', () => {
  const input = { id: 'YQ==', rawId: '+/8=', response: {
    clientDataJSON: 'e30=', signature: 'YWI=', authenticatorData: 'ab-_', attestationObject: 'YQ==',
  } };
  for (const result of [normalizeAuthenticationResponse(input), normalizeRegistrationResponse(input)]) {
    assert.ok(result);
    assert.equal(result.id, 'YQ');
    assert.equal(result.rawId, '-_8');
    assert.equal(result.response.clientDataJSON, 'e30');
    assert.equal(result.response.authenticatorData, 'ab-_');
  }
});

test('WebDAV and S3 keep path separators, bucket placement and escaping', async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    urls.push(String(url));
    return new Response(null, { status: 200 });
  });
  const dav = createBackupDestinationRecord('webdav', 1);
  Object.assign(dav.destination, { baseUrl: 'https://example.org/dav///', remotePath: '/dir/', username: 'test', password: 'example' });
  const s3 = createBackupDestinationRecord('s3', 2);
  Object.assign(s3.destination, { endpoint: 'https://example.org/store///', bucket: 'bucket', accessKeyId: 'test', secretAccessKey: 'example' });
  await remoteBackupFileExists(dav, 'a b.zip');
  await remoteBackupFileExists(s3, 'a b.zip');
  Object.assign(s3.destination, { addressingStyle: 'virtual-hosted-style' });
  await remoteBackupFileExists(s3, 'a b.zip');
  assert.deepEqual(urls, ['https://example.org/dav/dir/a%20b.zip', 'https://example.org/store/bucket/a%20b.zip', 'https://bucket.example.org/store/a%20b.zip']);
});
