import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildCacheVersion, collectPrecacheUrls, type PrecacheBundleEntry } from '../webapp/vite.config.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(repoRoot, 'dist');
const swPath = path.join(distDir, 'sw.js');

const LAZY_ROUTE_CHUNKS = [
  'VaultPage',
  'SendsPage',
  'PasswordGeneratorPage',
  'PasswordSecurityPage',
  'TotpCodesPage',
  'SettingsPage',
  'DomainRulesPage',
  'SecurityDevicesPage',
  'AdminPage',
  'LogCenterPage',
  'BackupCenterPage',
  'ImportPage',
];

function parsePrecacheUrls(swSource: string): string[] {
  const match = swSource.match(/const PRECACHE_URLS = (\[[\s\S]*?\]);/);
  assert.ok(match, 'dist/sw.js must define PRECACHE_URLS');
  const parsed: unknown = JSON.parse(match[1]);
  assert.ok(Array.isArray(parsed), 'PRECACHE_URLS must be a JSON array');
  return parsed as string[];
}

function parseCacheVersion(swSource: string): string {
  const match = swSource.match(/const CACHE_VERSION = ("[^"]+");/);
  assert.ok(match, 'dist/sw.js must define CACHE_VERSION');
  return JSON.parse(match[1]) as string;
}

test('dist/sw.js precaches only core shell assets and excludes locale and lazy route chunks', async () => {
  assert.ok(existsSync(swPath), 'dist/sw.js not found; run `npm run build` before running this test');

  const swSource = await readFile(swPath, 'utf8');
  const precacheUrls = parsePrecacheUrls(swSource);
  const cacheVersion = parseCacheVersion(swSource);

  assert.match(cacheVersion, /^nodewarden-pwa-(?:app|demo)-[0-9a-f]{16}$/);

  const requiredStaticUrls = [
    '/',
    '/index.html',
    '/vault',
    '/manifest.webmanifest',
    '/nodewarden-logo.svg',
    '/nodewarden-logo-bg.svg',
    '/nodewarden-wordmark.svg',
    '/favicon.ico',
    '/favicon-32.png',
    '/apple-touch-icon.png',
    '/icon-192.png',
    '/icon-512.png',
    '/logo-64.png',
  ];
  for (const url of requiredStaticUrls) {
    assert.ok(precacheUrls.includes(url), `PRECACHE_URLS must include core shell URL ${url}`);
  }

  assert.ok(
    precacheUrls.some((url) => /^\/assets\/index-[^/]+\.js$/.test(url)),
    'PRECACHE_URLS must include the entry JS bundle',
  );
  assert.ok(
    precacheUrls.some((url) => /^\/assets\/rolldown-runtime-[^/]+\.js$/.test(url)),
    'PRECACHE_URLS must include the rolldown-runtime static import',
  );
  assert.ok(
    precacheUrls.some((url) => /^\/assets\/shared-[^/]+\.js$/.test(url)),
    'PRECACHE_URLS must include the shared static import',
  );
  assert.ok(
    precacheUrls.some((url) => /^\/assets\/index-[^/]+\.css$/.test(url)),
    'PRECACHE_URLS must include the entry CSS asset',
  );
  assert.ok(
    precacheUrls.some((url) => /^\/assets\/vault-decrypt\.worker-[^/]+\.js$/.test(url)),
    'PRECACHE_URLS must include the vault decryption worker asset',
  );

  // Verify dynamic chunks actually exist in dist/assets so exclusion assertions are meaningful.
  const distAssets = await readdir(path.join(distDir, 'assets'));
  const distI18nChunks = distAssets.filter((name) => /^i18n-[^/]+\.js$/.test(name));
  assert.ok(distI18nChunks.length >= 11, `Expected at least 11 i18n chunks in dist/assets, found ${distI18nChunks.length}`);

  for (const routeName of LAZY_ROUTE_CHUNKS) {
    assert.ok(
      distAssets.some((name) => name.startsWith(`${routeName}-`) && name.endsWith('.js')),
      `Expected lazy route chunk ${routeName}-*.js in dist/assets`,
    );
  }

  const precachedI18n = precacheUrls.filter((url) => /^\/assets\/i18n-[^/]+\.js$/.test(url));
  assert.deepEqual(precachedI18n, [], `PRECACHE_URLS must not include locale chunks: ${precachedI18n.join(', ')}`);

  const precachedLazyRoutes = precacheUrls.filter((url) =>
    LAZY_ROUTE_CHUNKS.some(
      (routeName) =>
        url.startsWith(`/assets/${routeName}-`) &&
        url.endsWith('.js') &&
        !url.slice('/assets/'.length).includes('/'),
    ),
  );
  assert.deepEqual(
    precachedLazyRoutes,
    [],
    `PRECACHE_URLS must not include lazy route chunks: ${precachedLazyRoutes.join(', ')}`,
  );

  // Verify all precached /assets/* files exist on disk.
  for (const url of precacheUrls.filter((entry) => entry.startsWith('/assets/'))) {
    assert.ok(existsSync(path.join(distDir, url.slice(1))), `Precached asset ${url} must exist in dist/`);
  }

  // Verify existing service worker routing and runtime cache rules remain intact.
  assert.match(swSource, /const NEVER_CACHE_PATH_RE =/);
  assert.match(swSource, /url\.pathname\.endsWith\('-connector\.html'\)/);
  assert.match(swSource, /const OFFLINE_FALLBACK_HTML =/);
  assert.match(swSource, /const RUNTIME_CACHE = 'nodewarden-pwa-runtime-v1';/);
  assert.match(swSource, /STATIC_PATH_RE\.test\(url\.pathname\).*request\.destination === 'script'.*event\.respondWith\(cacheFirst\(request\)\)/s);
});

test('collectPrecacheUrls walks entry chunks and static imports while excluding dynamic-entry chunks', () => {
  const bundle: Record<string, PrecacheBundleEntry> = {
    'index.html': { type: 'asset' },
    'robots.txt': { type: 'asset' },
    'sw.js': { type: 'asset' },
    'assets/index-AAA.js.map': { type: 'asset' },
    'assets/index-AAA.css': { type: 'asset' },
    'assets/vault-decrypt.worker-WWW.js': { type: 'asset' },
    'assets/index-AAA.js': {
      type: 'chunk',
      isEntry: true,
      isDynamicEntry: false,
      imports: ['assets/rolldown-runtime-RRR.js', 'assets/shared-SSS.js'],
    },
    'assets/rolldown-runtime-RRR.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: false,
      imports: [],
    },
    'assets/shared-SSS.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: false,
      imports: ['assets/transitive-TTT.js'],
    },
    'assets/transitive-TTT.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: false,
      imports: [],
    },
    'assets/i18n-ja-JJJ.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: true,
      imports: ['assets/locale-helper-HHH.js'],
    },
    'assets/locale-helper-HHH.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: false,
      imports: [],
    },
    'assets/AdminPage-ADM.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: true,
      imports: ['assets/shared-SSS.js'],
    },
  };

  const urls = collectPrecacheUrls(bundle);

  assert.ok(urls.includes('/assets/index-AAA.js'));
  assert.ok(urls.includes('/assets/rolldown-runtime-RRR.js'));
  assert.ok(urls.includes('/assets/shared-SSS.js'));
  assert.ok(urls.includes('/assets/transitive-TTT.js'));
  assert.ok(urls.includes('/assets/index-AAA.css'));
  assert.ok(urls.includes('/assets/vault-decrypt.worker-WWW.js'));

  assert.ok(!urls.includes('/robots.txt'));
  assert.ok(!urls.includes('/sw.js'));
  assert.ok(!urls.includes('/assets/index-AAA.js.map'));
  assert.ok(!urls.includes('/assets/i18n-ja-JJJ.js'));
  assert.ok(!urls.includes('/assets/locale-helper-HHH.js'));
  assert.ok(!urls.includes('/assets/AdminPage-ADM.js'));
});

