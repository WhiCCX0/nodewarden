import assert from 'node:assert/strict';
import test from 'node:test';

import { LIMITS } from '../src/config/limits';
import { handleCreateAttachment } from '../src/handlers/attachments';
import { handleAdminImportBackup } from '../src/handlers/backup';
import { handleRequest } from '../src/router';
import { MAX_BACKUP_ARCHIVE_BYTES } from '../src/services/backup-archive';
import { KV_MAX_OBJECT_BYTES } from '../src/services/blob-store';
import type { Env, User } from '../src/types';
import {
  DirectUploadStreamError,
  getMultipartRequestMaxBytes,
  parseBoundedMultipartFormData,
  parseDirectUploadPayload,
} from '../src/utils/direct-upload';
import { createAttachmentUploadToken, createSendFileUploadToken } from '../src/utils/jwt';

const SECRET = 'direct-upload-limits-test-secret-32-bytes';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const CIPHER_ID = '22222222-2222-4222-8222-222222222222';
const ATTACHMENT_ID = '33333333-3333-4333-8333-333333333333';
const SEND_ID = '44444444-4444-4444-8444-444444444444';
const FILE_ID = '55555555-5555-4555-8555-555555555555';

function createChunkedStream(
  totalBytes: number,
  chunkSize: number,
  fillByte = 0x61
): { stream: ReadableStream<Uint8Array>; getPulledBytes: () => number; wasCancelled: () => boolean } {
  let remaining = totalBytes;
  let pulledBytes = 0;
  let cancelled = false;
  const fullChunk = new Uint8Array(chunkSize);
  fullChunk.fill(fillByte);

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const nextSize = Math.min(remaining, chunkSize);
      const chunk = nextSize === chunkSize ? fullChunk : fullChunk.subarray(0, nextSize);
      remaining -= nextSize;
      pulledBytes += nextSize;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });

  return {
    stream,
    getPulledBytes: () => pulledBytes,
    wasCancelled: () => cancelled,
  };
}

