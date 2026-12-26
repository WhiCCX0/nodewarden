import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, unzipSync, zipSync } from 'fflate';

import {
  ATTACHMENT_TRANSFER_CONCURRENCY,
  createConcurrentUploadProgressTracker,
  mapWithConcurrency,
} from '../webapp/src/lib/concurrency';
import { buildBitwardenZipBytes, type ZipAttachmentEntry } from '../webapp/src/lib/export-formats';
import { buildCompleteAdminBackupExport } from '../webapp/src/lib/api/backup';
import type { AuthedFetch } from '../webapp/src/lib/api/shared';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('mapWithConcurrency handles empty arrays and bounds concurrency to at least 1', async () => {
  let called = 0;
  const emptyResult = await mapWithConcurrency([], 4, async () => {
    called += 1;
    return 1;
  });
  assert.deepEqual(emptyResult, []);
  assert.equal(called, 0);

  for (const invalidLimit of [0, -3, 0.4, Number.NaN]) {
    let inFlight = 0;
    let peak = 0;
    const out = await mapWithConcurrency([1, 2, 3], invalidLimit, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(5);
      inFlight -= 1;
      return item * 10;
    });
    assert.equal(peak, 1);
    assert.deepEqual(out, [10, 20, 30]);
  }
});

test('mapWithConcurrency caps in-flight jobs at 4 and preserves input index order', async () => {
  const items = Array.from({ length: 20 }, (_, index) => index);
  let inFlight = 0;
  let peak = 0;

  const results = await mapWithConcurrency(items, ATTACHMENT_TRANSFER_CONCURRENCY, async (item) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    // Reverse latency so later indices resolve faster than earlier indices.
    await delay(((items.length - item) % 5) * 4 + 2);
    inFlight -= 1;
    return `item-${item}`;
  });

  assert.equal(peak, 4);
  assert.deepEqual(
    results,
    items.map((item) => `item-${item}`)
  );
});

test('mapWithConcurrency stops dispatching new jobs after a worker failure', async () => {
  const started: number[] = [];
  const finished: number[] = [];
  await assert.rejects(
    () =>
      mapWithConcurrency([0, 1, 2, 3, 4, 5, 6, 7], 2, async (item) => {
        started.push(item);
        await delay(item === 1 ? 5 : 25);
        finished.push(item);
        if (item === 1) throw new Error('boom');
        throw new Error('later error');
      }),
    /boom/
  );
  // Only the first 2 concurrent jobs should have started before aborting.
  assert.deepEqual(started, [0, 1]);
  assert.deepEqual(finished, [1, 0]);
});

test('concurrent export attachment downloads preserve buildBitwardenZipBytes duplicate filename order', async (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 0, 1));
  const specs = [
    { cipherId: 'cipher-a', fileName: 'report.txt', payload: 'a-first', delayMs: 25 },
    { cipherId: 'cipher-a', fileName: 'report.txt', payload: 'a-second', delayMs: 5 },
    { cipherId: 'cipher-a', fileName: 'report.txt', payload: 'a-third', delayMs: 15 },
    { cipherId: 'cipher-b', fileName: 'photo.png', payload: 'b-first', delayMs: 20 },
    { cipherId: 'cipher-b', fileName: 'photo.png', payload: 'b-second', delayMs: 4 },
    { cipherId: 'cipher-c', fileName: 'doc.pdf', payload: 'c-first', delayMs: 12 },
    { cipherId: 'cipher-c', fileName: 'doc.pdf', payload: 'c-second', delayMs: 2 },
    { cipherId: 'cipher-c', fileName: 'doc.pdf', payload: 'c-third', delayMs: 8 },
  ];

  const serialEntries: ZipAttachmentEntry[] = specs.map((spec) => ({
    cipherId: spec.cipherId,
    fileName: spec.fileName,
    bytes: strToU8(spec.payload),
  }));

  let inFlight = 0;
  let peak = 0;
  const concurrentEntries = await mapWithConcurrency(specs, ATTACHMENT_TRANSFER_CONCURRENCY, async (spec) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await delay(spec.delayMs);
    inFlight -= 1;
    return {
      cipherId: spec.cipherId,
      fileName: spec.fileName,
      bytes: strToU8(spec.payload),
    };
  });

  assert.equal(peak, 4);

  const dataJson = JSON.stringify({ encrypted: false, folders: [], items: [] });
  const serialZip = buildBitwardenZipBytes(dataJson, serialEntries);
  const concurrentZip = buildBitwardenZipBytes(dataJson, concurrentEntries);

  assert.deepEqual(Array.from(concurrentZip), Array.from(serialZip));

  const extracted = unzipSync(concurrentZip);
  assert.equal(new TextDecoder().decode(extracted['attachments/cipher-a/report.txt']), 'a-first');
  assert.equal(new TextDecoder().decode(extracted['attachments/cipher-a/report (1).txt']), 'a-second');
  assert.equal(new TextDecoder().decode(extracted['attachments/cipher-a/report (2).txt']), 'a-third');
  assert.equal(new TextDecoder().decode(extracted['attachments/cipher-b/photo.png']), 'b-first');
  assert.equal(new TextDecoder().decode(extracted['attachments/cipher-b/photo (1).png']), 'b-second');
});

