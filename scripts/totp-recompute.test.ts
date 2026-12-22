import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
  calcPreparedTotp,
  calcTotpNow,
  getTotpWindow,
  prepareTotp,
  type CachedTotpCode,
  type PreparedTotp,
  type TotpCodeResult,
} from '../webapp/src/lib/crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function makeDeterministicSecret(index: number): string {
  let seed = (index + 1) * 2654435761;
  let secret = '';
  for (let i = 0; i < 32; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    secret += BASE32_ALPHABET[seed % BASE32_ALPHABET.length];
  }
  return secret;
}

function makeTestItems(count: number): string[] {
  const items: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const secret = makeDeterministicSecret(i);
    const kind = i % 6;
    if (kind === 0) {
      items.push(`otpauth://totp/Example:user${i}@example.test?secret=${secret}&issuer=Example&digits=6&period=30`);
    } else if (kind === 1) {
      items.push(secret);
    } else if (kind === 2) {
      items.push(`otpauth://totp/Sha256:user${i}?secret=${secret}&algorithm=SHA256&digits=8&period=30`);
    } else if (kind === 3) {
      items.push(`otpauth://totp/Sha512:user${i}?secret=${secret}&algorithm=SHA512&digits=6&period=30`);
    } else if (kind === 4) {
      items.push(`steam://${secret}`);
    } else {
      items.push(`otpauth://totp/Custom:user${i}?secret=${secret}&digits=6&period=30`);
    }
  }
  return items;
}

interface SubtleCallCounts {
  importKey: number;
  sign: number;
}

async function withInstrumentedSubtle<T>(fn: (counts: SubtleCallCounts) => Promise<T>): Promise<T> {
  const subtle = globalThis.crypto.subtle;
  const origImportKey = subtle.importKey.bind(subtle);
  const origSign = subtle.sign.bind(subtle);
  const counts: SubtleCallCounts = { importKey: 0, sign: 0 };

  subtle.importKey = ((...args: Parameters<SubtleCrypto['importKey']>) => {
    counts.importKey += 1;
    return origImportKey(...args);
  }) as SubtleCrypto['importKey'];

  subtle.sign = ((...args: Parameters<SubtleCrypto['sign']>) => {
    counts.sign += 1;
    return origSign(...args);
  }) as SubtleCrypto['sign'];

  try {
    return await fn(counts);
  } finally {
    subtle.importKey = origImportKey;
    subtle.sign = origSign;
  }
}

async function evaluatePreparedBatchTick(
  secrets: string[],
  preparedMap: Map<number, PreparedTotp | null>,
  cachedMap: Map<number, CachedTotpCode | null>,
  nowMs: number
): Promise<Array<TotpCodeResult | null>> {
  const results: Array<TotpCodeResult | null> = new Array(secrets.length);
  for (let i = 0; i < secrets.length; i += 1) {
    if (!preparedMap.has(i)) {
      preparedMap.set(i, await prepareTotp(secrets[i]));
    }
    const prepared = preparedMap.get(i) ?? null;
    if (!prepared) {
      cachedMap.set(i, null);
      results[i] = null;
      continue;
    }
    const cached = cachedMap.get(i) ?? null;
    const { counter, remain, period } = getTotpWindow(prepared.period, nowMs);
    if (cached && cached.counter === counter && cached.period === period) {
      results[i] = { code: cached.code, remain, period };
      continue;
    }
    const next = await calcPreparedTotp(prepared, nowMs, cached);
    cachedMap.set(i, { counter: next.counter, code: next.code, period: next.period });
    results[i] = { code: next.code, remain: next.remain, period: next.period };
  }
  return results;
}

test('prepared-key evaluation matches calcTotpNow across standard, custom period, hash, steam, and invalid inputs', async () => {
  const shortKey = makeDeterministicSecret(0).slice(0, 16);
  const longKey = makeDeterministicSecret(1);
  const cases = [
    `otpauth://totp/Example:alice@example.test?secret=${shortKey}&issuer=Example`,
    `otpauth://totp/EightDigit:bob@example.test?secret=${longKey}&digits=8&period=30`,
    shortKey,
    `otpauth://totp/Fast:user?secret=${shortKey}&period=15`,
    `otpauth://totp/Standard:user?secret=${shortKey}&period=30`,
    `otpauth://totp/Slow:user?secret=${shortKey}&period=60`,
    `otpauth://totp/Sha256:user?secret=${longKey}&algorithm=SHA256&digits=8&period=30`,
    `otpauth://totp/Sha512:user?secret=${longKey}&algorithm=SHA512&digits=6&period=60`,
    `steam://${shortKey}`,
  ];

  const timestamps = [
    1_700_000_010_000,
    1_700_000_024_000,
    1_700_000_025_000,
    1_700_000_040_000,
    1_700_000_070_000,
  ];

  for (const raw of cases) {
    const prepared = await prepareTotp(raw);
    assert.ok(prepared, `expected prepared entry for ${raw}`);
    let cached: CachedTotpCode | null = null;
    for (const nowMs of timestamps) {
      const expected = await calcTotpNow(raw, nowMs);
      const actual = await calcPreparedTotp(prepared, nowMs, cached);
      assert.ok(expected);
      assert.deepEqual(
        { code: actual.code, remain: actual.remain, period: actual.period },
        expected
      );
      cached = { counter: actual.counter, code: actual.code, period: actual.period };
    }
  }

  for (const invalid of ['', '   ', 'https://example.test/not-totp', 'otpauth://totp/Empty?secret=!!!']) {
    assert.equal(await prepareTotp(invalid), null);
    assert.equal(await calcTotpNow(invalid, 1_700_000_010_000), null);
  }
});

