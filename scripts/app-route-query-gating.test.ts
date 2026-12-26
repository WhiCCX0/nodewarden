import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';

const APP_TSX_PATH = path.resolve(process.cwd(), 'webapp/src/App.tsx');

const SETTINGS_ACCOUNT_ROUTE = '/settings/account';
const SETTINGS_DOMAIN_RULES_ROUTE = '/settings/domain-rules';
const DEVICE_MANAGEMENT_ROUTE = '/settings/security/device-management';
const LEGACY_DEVICE_MANAGEMENT_ROUTE = '/security/devices';

function normalizeRoutePath(routePath: string): string {
  const pathOnly = String(routePath || '/').split('?')[0].split('#')[0];
  const normalized = pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : '/';
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

test('finalizeLogin profile cache seeding deduplicates getProfile across same and updated cache keys', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  let getProfileCalls = 0;
  let resolveLoginProfile!: (profile: { id: string; email: string; role: string }) => void;
  const loginProfilePromise = new Promise<{ id: string; email: string; role: string }>((resolve) => {
    resolveLoginProfile = resolve;
  });

  // Simulates completeLogin() starting getProfile(tempFetch) once.
  const eagerGetProfile = () => {
    getProfileCalls += 1;
    return loginProfilePromise;
  };
  const queryFnGetProfile = () => {
    getProfileCalls += 1;
    return Promise.resolve({ id: 'user-42', email: 'alice@example.com', role: 'admin' });
  };

  // Case 1: transient profile lacks id, so initialCacheKey falls back to email.
  const transientProfile = { id: '', email: 'alice@example.com', role: 'user' };
  const initialCacheKey = String(transientProfile.id || transientProfile.email || '').trim();
  const profilePromise = eagerGetProfile();

  void queryClient.prefetchQuery({
    queryKey: ['profile', initialCacheKey],
    queryFn: () => profilePromise,
    staleTime: 30_000,
  });

  // Mounting profileQuery on phase === 'app' with initialCacheKey must attach to in-flight prefetchQuery.
  const observer = new QueryObserver(queryClient, {
    queryKey: ['profile', initialCacheKey],
    queryFn: queryFnGetProfile,
    enabled: true,
    staleTime: 30_000,
  });
  const unsubscribe = observer.subscribe(() => {});
  await flushMicrotasks();
  assert.equal(getProfileCalls, 1, 'profileQuery must deduplicate against prefetched login.profilePromise');

  // Resolve login.profilePromise with hydrated id -> seed hydratedCacheKey before switching observer key.
  const hydratedProfile = { id: 'user-42', email: 'alice@example.com', role: 'admin' };
  resolveLoginProfile(hydratedProfile);
  await profilePromise;

  const hydratedCacheKey = String(hydratedProfile.id || transientProfile.email || '').trim();
  assert.notEqual(hydratedCacheKey, initialCacheKey);
  queryClient.setQueryData(['profile', hydratedCacheKey], hydratedProfile);

  observer.setOptions({
    queryKey: ['profile', hydratedCacheKey],
    queryFn: queryFnGetProfile,
    enabled: true,
    staleTime: 30_000,
  });
  await flushMicrotasks();

  assert.equal(getProfileCalls, 1, 'switching vaultCacheKey from email to hydratedProfile.id must not refetch getProfile');
  assert.deepEqual(observer.getCurrentResult().data, hydratedProfile);

  unsubscribe();
  queryClient.clear();
});

