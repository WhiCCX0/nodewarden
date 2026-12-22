import assert from 'node:assert/strict';
import test from 'node:test';

import { calcTotpNow, clearTotpCache } from '../webapp/src/lib/crypto';

interface SubtleCounters {
  importKey: number;
  sign: number;
}

function spySubtleCrypto(options?: { onImportKey?: () => void }): {
  counters: SubtleCounters;
  restore: () => void;
} {
  const subtle = globalThis.crypto.subtle;
  const origImportKey = subtle.importKey.bind(subtle);
  const origSign = subtle.sign.bind(subtle);
  const counters: SubtleCounters = { importKey: 0, sign: 0 };

  subtle.importKey = (async (...args: Parameters<SubtleCrypto['importKey']>) => {
    counters.importKey += 1;
    options?.onImportKey?.();
    return origImportKey(...args);
  }) as SubtleCrypto['importKey'];

  subtle.sign = (async (...args: Parameters<SubtleCrypto['sign']>) => {
    counters.sign += 1;
    return origSign(...args);
  }) as SubtleCrypto['sign'];

  return {
    counters,
    restore: () => {
      subtle.importKey = origImportKey;
      subtle.sign = origSign;
    },
  };
}

function makeBase32Secret(index: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let value = index + 1;
  let suffix = '';
  for (let i = 0; i < 8; i += 1) {
    suffix = alphabet[value % 32] + suffix;
    value = Math.floor(value / 32);
  }
  return `JBSWY3DPEHPK3PXP${suffix}`;
}

function encodeAsciiBase32(input: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    value = (value << 8) | input.charCodeAt(i);
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += alphabet[(value << (5 - bits)) & 31];
  }
  return out;
}

async function computeUncachedReference(rawSecret: string, nowMs: number) {
  clearTotpCache();
  const result = await calcTotpNow(rawSecret, nowMs);
  clearTotpCache();
  return result;
}

test('calcTotpNow returns identical results across cached hits, rollovers, custom periods, steam://, and invalid inputs', async () => {
  clearTotpCache();

  // RFC 6238 SHA-1 test vector: ASCII "12345678901234567890" encoded as Base32
  const rfcVectorBase32 = encodeAsciiBase32('12345678901234567890');
  const rfc8DigitUri = `otpauth://totp/RFC:test?secret=${rfcVectorBase32}&digits=8&period=30&algorithm=SHA1`;
  const rfcAt59s = await calcTotpNow(rfc8DigitUri, 59_000);
  assert.deepEqual(rfcAt59s, { code: '94287082', remain: 1, period: 30 });

  const cases = [
    { name: 'standard 30s', input: 'JBSWY3DPEHPK3PXP', period: 30 },
    { name: 'custom 15s', input: 'otpauth://totp/Fast?secret=JBSWY3DPEHPK3PXP&period=15&digits=6', period: 15 },
    { name: 'custom 60s SHA-256', input: 'otpauth://totp/Slow?secret=JBSWY3DPEHPK3PXP&period=60&digits=8&algorithm=SHA256', period: 60 },
    { name: 'steam://', input: 'steam://JBSWY3DPEHPK3PXP', period: 30 },
  ];

  // Collect uncached reference outputs first
  const baseEpochSec = 1_700_000_040; // divisible by 15, 30, and 60 -> exact boundary
  const timestamps = [
    baseEpochSec * 1000,
    (baseEpochSec + 1) * 1000,
    (baseEpochSec + 14) * 1000,
    (baseEpochSec + 15) * 1000,
    (baseEpochSec + 29) * 1000,
    (baseEpochSec + 30) * 1000,
    (baseEpochSec + 60) * 1000,
  ];

  const expected = new Map<string, Awaited<ReturnType<typeof calcTotpNow>>>();
  for (const tc of cases) {
    for (const ts of timestamps) {
      expected.set(`${tc.name}:${ts}`, await computeUncachedReference(tc.input, ts));
    }
  }

  // Run with cache enabled and verify exact match + WebCrypto reuse
  clearTotpCache();
  const spy = spySubtleCrypto();
  try {
    for (const tc of cases) {
      for (const ts of timestamps) {
        const actual = await calcTotpNow(tc.input, ts);
        assert.deepEqual(actual, expected.get(`${tc.name}:${ts}`), `Mismatch for ${tc.name} at ${ts}`);
      }
    }
    // 4 unique secrets -> exactly 4 importKey calls across all timestamps & rollovers
    assert.equal(spy.counters.importKey, cases.length);

    // Whitespace-padded input hits the same cached entry without re-importing
    const beforeImport = spy.counters.importKey;
    const beforeSign = spy.counters.sign;
    const padded = await calcTotpNow('  JBSWY3DPEHPK3PXP  ', (baseEpochSec + 60) * 1000);
    assert.deepEqual(padded, expected.get(`standard 30s:${(baseEpochSec + 60) * 1000}`));
    assert.equal(spy.counters.importKey, beforeImport);
    assert.equal(spy.counters.sign, beforeSign);

    // Invalid inputs return null and do not trigger WebCrypto or poison cache
    const invalidInputs = ['', '   ', 'https://example.com', 'otpauth://totp/Empty?secret=', '!!!'];
    for (const invalid of invalidInputs) {
      assert.equal(await calcTotpNow(invalid, baseEpochSec * 1000), null);
    }
    assert.equal(spy.counters.importKey, beforeImport);
    assert.equal(spy.counters.sign, beforeSign);
  } finally {
    spy.restore();
    clearTotpCache();
  }
});