test('createConcurrentUploadProgressTracker aggregates smooth progress across 4 workers and resets on completion', async () => {
  const jobs = Array.from({ length: 10 }, (_, index) => ({
    name: `file-${index}.bin`,
    shouldFail: index === 2 || index === 7,
  }));

  const observedPercents: Array<number | null> = [];
  const observedNames: string[] = [];
  const failed: Array<{ fileName: string; reason: string }> = [];
  let inFlight = 0;
  let peak = 0;
  let imported = 0;

  const tracker = createConcurrentUploadProgressTracker(jobs.length, ({ activeName, percent }) => {
    observedNames.push(activeName);
    observedPercents.push(percent);
  });

  try {
    await mapWithConcurrency(jobs, ATTACHMENT_TRANSFER_CONCURRENCY, async (job, index) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      tracker.start(index, job.name);
      try {
        tracker.update(index, 25);
        await delay(5);
        tracker.update(index, null); // indeterminate progress should not regress
        tracker.update(index, 70);
        await delay(5);
        if (job.shouldFail) {
          throw new Error(`upload failed for ${job.name}`);
        }
        tracker.update(index, 100);
        imported += 1;
      } catch (error) {
        failed.push({
          fileName: job.name,
          reason: error instanceof Error ? error.message : 'failed',
        });
      } finally {
        inFlight -= 1;
        tracker.finish(index);
      }
    });
  } finally {
    tracker.reset();
  }

  assert.equal(peak, 4);
  assert.equal(imported, 8);
  assert.equal(failed.length, 2);

  // Verify non-null progress updates are monotonically non-decreasing.
  const activePercents = observedPercents.slice(0, -1).filter((p): p is number => p !== null);
  assert.ok(activePercents.length > 0);
  for (let i = 1; i < activePercents.length; i += 1) {
    assert.ok(
      activePercents[i] >= activePercents[i - 1],
      `expected monotonic progress, got ${activePercents[i - 1]} -> ${activePercents[i]}`
    );
  }
  assert.ok(observedNames.some((name) => name.includes('(+')));
  assert.equal(observedNames[observedNames.length - 1], '');
  assert.equal(observedPercents[observedPercents.length - 1], null);
});

test('buildCompleteAdminBackupExport fetches blobs with concurrency 4 and produces byte-identical ZIP and checksum filename', async (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 0, 1));
  const attachmentBlobs = Array.from({ length: 16 }, (_, index) => ({
    blobName: `blob-${index}`,
    cipherId: `cipher-${index % 4}`,
    attachmentId: `att-${index}`,
    delayMs: ((16 - index) % 5) * 4 + 2,
    bytes: strToU8(`payload-for-blob-${index}`),
  }));

  const manifest = {
    attachmentBlobs: attachmentBlobs.map(({ blobName, cipherId, attachmentId }) => ({
      blobName,
      cipherId,
      attachmentId,
    })),
  };

  const baseArchiveFiles: Record<string, Uint8Array> = {
    'manifest.json': strToU8(JSON.stringify(manifest)),
    'db.json': strToU8(JSON.stringify({ version: 1 })),
  };
  const baseZipBytes = zipSync(baseArchiveFiles, { level: 0 });
  const blobByName = new Map(attachmentBlobs.map((item) => [item.blobName, item]));

  let inFlight = 0;
  let peak = 0;

  const mockAuthedFetch: AuthedFetch = async (path, init) => {
    if (path === '/api/admin/backup/export') {
      return new Response(new Uint8Array(baseZipBytes), {
        status: 200,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': 'attachment; filename="nodewarden_backup_20260101_120000_00000.zip"',
        },
      });
    }
    if (path === '/api/admin/backup/blob') {
      const body = JSON.parse(String(init?.body || '{}')) as { blobName?: string };
      const spec = blobByName.get(String(body.blobName || ''));
      assert.ok(spec, `unexpected blobName: ${body.blobName}`);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(spec.delayMs);
      inFlight -= 1;
      return new Response(new Uint8Array(spec.bytes), { status: 200 });
    }
    throw new Error(`Unexpected path: ${path}`);
  };

  const concurrentResult = await buildCompleteAdminBackupExport(mockAuthedFetch, 'test-hash', true);
  assert.equal(peak, 4);

  // Build serial reference ZIP in exact manifest order to compare bytes and checksum filename.
  const serialFiles = unzipSync(baseZipBytes);
  for (const spec of attachmentBlobs) {
    serialFiles[`attachments/${spec.cipherId}/${spec.attachmentId}.bin`] = spec.bytes;
  }
  const serialZipBytes = zipSync(serialFiles, { level: 0 });

  assert.deepEqual(Array.from(concurrentResult.bytes), Array.from(serialZipBytes));

  // Verify the checksum filename matches the 5-char SHA-256 prefix of the serial ZIP bytes.
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(serialZipBytes)));
  const expectedChecksum = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 5);
  assert.equal(concurrentResult.fileName, `nodewarden_backup_20260101_120000_${expectedChecksum}.zip`);

  // Verify key order in the resulting ZIP matches manifest order.
  const unzippedKeys = Object.keys(unzipSync(concurrentResult.bytes));
  const expectedKeys = [
    'manifest.json',
    'db.json',
    ...attachmentBlobs.map((spec) => `attachments/${spec.cipherId}/${spec.attachmentId}.bin`),
  ];
  assert.deepEqual(unzippedKeys, expectedKeys);
});