test('route-gated queries stay idle on /vault and fetch on demand per active route (including trailing slashes)', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const calls = {
    listAdminUsers: 0,
    listAdminInvites: 0,
    getTwoFactorProviderStatus: 0,
    getAuthorizedDevices: 0,
    getDomainRules: 0,
  };

  const cacheKey = 'user-admin-1';
  const createOptions = (route: string, isAdmin: boolean) => {
    const normalizedLocation = normalizeRoutePath(route);
    return {
      users: {
        queryKey: ['admin-users', cacheKey] as const,
        queryFn: async () => {
          calls.listAdminUsers += 1;
          return [];
        },
        enabled: isAdmin && normalizedLocation === '/admin',
        staleTime: 30_000,
      },
      invites: {
        queryKey: ['admin-invites', cacheKey] as const,
        queryFn: async () => {
          calls.listAdminInvites += 1;
          return [];
        },
        enabled: isAdmin && normalizedLocation === '/admin',
        staleTime: 30_000,
      },
      twoFactor: {
        queryKey: ['two-factor-status', cacheKey] as const,
        queryFn: async () => {
          calls.getTwoFactorProviderStatus += 1;
          return { totpEnabled: false, yubikeyEnabled: false, passkeyEnabled: false };
        },
        enabled: normalizedLocation === SETTINGS_ACCOUNT_ROUTE,
        staleTime: 30_000,
      },
      devices: {
        queryKey: ['authorized-devices', cacheKey] as const,
        queryFn: async () => {
          calls.getAuthorizedDevices += 1;
          return [];
        },
        enabled: normalizedLocation === DEVICE_MANAGEMENT_ROUTE || normalizedLocation === LEGACY_DEVICE_MANAGEMENT_ROUTE,
        staleTime: 30_000,
      },
      domainRules: {
        queryKey: ['domain-rules', cacheKey] as const,
        queryFn: async () => {
          calls.getDomainRules += 1;
          return { equivalentDomains: [], globalEquivalentDomains: [] };
        },
        enabled: normalizedLocation === SETTINGS_DOMAIN_RULES_ROUTE,
        staleTime: 30_000,
      },
    };
  };

  const initial = createOptions('/vault', true);
  const usersObs = new QueryObserver(queryClient, initial.users);
  const invitesObs = new QueryObserver(queryClient, initial.invites);
  const twoFactorObs = new QueryObserver(queryClient, initial.twoFactor);
  const devicesObs = new QueryObserver(queryClient, initial.devices);
  const domainRulesObs = new QueryObserver(queryClient, initial.domainRules);

  const unsubs = [
    usersObs.subscribe(() => {}),
    invitesObs.subscribe(() => {}),
    twoFactorObs.subscribe(() => {}),
    devicesObs.subscribe(() => {}),
    domainRulesObs.subscribe(() => {}),
  ];

  const navigateTo = async (route: string) => {
    const next = createOptions(route, true);
    usersObs.setOptions(next.users);
    invitesObs.setOptions(next.invites);
    twoFactorObs.setOptions(next.twoFactor);
    devicesObs.setOptions(next.devices);
    domainRulesObs.setOptions(next.domainRules);
    await flushMicrotasks();
  };

  // Mounting on /vault must not fire any of the 5 off-vault queries.
  await flushMicrotasks();
  assert.deepEqual(calls, {
    listAdminUsers: 0,
    listAdminInvites: 0,
    getTwoFactorProviderStatus: 0,
    getAuthorizedDevices: 0,
    getDomainRules: 0,
  });

  // Invalidating authorized-devices while on /vault must not trigger an off-route fetch.
  await queryClient.invalidateQueries({ queryKey: ['authorized-devices', cacheKey] });
  await flushMicrotasks();
  assert.equal(calls.getAuthorizedDevices, 0, 'invalidateQueries on /vault must not fetch disabled authorizedDevicesQuery');

  // Navigating to /settings/account/ triggers only twoFactorStatusQuery.
  await navigateTo('/settings/account/');
  assert.deepEqual(calls, {
    listAdminUsers: 0,
    listAdminInvites: 0,
    getTwoFactorProviderStatus: 1,
    getAuthorizedDevices: 0,
    getDomainRules: 0,
  });

  // Navigating to /settings/security/device-management triggers only authorizedDevicesQuery.
  await navigateTo('/settings/security/device-management');
  assert.deepEqual(calls, {
    listAdminUsers: 0,
    listAdminInvites: 0,
    getTwoFactorProviderStatus: 1,
    getAuthorizedDevices: 1,
    getDomainRules: 0,
  });

  // Returning to /vault and receiving a device-status invalidation marks cache stale without fetching.
  await navigateTo('/vault');
  await queryClient.invalidateQueries({ queryKey: ['authorized-devices', cacheKey] });
  await flushMicrotasks();
  assert.equal(calls.getAuthorizedDevices, 1, 'off-route invalidation must defer refetch until route activation');

  // Navigating to legacy /security/devices/ fetches the invalidated authorized-devices query.
  await navigateTo('/security/devices/');
  assert.equal(calls.getAuthorizedDevices, 2, 'navigating to /security/devices/ must refetch invalidated devices query');

  // Navigating to /settings/domain-rules triggers only domainRulesQuery.
  await navigateTo('/settings/domain-rules');
  assert.deepEqual(calls, {
    listAdminUsers: 0,
    listAdminInvites: 0,
    getTwoFactorProviderStatus: 1,
    getAuthorizedDevices: 2,
    getDomainRules: 1,
  });

  // Navigating to /admin/ triggers only usersQuery and invitesQuery.
  await navigateTo('/admin/');
  assert.deepEqual(calls, {
    listAdminUsers: 1,
    listAdminInvites: 1,
    getTwoFactorProviderStatus: 1,
    getAuthorizedDevices: 2,
    getDomainRules: 1,
  });

  for (const unsub of unsubs) unsub();
  queryClient.clear();
});

