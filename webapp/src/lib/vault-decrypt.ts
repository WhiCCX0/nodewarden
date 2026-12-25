import { base64ToBytes, decryptBw, decryptStr } from './crypto';
import { deriveSendKeyParts, looksLikeCipherString } from './app-support';
import type { Cipher, Folder, Send } from './types';
import { decryptSingleCipher } from './decrypt-cipher';

export interface DecryptVaultCoreArgs {
  folders: Folder[];
  ciphers: Cipher[];
  symEncKeyB64: string;
  symMacKeyB64: string;
}

export interface DecryptVaultCoreResult {
  folders: Folder[];
  ciphers: Cipher[];
  keyMismatchCipherIds: string[];
  uriChecksumCipherIds: string[];
}

export interface RepairCandidateSelection {
  keyMismatchCandidates: Cipher[];
  uriChecksumCandidates: Cipher[];
}

export interface VaultDecryptCacheEntry<T> {
  raw: T;
  decrypted: T;
}

interface CachedCipher extends VaultDecryptCacheEntry<Cipher> {
  keyMismatch: boolean;
  uriChecksum: boolean;
}

export interface VaultDecryptCache {
  scopeKey: string;
  folders: Map<string, VaultDecryptCacheEntry<Folder>>;
  ciphers: Map<string, CachedCipher>;
}

export interface VaultDecryptDiffPlan {
  scopeKey: string;
  folderSlots: Array<{ raw: Folder; hit: Folder | null }>;
  cipherSlots: Array<{ raw: Cipher; hit: CachedCipher | null }>;
  missFolders: Folder[];
  missCiphers: Cipher[];
}

export function buildVaultDecryptScopeKey(
  vaultCacheKey: string,
  symEncKeyB64: string,
  symMacKeyB64: string
): string {
  return `${vaultCacheKey}\0${symEncKeyB64}\0${symMacKeyB64}`;
}

export function createVaultDecryptCache(scopeKey = ''): VaultDecryptCache {
  return {
    scopeKey,
    folders: new Map(),
    ciphers: new Map(),
  };
}

// Sync can preserve the revision when it repairs a nested field or attachment.
// Unchanged local records share references. For JSON sync copies compare the entire record.
function sameRecord<T extends Cipher | Folder>(cached: T, incoming: T): boolean {
  return cached === incoming || (
    !!incoming.revisionDate &&
    cached.revisionDate === incoming.revisionDate &&
    JSON.stringify(cached) === JSON.stringify(incoming)
  );
}

export function planIncrementalVaultDecrypt(
  cache: VaultDecryptCache | null | undefined,
  scopeKey: string,
  folders: Folder[],
  ciphers: Cipher[]
): VaultDecryptDiffPlan {
  const activeCache = cache && cache.scopeKey === scopeKey ? cache : null;
  const prevFolders = activeCache?.folders;
  const prevCiphers = activeCache?.ciphers;

  const folderSlots: Array<{ raw: Folder; hit: Folder | null }> = [];
  const missFolders: Folder[] = [];
  for (const folder of folders) {
    const entry = folder.id ? prevFolders?.get(folder.id) : undefined;
    if (entry && sameRecord(entry.raw, folder)) {
      folderSlots.push({ raw: folder, hit: entry.decrypted });
    } else {
      folderSlots.push({ raw: folder, hit: null });
      missFolders.push(folder);
    }
  }

  const cipherSlots: VaultDecryptDiffPlan['cipherSlots'] = [];
  const missCiphers: Cipher[] = [];
  for (const cipher of ciphers) {
    const entry = cipher.id ? prevCiphers?.get(cipher.id) : undefined;
    if (entry && sameRecord(entry.raw, cipher)) {
      cipherSlots.push({ raw: cipher, hit: entry.raw === cipher ? entry : { ...entry, raw: cipher } });
    } else {
      cipherSlots.push({ raw: cipher, hit: null });
      missCiphers.push(cipher);
    }
  }

  return {
    scopeKey,
    folderSlots,
    cipherSlots,
    missFolders,
    missCiphers,
  };
}

export function mergeIncrementalVaultDecrypt(
  plan: VaultDecryptDiffPlan,
  decryptedMisses: DecryptVaultCoreResult
): { result: DecryptVaultCoreResult; cache: VaultDecryptCache } {
  const nextFoldersCache = new Map<string, VaultDecryptCacheEntry<Folder>>();
  const folders: Folder[] = [];
  let missFolderIndex = 0;
  for (const slot of plan.folderSlots) {
    const decrypted = slot.hit ?? decryptedMisses.folders[missFolderIndex++];
    folders.push(decrypted);
    if (slot.raw.id) {
      nextFoldersCache.set(slot.raw.id, { raw: slot.raw, decrypted });
    }
  }

  const nextCiphersCache = new Map<string, CachedCipher>();
  const ciphers: Cipher[] = [];
  const keyMismatchIds = new Set(decryptedMisses.keyMismatchCipherIds);
  const uriChecksumIds = new Set(decryptedMisses.uriChecksumCipherIds);
  const keyMismatchCipherIds: string[] = [];
  const uriChecksumCipherIds: string[] = [];
  let missCipherIndex = 0;
  for (const { raw, hit } of plan.cipherSlots) {
    const entry = hit ?? {
      raw,
      decrypted: decryptedMisses.ciphers[missCipherIndex++],
      keyMismatch: keyMismatchIds.has(raw.id),
      uriChecksum: uriChecksumIds.has(raw.id),
    };
    ciphers.push(entry.decrypted);
    if (entry.keyMismatch) keyMismatchCipherIds.push(raw.id);
    if (entry.uriChecksum) uriChecksumCipherIds.push(raw.id);
    if (raw.id) nextCiphersCache.set(raw.id, entry);
  }

  return {
    result: { folders, ciphers, keyMismatchCipherIds, uriChecksumCipherIds },
    cache: {
      scopeKey: plan.scopeKey,
      folders: nextFoldersCache,
      ciphers: nextCiphersCache,
    },
  };
}