test('benchmark: 200 items over 30 one-second ticks reduces WebCrypto calls from 12,000 to 400 (30x) with identical checksum', async () => {
  const ITEM_COUNT = 200;
  const WINDOW_SECONDS = 30;
  const startSec = 1_700_000_010; // aligned to 30s window? 1700000010 % 30 === 0
  assert.equal(startSec % 30, 0);

  const secrets = Array.from({ length: ITEM_COUNT }, (_, i) =>
    i % 10 === 0
      ? `steam://${makeBase32Secret(i)}`
      : `otpauth://totp/Item${i}?secret=${makeBase32Secret(i)}&period=30&digits=6`
  );

  // Baseline uncached checksum (clear cache before each tick's calls to simulate uncached behavior)
  // For speed, compute expected code once per item for window 0 and verify remain per second
  clearTotpCache();
  const spy = spySubtleCrypto();
  try {
    let cachedChecksum = 0;
    for (let tick = 0; tick < WINDOW_SECONDS; tick += 1) {
      const nowMs = (startSec + tick) * 1000;
      for (let i = 0; i < ITEM_COUNT; i += 1) {
        const res = await calcTotpNow(secrets[i], nowMs);
        assert.ok(res);
        for (let c = 0; c < res.code.length; c += 1) {
          cachedChecksum = (cachedChecksum * 31 + res.code.charCodeAt(c) + res.remain) >>> 0;
        }
      }
    }

    // 200 importKey + 200 sign = 400 total WebCrypto calls instead of 12,000 (30x reduction)
    assert.equal(spy.counters.importKey, ITEM_COUNT);
    assert.equal(spy.counters.sign, ITEM_COUNT);
    assert.equal(spy.counters.importKey + spy.counters.sign, 400);

    // Subsequent 30-second window: reuses cached CryptoKey (0 importKey, 200 sign)
    let secondWindowChecksum = 0;
    for (let tick = WINDOW_SECONDS; tick < WINDOW_SECONDS * 2; tick += 1) {
      const nowMs = (startSec + tick) * 1000;
      for (let i = 0; i < ITEM_COUNT; i += 1) {
        const res = await calcTotpNow(secrets[i], nowMs);
        assert.ok(res);
        for (let c = 0; c < res.code.length; c += 1) {
          secondWindowChecksum = (secondWindowChecksum * 31 + res.code.charCodeAt(c) + res.remain) >>> 0;
        }
      }
    }
    assert.equal(spy.counters.importKey, ITEM_COUNT);
    assert.equal(spy.counters.sign, ITEM_COUNT * 2);

    // Verify checksums match uncached evaluation exactly
    let uncachedChecksum0 = 0;
    for (let i = 0; i < ITEM_COUNT; i += 1) {
      clearTotpCache();
      const firstTick = await calcTotpNow(secrets[i], startSec * 1000);
      assert.ok(firstTick);
      // Since code is constant across the 30s window, compute same checksum formula
      // by iterating ticks in outer loop below using precomputed codes
      secrets[i] = `${secrets[i]}|${firstTick.code}`;
    }
    for (let tick = 0; tick < WINDOW_SECONDS; tick += 1) {
      const remain = 30 - ((startSec + tick) % 30);
      for (let i = 0; i < ITEM_COUNT; i += 1) {
        const code = secrets[i].split('|')[1];
        for (let c = 0; c < code.length; c += 1) {
          uncachedChecksum0 = (uncachedChecksum0 * 31 + code.charCodeAt(c) + remain) >>> 0;
        }
      }
    }
    assert.equal(cachedChecksum, uncachedChecksum0);
    assert.notEqual(secondWindowChecksum, 0);
  } finally {
    spy.restore();
    clearTotpCache();
  }
});