test('webapp/src/App.tsx wires route gating, profile cache seeding, and device query invalidation', () => {
  const source = fs.readFileSync(APP_TSX_PATH, 'utf8').replace(/\r\n/g, '\n');

  // Requirement 1: normalizedLocation computed before usersQuery and not redeclared later.
  const normalizedDeclMatches = source.match(/const normalizedLocation = normalizeRoutePath\(location\);/g) || [];
  assert.equal(normalizedDeclMatches.length, 1, 'normalizedLocation should be declared exactly once');
  const normalizedDeclIndex = source.indexOf('const normalizedLocation = normalizeRoutePath(location);');
  const usersQueryIndex = source.indexOf('const usersQuery = useQuery({');
  assert.ok(normalizedDeclIndex > 0 && normalizedDeclIndex < usersQueryIndex, 'normalizedLocation must precede usersQuery');

  // Requirements 2-5: all five queries gate on normalizedLocation.
  assert.match(
    source,
    /const usersQuery = useQuery\(\{[\s\S]*?enabled:[\s\S]*?normalizedLocation === '\/admin'/,
    'usersQuery must gate on normalizedLocation === "/admin"'
  );
  assert.match(
    source,
    /const invitesQuery = useQuery\(\{[\s\S]*?enabled:[\s\S]*?normalizedLocation === '\/admin'/,
    'invitesQuery must gate on normalizedLocation === "/admin"'
  );
  assert.match(
    source,
    /const twoFactorStatusQuery = useQuery\(\{[\s\S]*?enabled:[\s\S]*?normalizedLocation === SETTINGS_ACCOUNT_ROUTE/,
    'twoFactorStatusQuery must gate on SETTINGS_ACCOUNT_ROUTE'
  );
  assert.match(
    source,
    /const authorizedDevicesQuery = useQuery\(\{[\s\S]*?enabled:[\s\S]*?normalizedLocation === DEVICE_MANAGEMENT_ROUTE \|\| normalizedLocation === LEGACY_DEVICE_MANAGEMENT_ROUTE/,
    'authorizedDevicesQuery must gate on DEVICE_MANAGEMENT_ROUTE or LEGACY_DEVICE_MANAGEMENT_ROUTE'
  );
  assert.match(
    source,
    /const domainRulesQuery = useQuery\(\{[\s\S]*?enabled:[\s\S]*?normalizedLocation === SETTINGS_DOMAIN_RULES_ROUTE/,
    'domainRulesQuery must gate on SETTINGS_DOMAIN_RULES_ROUTE'
  );

  // Requirement 6: refreshAuthorizedDevicesRef invalidates instead of unconditionally refetching.
  assert.match(
    source,
    /refreshAuthorizedDevicesRef\.current = async \(\) => \{[\s\S]*?queryClient\.invalidateQueries\(\{ queryKey: \['authorized-devices', vaultCacheKey \|\| session\?\.email\] \}\);/,
    'refreshAuthorizedDevicesRef must invalidate authorized-devices instead of calling refetch()'
  );

  // Requirement 7: finalizeLogin prefetches profilePromise before setPhase('app') and syncs changed hydratedCacheKey.
  const finalizeStart = source.indexOf('async function finalizeLogin(');
  const finalizeEnd = source.indexOf('async function handleLogin(', finalizeStart);
  const finalizeBody = source.slice(finalizeStart, finalizeEnd);
  const prefetchIdx = finalizeBody.indexOf("queryClient.prefetchQuery({\n        queryKey: ['profile', initialCacheKey]");
  const setPhaseIdx = finalizeBody.indexOf("setPhase('app');");
  assert.ok(prefetchIdx > 0 && prefetchIdx < setPhaseIdx, 'prefetchQuery must run before setPhase("app") in finalizeLogin');
  assert.ok(
    finalizeBody.includes("queryClient.setQueryData(['profile', hydratedCacheKey], hydratedProfile);"),
    'finalizeLogin must seed hydratedCacheKey when hydratedProfile.id changes the cache key'
  );
});