function createMultipartChunkedStream(
  boundary: string,
  fieldName: string,
  fileName: string,
  fileBytes: number,
  chunkSize: number
): { stream: ReadableStream<Uint8Array>; getPulledBytes: () => number; wasCancelled: () => boolean } {
  const encoder = new TextEncoder();
  const header = encoder.encode(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`
  );
  const footer = encoder.encode(`\r\n--${boundary}--\r\n`);
  const fillChunk = new Uint8Array(chunkSize);
  fillChunk.fill(0x42);

  let phase: 'header' | 'body' | 'footer' | 'done' = 'header';
  let remaining = fileBytes;
  let pulledBytes = 0;
  let cancelled = false;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (phase === 'header') {
        phase = 'body';
        pulledBytes += header.byteLength;
        controller.enqueue(header);
        return;
      }
      if (phase === 'body') {
        if (remaining > 0) {
          const nextSize = Math.min(remaining, chunkSize);
          const chunk = nextSize === chunkSize ? fillChunk : fillChunk.subarray(0, nextSize);
          remaining -= nextSize;
          pulledBytes += nextSize;
          controller.enqueue(chunk);
          return;
        }
        phase = 'footer';
      }
      if (phase === 'footer') {
        phase = 'done';
        pulledBytes += footer.byteLength;
        controller.enqueue(footer);
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  return {
    stream,
    getPulledBytes: () => pulledBytes,
    wasCancelled: () => cancelled,
  };
}

async function consumeStream(stream: ReadableStream): Promise<number> {
  const reader = stream.getReader();
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) total += (value as Uint8Array).byteLength;
  }
  return total;
}

function createMockBlobStore() {
  const objects = new Map<string, number>();

  async function drainValue(value: unknown): Promise<number> {
    if (typeof value === 'string') return new TextEncoder().encode(value).byteLength;
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    if (value && typeof (value as ReadableStream).getReader === 'function') {
      return consumeStream(value as ReadableStream);
    }
    return 0;
  }

  const r2 = {
    async get(key: string) {
      const size = objects.get(key);
      if (size === undefined) return null;
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(Math.min(size, 16)));
            controller.close();
          },
        }),
        size,
        httpMetadata: { contentType: 'application/octet-stream' },
      };
    },
    async put(key: string, value: unknown) {
      const size = await drainValue(value);
      objects.set(key, size);
      return { key, size };
    },
    async delete(key: string) {
      objects.delete(key);
    },
  } as unknown as R2Bucket;

  const kv = {
    async getWithMetadata(key: string) {
      const size = objects.get(key);
      if (size === undefined) return { value: null, metadata: null };
      return { value: new ArrayBuffer(Math.min(size, 16)), metadata: { size } };
    },
    async put(key: string, value: unknown) {
      const size = await drainValue(value);
      objects.set(key, size);
    },
    async delete(key: string) {
      objects.delete(key);
    },
  } as unknown as KVNamespace;

  return { objects, r2, kv };
}

function createTestEnv(options: {
  attachmentSize?: number;
  sendFileSize?: number;
  sendFileName?: string;
  storageKind?: 'r2' | 'kv';
} = {}) {
  const {
    attachmentSize = 16,
    sendFileSize = 16,
    sendFileName = 'encrypted-send.bin',
    storageKind = 'r2',
  } = options;
  const { objects, r2, kv } = createMockBlobStore();
  const now = new Date().toISOString();

  const cipherRow = {
    id: CIPHER_ID,
    user_id: USER_ID,
    type: 1,
    folder_id: null,
    name: '2.encrypted',
    notes: null,
    favorite: 0,
    reprompt: 0,
    data: JSON.stringify({ name: '2.encrypted' }),
    key: null,
    attachments: JSON.stringify([ATTACHMENT_ID]),
    creation_date: now,
    revision_date: now,
    deleted_date: null,
    archived_date: null,
  };

  const attachmentRow = {
    id: ATTACHMENT_ID,
    cipher_id: CIPHER_ID,
    file_name: '2.encrypted-name',
    size: attachmentSize,
    size_name: `${attachmentSize} Bytes`,
    key: '2.encrypted-key',
  };

  const sendRow = {
    id: SEND_ID,
    user_id: USER_ID,
    type: 1,
    name: '2.encrypted-send',
    notes: null,
    data: JSON.stringify({
      id: FILE_ID,
      fileName: sendFileName,
      size: sendFileSize,
      sizeName: `${sendFileSize} Bytes`,
    }),
    key: '2.encrypted-send-key',
    password_hash: null,
    password_salt: null,
    password_iterations: null,
    auth_type: 0,
    emails: null,
    max_access_count: null,
    access_count: 0,
    disabled: 0,
    hide_email: 0,
    created_at: now,
    updated_at: now,
    expiration_date: null,
    deletion_date: new Date(Date.now() + 86_400_000).toISOString(),
  };

  const db = {
    prepare(sql: string) {
      const normalized = sql.replace(/\s+/g, ' ').trim().toUpperCase();
      return {
        bind(..._args: unknown[]) {
          return this;
        },
        async first() {
          if (normalized.includes('FROM ATTACHMENTS')) return attachmentRow;
          if (normalized.includes('FROM CIPHERS')) return cipherRow;
          if (normalized.includes('FROM SENDS')) return sendRow;
          if (normalized.includes('FROM RATE_LIMITS')) return null;
          return null;
        },
        async all() {
          if (normalized.includes('FROM ATTACHMENTS')) return { results: [attachmentRow] };
          return { results: [] };
        },
        async run() {
          return { success: true, meta: { changes: 1 } };
        },
      };
    },
    async batch() {
      return [];
    },
  } as unknown as D1Database;

  const env = {
    DB: db,
    JWT_SECRET: SECRET,
    NOTIFICATIONS_HUB: {
      idFromName(name: string) {
        return name;
      },
      get() {
        return {
          async fetch() {
            return new Response(null, { status: 204 });
          },
        };
      },
    },
    ...(storageKind === 'r2' ? { ATTACHMENTS: r2 } : { ATTACHMENTS_KV: kv }),
  } as unknown as Env;

  return { env, objects };
}

test('parseDirectUploadPayload: raw binary with Content-Length allows exact match and rejects mismatch/overflow', async () => {
  // Exact match
  {
    const { stream } = createChunkedStream(32, 16);
    const req = new Request('https://vault.example.test/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '32' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const parsed = await parseDirectUploadPayload(req, {
      expectedSize: 32,
      maxFileSize: 64,
      tooLargeMessage: 'Too large',
    });
    assert.ok(!(parsed instanceof Response));
    assert.equal(await consumeStream(parsed.body), 32);
    assert.equal(parsed.getStreamError?.(), null);
  }

  // Shorter stream than declared/expected
  {
    const { stream } = createChunkedStream(16, 8);
    const req = new Request('https://vault.example.test/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '32' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const parsed = await parseDirectUploadPayload(req, {
      expectedSize: 32,
      maxFileSize: 64,
      tooLargeMessage: 'Too large',
    });
    assert.ok(!(parsed instanceof Response));
    await assert.rejects(
      () => consumeStream(parsed.body),
      (err: unknown) => err instanceof DirectUploadStreamError && err.status === 400 && err.code === 'size_mismatch'
    );
    assert.equal(parsed.getStreamError?.()?.status, 400);
  }

  // Longer stream than expectedSize (aborts early)
  {
    const { stream, getPulledBytes } = createChunkedStream(1024, 16);
    const req = new Request('https://vault.example.test/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '32' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const parsed = await parseDirectUploadPayload(req, {
      expectedSize: 32,
      maxFileSize: 64,
      tooLargeMessage: 'Too large',
    });
    assert.ok(!(parsed instanceof Response));
    await assert.rejects(
      () => consumeStream(parsed.body),
      (err: unknown) => err instanceof DirectUploadStreamError && err.status === 400 && err.code === 'size_mismatch'
    );
    assert.ok(getPulledBytes() < 1024, 'should abort before draining full stream');
  }

  // Exceeds maxFileSize (when expectedSize equals maxFileSize) -> 413
  {
    const { stream, getPulledBytes } = createChunkedStream(1024, 16);
    const req = new Request('https://vault.example.test/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '64' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const parsed = await parseDirectUploadPayload(req, {
      expectedSize: 64,
      maxFileSize: 64,
      tooLargeMessage: 'Too large',
    });
    assert.ok(!(parsed instanceof Response));
    await assert.rejects(
      () => consumeStream(parsed.body),
      (err: unknown) => err instanceof DirectUploadStreamError && err.status === 413 && err.code === 'too_large'
    );
    assert.ok(getPulledBytes() <= 128, 'should abort promptly after exceeding maxFileSize');
  }
});

test('parseDirectUploadPayload: raw binary without Content-Length enforces expectedSize and maxFileSize', async () => {
  // Exact match
  {
    const { stream } = createChunkedStream(48, 16);
    const req = new Request('https://vault.example.test/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const parsed = await parseDirectUploadPayload(req, {
      expectedSize: 48,
      maxFileSize: 64,
      tooLargeMessage: 'Too large',
    });
    assert.ok(!(parsed instanceof Response));
    assert.equal(await consumeStream(parsed.body), 48);
    assert.equal(parsed.getStreamError?.(), null);
  }

  // Exceeds maxFileSize -> 413
  {
    const { stream, getPulledBytes } = createChunkedStream(1024, 32);
    const req = new Request('https://vault.example.test/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const parsed = await parseDirectUploadPayload(req, {
      expectedSize: 64,
      maxFileSize: 64,
      tooLargeMessage: 'Too large',
    });
    assert.ok(!(parsed instanceof Response));
    await assert.rejects(
      () => consumeStream(parsed.body),
      (err: unknown) => err instanceof DirectUploadStreamError && err.status === 413 && err.code === 'too_large'
    );
    assert.ok(getPulledBytes() <= 128);
  }
});

test('parseDirectUploadPayload: multipart with and without Content-Length enforces byte cap and file size', async () => {
  const boundary = '----NodeWardenTestBoundary';

  // Valid chunked multipart without Content-Length
  {
    const { stream } = createMultipartChunkedStream(boundary, 'data', 'secret.bin', 64, 16);
    const req = new Request('https://vault.example.test/upload', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const parsed = await parseDirectUploadPayload(req, {
      expectedSize: 64,
      expectedFileName: 'secret.bin',
      maxFileSize: 128,
      tooLargeMessage: 'Too large',
    });
    assert.ok(!(parsed instanceof Response));
    assert.equal(parsed.size, 64);
    assert.equal(await consumeStream(parsed.body), 64);
  }

  // Chunked multipart without Content-Length exceeding getMultipartRequestMaxBytes(maxFileSize) aborts early with 413
  {
    const maxFileSize = 1024;
    const cap = getMultipartRequestMaxBytes(maxFileSize);
    const oversizedBytes = cap + 512 * 1024;
    const { stream, getPulledBytes } = createMultipartChunkedStream(boundary, 'data', 'huge.bin', oversizedBytes, 32 * 1024);
    const req = new Request('https://vault.example.test/upload', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const parsed = await parseDirectUploadPayload(req, {
      expectedSize: 16,
      maxFileSize,
      tooLargeMessage: 'Too large',
    });
    assert.ok(parsed instanceof Response);
    assert.equal(parsed.status, 413);
    assert.ok(getPulledBytes() < oversizedBytes, 'should abort before reading full oversized multipart stream');
  }

  // Multipart within request cap but file.size !== expectedSize -> 400
  {
    const { stream } = createMultipartChunkedStream(boundary, 'data', 'secret.bin', 64, 16);
    const req = new Request('https://vault.example.test/upload', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const parsed = await parseDirectUploadPayload(req, {
      expectedSize: 32,
      maxFileSize: 128,
      tooLargeMessage: 'Too large',
    });
    assert.ok(parsed instanceof Response);
    assert.equal(parsed.status, 400);
  }
});

test('handleRequest: 101 MiB streaming attachment upload without Content-Length for 16-byte metadata is rejected with no blob stored', async () => {
  const { env, objects } = createTestEnv({ attachmentSize: 16, storageKind: 'r2' });
  const uploadToken = await createAttachmentUploadToken(USER_ID, CIPHER_ID, ATTACHMENT_ID, SECRET);
  const { stream, getPulledBytes } = createChunkedStream(101 * 1024 * 1024, 64 * 1024);

  const request = new Request(
    `https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/${ATTACHMENT_ID}?token=${encodeURIComponent(uploadToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'CF-Connecting-IP': '127.0.0.1' },
      body: stream,
      duplex: 'half',
    } as RequestInit
  );

  const response = await handleRequest(request, env);
  assert.ok(response.status === 413 || response.status === 400, `expected 413 or 400, got ${response.status}`);
  assert.equal(objects.size, 0, 'no blob should remain in R2');
  assert.ok(getPulledBytes() < 1024 * 1024, 'should abort immediately without streaming 101 MiB');
});