test('CACHE_VERSION stays unchanged when only locale or lazy route chunks change', () => {
  const baseBundle: Record<string, PrecacheBundleEntry> = {
    'index.html': { type: 'asset' },
    'assets/index-AAA.css': { type: 'asset' },
    'assets/vault-decrypt.worker-WWW.js': { type: 'asset' },
    'assets/index-AAA.js': {
      type: 'chunk',
      isEntry: true,
      isDynamicEntry: false,
      imports: ['assets/shared-SSS.js'],
    },
    'assets/shared-SSS.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: false,
      imports: [],
    },
    'assets/i18n-fr-OLD.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: true,
      imports: [],
    },
    'assets/AdminPage-OLD.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: true,
      imports: ['assets/shared-SSS.js'],
    },
  };

  const updatedDynamicBundle: Record<string, PrecacheBundleEntry> = {
    ...baseBundle,
    'assets/i18n-fr-NEW.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: true,
      imports: [],
    },
    'assets/AdminPage-NEW.js': {
      type: 'chunk',
      isEntry: false,
      isDynamicEntry: true,
      imports: ['assets/shared-SSS.js'],
    },
  };
  delete updatedDynamicBundle['assets/i18n-fr-OLD.js'];
  delete updatedDynamicBundle['assets/AdminPage-OLD.js'];

  const baseUrls = collectPrecacheUrls(baseBundle);
  const updatedDynamicUrls = collectPrecacheUrls(updatedDynamicBundle);

  assert.deepEqual(updatedDynamicUrls, baseUrls);
  assert.equal(buildCacheVersion(false, updatedDynamicUrls), buildCacheVersion(false, baseUrls));
  assert.notEqual(buildCacheVersion(true, baseUrls), buildCacheVersion(false, baseUrls));
  assert.match(buildCacheVersion(true, baseUrls), /^demo-[0-9a-f]{16}$/);
  assert.match(buildCacheVersion(false, baseUrls), /^app-[0-9a-f]{16}$/);
});
