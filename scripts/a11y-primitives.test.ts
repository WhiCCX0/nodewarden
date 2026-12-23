import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { getFieldErrorId, getFieldErrorProps, mergeDescribedBy } from '../webapp/src/lib/form-a11y';

test('form-a11y generates stable error IDs and aria-invalid/aria-describedby props', () => {
  assert.equal(getFieldErrorId('backup-master-password'), 'backup-master-password-error');

  assert.deepEqual(getFieldErrorProps('field-error', false), {
    'aria-invalid': false,
    'aria-describedby': undefined,
  });

  assert.deepEqual(getFieldErrorProps('field-error', true), {
    'aria-invalid': true,
    'aria-describedby': 'field-error',
  });

  assert.deepEqual(getFieldErrorProps('field-error', true, 'field-help'), {
    'aria-invalid': true,
    'aria-describedby': 'field-help field-error',
  });

  assert.deepEqual(getFieldErrorProps('field-error', false, ['field-help', null, false, '']), {
    'aria-invalid': false,
    'aria-describedby': 'field-help',
  });

  assert.equal(mergeDescribedBy('', undefined, null, false), undefined);
  assert.equal(mergeDescribedBy(' a ', 'b'), 'a b');
});

test('ToastHost remains mounted with polite/assertive live regions and localized close label', async () => {
  const source = await readFile(new URL('../webapp/src/components/ToastHost.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /if\s*\(\s*!toasts\.length\s*\)\s*return\s+null/);
  assert.doesNotMatch(source, /关闭通知/);
  assert.match(source, /role="status"\s+aria-live="polite"\s+aria-atomic="true"/);
  assert.match(source, /role="alert"\s+aria-live="assertive"\s+aria-atomic="true"/);
  assert.match(source, /aria-label=\{t\('txt_close'\)\}/);
});

test('LoadingState, LoadingSkeleton, and boot screen expose status live regions', async () => {
  const loadingState = await readFile(new URL('../webapp/src/components/LoadingState.tsx', import.meta.url), 'utf8');
  const loadingSkeleton = await readFile(new URL('../webapp/src/components/LoadingSkeleton.tsx', import.meta.url), 'utf8');
  const indexHtml = await readFile(new URL('../webapp/index.html', import.meta.url), 'utf8');

  assert.match(loadingState, /role="status"/);
  assert.match(loadingState, /aria-live="polite"/);
  assert.match(loadingState, /aria-busy="true"/);
  assert.match(loadingState, /t\('txt_loading'\)/);
  assert.match(loadingState, /className="loading-state-row"\s+aria-hidden="true"/);

  assert.match(loadingSkeleton, /role="status"\s+aria-live="polite"\s+aria-busy="true"/);
  assert.match(loadingSkeleton, /t\('txt_loading'\)/);

  assert.match(indexHtml, /class="boot-card"\s+role="status"\s+aria-live="polite"\s+aria-busy="true"/);
  assert.match(indexHtml, /class="boot-line"\s+aria-hidden="true"/);
});

test('WebAuthn connectors keep live regions mounted without display:none, hidden, or button aria-live', async () => {
  const iframeHtml = await readFile(new URL('../webapp/public/webauthn-connector.html', import.meta.url), 'utf8');
  const iframeJs = await readFile(new URL('../webapp/public/webauthn-connector.js', import.meta.url), 'utf8');
  const mobileHtml = await readFile(new URL('../webapp/public/webauthn-mobile-connector.html', import.meta.url), 'utf8');
  const mobileJs = await readFile(new URL('../webapp/public/webauthn-mobile-connector.js', import.meta.url), 'utf8');
  const fallbackHtml = await readFile(new URL('../webapp/public/webauthn-fallback-connector.html', import.meta.url), 'utf8');

  assert.doesNotMatch(iframeHtml, /<button[^>]*aria-live/);
  assert.match(iframeHtml, /id="webauthn-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(iframeJs, /getElementById\('webauthn-status'\)/);

  assert.doesNotMatch(mobileHtml, /id="webauthn-status"[^>]*\bhidden\b/);
  assert.doesNotMatch(mobileHtml, /\.msg\s*\{[^}]*display:\s*none/);
  assert.doesNotMatch(mobileJs, /status\.hidden\s*=/);

  assert.doesNotMatch(fallbackHtml, /\.msg\s*\{[^}]*display:\s*none/);
  assert.match(fallbackHtml, /id="msg"[^>]*role="status"[^>]*aria-live="polite"/);
});