test('handleRequest: short streaming attachment upload returns 400 and cleans up partial blob even when storage wraps stream errors', async () => {
  const { env, objects } = createTestEnv({ attachmentSize: 64, storageKind: 'r2' });
  const rawR2 = env.ATTACHMENTS as unknown as {
    get: (key: string) => Promise<unknown>;
    put: (key: string, value: unknown) => Promise<unknown>;
    delete: (key: string) => Promise<void>;
  };
  const originalPut = rawR2.put.bind(rawR2);
  rawR2.put = async (key: string, value: unknown) => {
    objects.set(key, 16);
    try {
      return await originalPut(key, value);
    } catch {
      throw new Error('Simulated R2 wrapped stream failure');
    }
  };

  const uploadToken = await createAttachmentUploadToken(USER_ID, CIPHER_ID, ATTACHMENT_ID, SECRET);
  const { stream } = createChunkedStream(16, 8);
  const request = new Request(
    `https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/${ATTACHMENT_ID}?token=${encodeURIComponent(uploadToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'CF-Connecting-IP': '127.0.0.1' },
      body: stream,
      duplex: 'half',
    } as RequestInit
  );

  const response = await handleRequest(request, env);
  assert.equal(response.status, 400);
  assert.equal(objects.size, 0, 'partial blob should be deleted after stream error');
});

test('handleRequest: streaming attachment upload exceeding maxFileSize returns 413 for R2 and KV with no blob stored', async () => {
  // R2: expectedSize = 100 MiB, stream sends 101 MiB
  {
    const maxBytes = LIMITS.attachment.maxFileSizeBytes;
    const { env, objects } = createTestEnv({ attachmentSize: maxBytes, storageKind: 'r2' });
    const uploadToken = await createAttachmentUploadToken(USER_ID, CIPHER_ID, ATTACHMENT_ID, SECRET);
    const { stream, getPulledBytes } = createChunkedStream(maxBytes + 1024 * 1024, 512 * 1024);

    const request = new Request(
      `https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/${ATTACHMENT_ID}?token=${encodeURIComponent(uploadToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'CF-Connecting-IP': '127.0.0.1' },
        body: stream,
        duplex: 'half',
      } as RequestInit
    );

    const response = await handleRequest(request, env);
    assert.equal(response.status, 413);
    assert.equal(objects.size, 0);
    assert.ok(getPulledBytes() <= maxBytes + 1024 * 1024);
  }

  // KV: expectedSize = 25 MiB, stream sends 26 MiB
  {
    const { env, objects } = createTestEnv({ attachmentSize: KV_MAX_OBJECT_BYTES, storageKind: 'kv' });
    const uploadToken = await createAttachmentUploadToken(USER_ID, CIPHER_ID, ATTACHMENT_ID, SECRET);
    const { stream } = createChunkedStream(KV_MAX_OBJECT_BYTES + 512 * 1024, 256 * 1024);

    const request = new Request(
      `https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/${ATTACHMENT_ID}?token=${encodeURIComponent(uploadToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'CF-Connecting-IP': '127.0.0.1' },
        body: stream,
        duplex: 'half',
      } as RequestInit
    );

    const response = await handleRequest(request, env);
    assert.equal(response.status, 413);
    assert.equal(objects.size, 0);
  }
});

test('handleRequest: valid streaming attachment uploads (raw and multipart) succeed with 201', async () => {
  // Raw binary without Content-Length
  {
    const { env, objects } = createTestEnv({ attachmentSize: 64, storageKind: 'r2' });
    const uploadToken = await createAttachmentUploadToken(USER_ID, CIPHER_ID, ATTACHMENT_ID, SECRET);
    const { stream } = createChunkedStream(64, 16);

    const request = new Request(
      `https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/${ATTACHMENT_ID}?token=${encodeURIComponent(uploadToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'CF-Connecting-IP': '127.0.0.1' },
        body: stream,
        duplex: 'half',
      } as RequestInit
    );

    const response = await handleRequest(request, env);
    assert.equal(response.status, 201);
    assert.equal(objects.get(`${CIPHER_ID}/${ATTACHMENT_ID}`), 64);
  }

  // Multipart without Content-Length
  {
    const boundary = '----AttachmentBoundary';
    const { env, objects } = createTestEnv({ attachmentSize: 64, storageKind: 'r2' });
    const uploadToken = await createAttachmentUploadToken(USER_ID, CIPHER_ID, ATTACHMENT_ID, SECRET);
    const { stream } = createMultipartChunkedStream(boundary, 'data', 'file.bin', 64, 16);

    const request = new Request(
      `https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/${ATTACHMENT_ID}?token=${encodeURIComponent(uploadToken)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'CF-Connecting-IP': '127.0.0.1',
        },
        body: stream,
        duplex: 'half',
      } as RequestInit
    );

    const response = await handleRequest(request, env);
    assert.equal(response.status, 201);
    assert.equal(objects.get(`${CIPHER_ID}/${ATTACHMENT_ID}`), 64);
  }
});

test('handleCreateAttachment validates fileSize against maxFileSize', async () => {
  // R2 limit exceeded
  {
    const { env } = createTestEnv({ storageKind: 'r2' });
    const req = new Request(`https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/v2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: '2.encrypted-name',
        key: '2.encrypted-key',
        fileSize: LIMITS.attachment.maxFileSizeBytes + 1,
      }),
    });
    const res = await handleCreateAttachment(req, env, USER_ID, CIPHER_ID);
    assert.equal(res.status, 400);
  }

  // KV limit exceeded
  {
    const { env } = createTestEnv({ storageKind: 'kv' });
    const req = new Request(`https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/v2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: '2.encrypted-name',
        key: '2.encrypted-key',
        fileSize: KV_MAX_OBJECT_BYTES + 1,
      }),
    });
    const res = await handleCreateAttachment(req, env, USER_ID, CIPHER_ID);
    assert.equal(res.status, 400);
  }

  // Negative fileSize rejected
  {
    const { env } = createTestEnv({ storageKind: 'r2' });
    const req = new Request(`https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/v2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: '2.encrypted-name',
        key: '2.encrypted-key',
        fileSize: -5,
      }),
    });
    const res = await handleCreateAttachment(req, env, USER_ID, CIPHER_ID);
    assert.equal(res.status, 400);
  }

  // Valid fileSize accepted
  {
    const { env } = createTestEnv({ storageKind: 'r2' });
    const req = new Request(`https://vault.example.test/api/ciphers/${CIPHER_ID}/attachment/v2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: '2.encrypted-name',
        key: '2.encrypted-key',
        fileSize: 1024,
      }),
    });
    const res = await handleCreateAttachment(req, env, USER_ID, CIPHER_ID);
    assert.equal(res.status, 200);
  }
});

test('handleRequest: streaming Send file uploads enforce maxFileSize and expectedSize', async () => {
  // Exceeds expectedSize -> 400, no blob stored
  {
    const { env, objects } = createTestEnv({ sendFileSize: 16, storageKind: 'r2' });
    const token = await createSendFileUploadToken(USER_ID, SEND_ID, FILE_ID, SECRET);
    const { stream, getPulledBytes } = createChunkedStream(1024 * 1024, 32 * 1024);

    const request = new Request(
      `https://vault.example.test/api/sends/${SEND_ID}/file/${FILE_ID}?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'CF-Connecting-IP': '127.0.0.1' },
        body: stream,
        duplex: 'half',
      } as RequestInit
    );

    const response = await handleRequest(request, env);
    assert.equal(response.status, 400);
    assert.equal(objects.size, 0);
    assert.ok(getPulledBytes() < 128 * 1024);
  }

  // Exceeds maxFileSize -> 413, no blob stored
  {
    const maxBytes = LIMITS.send.maxFileSizeBytes;
    const { env, objects } = createTestEnv({ sendFileSize: maxBytes, storageKind: 'r2' });
    const token = await createSendFileUploadToken(USER_ID, SEND_ID, FILE_ID, SECRET);
    const { stream } = createChunkedStream(maxBytes + 1024 * 1024, 512 * 1024);

    const request = new Request(
      `https://vault.example.test/api/sends/${SEND_ID}/file/${FILE_ID}?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'CF-Connecting-IP': '127.0.0.1' },
        body: stream,
        duplex: 'half',
      } as RequestInit
    );

    const response = await handleRequest(request, env);
    assert.equal(response.status, 413);
    assert.equal(objects.size, 0);
  }

  // Valid streaming Send file upload -> 201
  {
    const { env, objects } = createTestEnv({ sendFileSize: 64, storageKind: 'r2' });
    const token = await createSendFileUploadToken(USER_ID, SEND_ID, FILE_ID, SECRET);
    const { stream } = createChunkedStream(64, 16);

    const request = new Request(
      `https://vault.example.test/api/sends/${SEND_ID}/file/${FILE_ID}?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'CF-Connecting-IP': '127.0.0.1' },
        body: stream,
        duplex: 'half',
      } as RequestInit
    );

    const response = await handleRequest(request, env);
    assert.equal(response.status, 201);
    assert.equal(objects.get(`sends/${SEND_ID}/${FILE_ID}`), 64);
  }
});