test('30 ticks in one 30-second window for 200 items cuts WebCrypto calls by at least 30x with identical checksum', async () => {
  const itemCount = 200;
  const ticks = 30;
  // Exact 30-second window start: 1_700_000_010 % 30 === 0
  const windowStartMs = 1_700_000_010_000;
  const secrets = makeTestItems(itemCount);

  const baselineHash = createHash('sha256');
  const baselineCounts = await withInstrumentedSubtle(async (counts) => {
    for (let t = 0; t < ticks; t += 1) {
      const nowMs = windowStartMs + t * 1000;
      for (let i = 0; i < secrets.length; i += 1) {
        const res = await calcTotpNow(secrets[i], nowMs);
        assert.ok(res);
        baselineHash.update(`${t}:${i}:${res.code}:${res.remain}:${res.period}\n`);
      }
    }
    return { ...counts };
  });

  const optimizedHash = createHash('sha256');
  const preparedMap = new Map<number, PreparedTotp | null>();
  const cachedMap = new Map<number, CachedTotpCode | null>();
  const optimizedCounts = await withInstrumentedSubtle(async (counts) => {
    for (let t = 0; t < ticks; t += 1) {
      const nowMs = windowStartMs + t * 1000;
      const results = await evaluatePreparedBatchTick(secrets, preparedMap, cachedMap, nowMs);
      for (let i = 0; i < results.length; i += 1) {
        const res = results[i];
        assert.ok(res);
        optimizedHash.update(`${t}:${i}:${res.code}:${res.remain}:${res.period}\n`);
      }
    }
    return { ...counts };
  });

  const baselineTotal = baselineCounts.importKey + baselineCounts.sign;
  const optimizedTotal = optimizedCounts.importKey + optimizedCounts.sign;

  assert.equal(baselineCounts.importKey, itemCount * ticks);
  assert.equal(baselineCounts.sign, itemCount * ticks);
  assert.equal(baselineTotal, 12_000);

  assert.equal(optimizedCounts.importKey, itemCount);
  assert.equal(optimizedCounts.sign, itemCount);
  assert.ok(optimizedTotal <= 400, `expected <= 400 WebCrypto calls, got ${optimizedTotal}`);
  assert.ok(baselineTotal / optimizedTotal >= 30, `expected >= 30x reduction, got ${baselineTotal / optimizedTotal}x`);
  assert.equal(optimizedHash.digest('hex'), baselineHash.digest('hex'));
});

test('60 ticks across two 30-second windows for 200 items runs importKey once and sign twice per item', async () => {
  const itemCount = 200;
  const ticks = 60;
  const windowStartMs = 1_700_000_010_000;
  const secrets = makeTestItems(itemCount);
  const preparedMap = new Map<number, PreparedTotp | null>();
  const cachedMap = new Map<number, CachedTotpCode | null>();

  const counts = await withInstrumentedSubtle(async (c) => {
    for (let t = 0; t < ticks; t += 1) {
      const nowMs = windowStartMs + t * 1000;
      const results = await evaluatePreparedBatchTick(secrets, preparedMap, cachedMap, nowMs);
      assert.equal(results.length, itemCount);
    }
    return { ...c };
  });

  assert.equal(counts.importKey, 200);
  assert.equal(counts.sign, 400);
});

test('clock jump of 95 seconds immediately recomputes counter with no stale code served', async () => {
  const raw = 'otpauth://totp/SleepTest:alice@example.test?secret=JBSWY3DPEHPK3PXP&period=30';
  const startMs = 1_700_000_010_000;
  const jumpedMs = startMs + 95_000;

  const prepared = await prepareTotp(raw);
  assert.ok(prepared);

  const initial = await calcPreparedTotp(prepared, startMs);
  const cached: CachedTotpCode = {
    counter: initial.counter,
    code: initial.code,
    period: initial.period,
  };

  const counts = await withInstrumentedSubtle(async (c) => {
    const afterJump = await calcPreparedTotp(prepared, jumpedMs, cached);
    const expectedAfterJump = await calcTotpNow(raw, jumpedMs);
    assert.ok(expectedAfterJump);
    assert.notEqual(afterJump.counter, initial.counter);
    assert.deepEqual(
      { code: afterJump.code, remain: afterJump.remain, period: afterJump.period },
      expectedAfterJump
    );
    return { ...c };
  });

  // 1 sign for calcPreparedTotp + 1 importKey + 1 sign for calcTotpNow verification
  assert.equal(counts.importKey, 1);
  assert.equal(counts.sign, 2);
});