export interface DecryptSendsArgs {
  sends: Send[];
  symEncKeyB64: string;
  symMacKeyB64: string;
  origin: string;
}

async function decryptField(
  value: string | null | undefined,
  enc: Uint8Array,
  mac: Uint8Array
): Promise<string> {
  if (!value || typeof value !== 'string') return '';
  try {
    return await decryptStr(value, enc, mac);
  } catch {
    return looksLikeCipherString(value) ? '' : value;
  }
}

export async function decryptVaultCore(args: DecryptVaultCoreArgs): Promise<DecryptVaultCoreResult> {
  const userEnc = base64ToBytes(args.symEncKeyB64);
  const userMac = base64ToBytes(args.symMacKeyB64);

  const folders = await Promise.all(
    args.folders.map(async (folder) => ({
      ...folder,
      decName: await decryptField(folder.name, userEnc, userMac),
    }))
  );

  const keyMismatchCipherIds: string[] = [];
  const uriChecksumCipherIds: string[] = [];
  const ciphers = await Promise.all(
    args.ciphers.map((cipher) =>
      decryptSingleCipher(cipher, userEnc, userMac, (flags) => {
        if (!cipher.id) return;
        if (flags.needsKeyMismatchRepair) keyMismatchCipherIds.push(cipher.id);
        if (flags.needsUriChecksumRepair) uriChecksumCipherIds.push(cipher.id);
      })
    )
  );

  return { folders, ciphers, keyMismatchCipherIds, uriChecksumCipherIds };
}

export function selectRepairCandidates(
  result: Pick<DecryptVaultCoreResult, 'ciphers' | 'keyMismatchCipherIds' | 'uriChecksumCipherIds'>,
  verifiedRevisions: Map<string, string>,
): RepairCandidateSelection {
  const currentIds = new Set<string>();
  for (const cipher of result.ciphers) {
    if (cipher.id) currentIds.add(cipher.id);
  }
  for (const id of verifiedRevisions.keys()) {
    if (!currentIds.has(id)) {
      verifiedRevisions.delete(id);
    }
  }

  const keyMismatchIds = new Set(result.keyMismatchCipherIds);
  const uriChecksumIds = new Set(result.uriChecksumCipherIds);
  const keyMismatchCandidates: Cipher[] = [];
  const uriChecksumCandidates: Cipher[] = [];

  for (const cipher of result.ciphers) {
    if (!cipher.id) continue;
    const revision = cipher.revisionDate || '';
    if (verifiedRevisions.get(cipher.id) === revision) continue;
    const needsKeyMismatch = keyMismatchIds.has(cipher.id);
    const needsUriChecksum = uriChecksumIds.has(cipher.id);
    if (!needsKeyMismatch && !needsUriChecksum) {
      verifiedRevisions.set(cipher.id, revision);
      continue;
    }
    if (needsKeyMismatch) keyMismatchCandidates.push(cipher);
    if (needsUriChecksum) uriChecksumCandidates.push(cipher);
  }

  return { keyMismatchCandidates, uriChecksumCandidates };
}

export function markCiphersVerified(ciphers: readonly Cipher[], verifiedRevisions: Map<string, string>): void {
  for (const cipher of ciphers) {
    if (!cipher.id) continue;
    verifiedRevisions.set(cipher.id, cipher.revisionDate || '');
  }
}

export async function decryptSends(args: DecryptSendsArgs): Promise<Send[]> {
  const userEnc = base64ToBytes(args.symEncKeyB64);
  const userMac = base64ToBytes(args.symMacKeyB64);
  return Promise.all(
    args.sends.map(async (send) => {
      const nextSend: Send = { ...send };
      try {
        if (send.key) {
          const sendKeyRaw = await decryptBw(send.key, userEnc, userMac);
          const derived = await deriveSendKeyParts(sendKeyRaw);
          nextSend.decName = await decryptField(send.name || '', derived.enc, derived.mac);
          nextSend.decNotes = await decryptField(send.notes || '', derived.enc, derived.mac);
          nextSend.decText = await decryptField(send.text?.text || '', derived.enc, derived.mac);
          if (send.file?.fileName) {
            const decFileName = await decryptField(send.file.fileName, derived.enc, derived.mac);
            nextSend.file = {
              ...(send.file || {}),
              fileName: decFileName || send.file.fileName,
            };
          }
          nextSend.decShareKey = btoa(String.fromCharCode(...sendKeyRaw))
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/g, '');
          nextSend.shareUrl = `${args.origin}/#/send/${send.accessId}/${nextSend.decShareKey}`;
        } else {
          nextSend.decName = '';
          nextSend.decNotes = '';
          nextSend.decText = '';
        }
      } catch {
        nextSend.decName = 'Decrypt failed';
      }
      return nextSend;
    })
  );
}