test('handleAdminImportBackup aborts chunked oversized multipart/form-data without Content-Length with HTTP 413', async () => {
  const { env } = createTestEnv();
  const adminUser = {
    id: USER_ID,
    email: 'admin@example.test',
    name: 'Admin',
    masterPasswordHash: 'hash',
    key: 'key',
    kdfType: 0,
    kdfIterations: 600000,
    securityStamp: 'stamp',
    role: 'admin',
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as User;

  const boundary = '----BackupImportBoundary';
  const cap = getMultipartRequestMaxBytes(MAX_BACKUP_ARCHIVE_BYTES);
  const totalBytes = cap + 10 * 1024 * 1024;
  const { stream, getPulledBytes } = createMultipartChunkedStream(boundary, 'file', 'backup.zip', totalBytes, 512 * 1024);

  const request = new Request('https://vault.example.test/api/admin/backup/import', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: stream,
    duplex: 'half',
  } as RequestInit);

  const response = await handleAdminImportBackup(request, env, adminUser);
  assert.equal(response.status, 413);
  assert.ok(getPulledBytes() < totalBytes, 'should abort before reading the full oversized backup stream');
});

test('parseBoundedMultipartFormData returns 400 on missing body and 413 on declared Content-Length overflow', async () => {
  const missingBodyReq = new Request('https://vault.example.test/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=abc' },
  });
  const missingRes = await parseBoundedMultipartFormData(missingBodyReq, {
    maxFileSize: 1024,
    tooLargeMessage: 'Too large',
  });
  assert.ok(missingRes instanceof Response);
  assert.equal(missingRes.status, 400);

  const oversizedDeclaredReq = new Request('https://vault.example.test/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'multipart/form-data; boundary=abc',
      'Content-Length': String(getMultipartRequestMaxBytes(1024) + 1),
    },
    body: 'short',
  });
  const oversizedRes = await parseBoundedMultipartFormData(oversizedDeclaredReq, {
    maxFileSize: 1024,
    tooLargeMessage: 'Too large',
  });
  assert.ok(oversizedRes instanceof Response);
  assert.equal(oversizedRes.status, 413);
});