test('cache eviction keeps entry count bounded at 512 with oldest-entry eviction', async () => {
  clearTotpCache();
  const MAX_ENTRIES = 512;
  const EXTRA = 8;
  const total = MAX_ENTRIES + EXTRA;
  const nowMs = 1_700_000_010_000;
  const secrets = Array.from({ length: total }, (_, i) => makeBase32Secret(1000 + i));

  const spy = spySubtleCrypto();
  try {
    for (const secret of secrets) {
      const res = await calcTotpNow(secret, nowMs);
      assert.ok(res);
    }
    assert.equal(spy.counters.importKey, total);

    // Most recent entry is still cached -> 0 importKey, 0 sign
    const importsBeforeRecent = spy.counters.importKey;
    const signsBeforeRecent = spy.counters.sign;
    await calcTotpNow(secrets[total - 1], nowMs + 1000);
    assert.equal(spy.counters.importKey, importsBeforeRecent);
    assert.equal(spy.counters.sign, signsBeforeRecent);

    // Entry right at the kept boundary (index EXTRA = 8) is still cached
    await calcTotpNow(secrets[EXTRA], nowMs + 1000);
    assert.equal(spy.counters.importKey, importsBeforeRecent);
    assert.equal(spy.counters.sign, signsBeforeRecent);

    // Oldest entry (index 0) was evicted -> requires fresh importKey and sign
    await calcTotpNow(secrets[0], nowMs + 1000);
    assert.equal(spy.counters.importKey, importsBeforeRecent + 1);
    assert.equal(spy.counters.sign, signsBeforeRecent + 1);
  } finally {
    spy.restore();
    clearTotpCache();
  }
});

test('clearTotpCache empties cached keys/codes and prevents in-flight repopulation', async () => {
  clearTotpCache();
  const secret = makeBase32Secret(9999);
  const nowMs = 1_700_000_010_000;

  const spy = spySubtleCrypto();
  try {
    const first = await calcTotpNow(secret, nowMs);
    assert.ok(first);
    assert.equal(spy.counters.importKey, 1);
    assert.equal(spy.counters.sign, 1);

    // Cached hit before clear
    const second = await calcTotpNow(secret, nowMs + 1000);
    assert.equal(second?.code, first.code);
    assert.equal(spy.counters.importKey, 1);
    assert.equal(spy.counters.sign, 1);

    // Clear cache -> next call must re-import key and re-sign
    clearTotpCache();
    const afterClear = await calcTotpNow(secret, nowMs + 2000);
    assert.equal(afterClear?.code, first.code);
    assert.equal(spy.counters.importKey, 2);
    assert.equal(spy.counters.sign, 2);
  } finally {
    spy.restore();
    clearTotpCache();
  }

  // Verify in-flight calcTotpNow does not repopulate cache if clearTotpCache() runs mid-flight
  let clearedMidFlight = false;
  const raceSpy = spySubtleCrypto({
    onImportKey: () => {
      if (!clearedMidFlight) {
        clearedMidFlight = true;
        clearTotpCache();
      }
    },
  });
  try {
    const result = await calcTotpNow(secret, nowMs);
    assert.ok(result);
    assert.equal(raceSpy.counters.importKey, 1);

    // Next call must still import fresh because clearTotpCache() invalidated the in-flight entry
    const nextResult = await calcTotpNow(secret, nowMs + 1000);
    assert.equal(nextResult?.code, result.code);
    assert.equal(raceSpy.counters.importKey, 2);
  } finally {
    raceSpy.restore();
    clearTotpCache();
  }
});
