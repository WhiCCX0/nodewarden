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
}

export interface VaultDecryptCacheEntry<T> {
  raw: T;
  decrypted: T;
}

export interface VaultDecryptCache {
  scopeKey: string;
  folders: Map<string, VaultDecryptCacheEntry<Folder>>;
  ciphers: Map<string, VaultDecryptCacheEntry<Cipher>>;
}

export interface VaultDecryptDiffPlan {
  scopeKey: string;
  folderSlots: Array<{ raw: Folder; hit: Folder | null }>;
  cipherSlots: Array<{ raw: Cipher; hit: Cipher | null }>;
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

function readOrganizationId(cipher: Cipher): string | null {
  const value = (cipher as { organizationId?: string | null }).organizationId;
  return value ?? null;
}

function isFolderCacheHit(cached: Folder, incoming: Folder): boolean {
  if (cached === incoming) return true;
  if (!incoming.id || cached.id !== incoming.id) return false;
  const revisionDate = String(incoming.revisionDate || '').trim();
  if (!revisionDate || String(cached.revisionDate || '').trim() !== revisionDate) return false;
  return (cached.name ?? null) === (incoming.name ?? null);
}

function isCipherCacheHit(cached: Cipher, incoming: Cipher): boolean {
  if (cached === incoming) return true;
  if (!incoming.id || cached.id !== incoming.id) return false;
  const revisionDate = String(incoming.revisionDate || '').trim();
  if (!revisionDate || String(cached.revisionDate || '').trim() !== revisionDate) return false;
  return (
    (cached.name ?? null) === (incoming.name ?? null)
    && (cached.key ?? null) === (incoming.key ?? null)
    && (cached.folderId ?? null) === (incoming.folderId ?? null)
    && Boolean(cached.favorite) === Boolean(incoming.favorite)
    && (cached.deletedDate ?? null) === (incoming.deletedDate ?? null)
    && (cached.archivedDate ?? null) === (incoming.archivedDate ?? null)
    && (cached.reprompt ?? 0) === (incoming.reprompt ?? 0)
    && readOrganizationId(cached) === readOrganizationId(incoming)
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
    if (entry && isFolderCacheHit(entry.raw, folder)) {
      folderSlots.push({ raw: folder, hit: entry.decrypted });
    } else {
      folderSlots.push({ raw: folder, hit: null });
      missFolders.push(folder);
    }
  }

  const cipherSlots: Array<{ raw: Cipher; hit: Cipher | null }> = [];
  const missCiphers: Cipher[] = [];
  for (const cipher of ciphers) {
    const entry = cipher.id ? prevCiphers?.get(cipher.id) : undefined;
    if (entry && isCipherCacheHit(entry.raw, cipher)) {
      cipherSlots.push({ raw: cipher, hit: entry.decrypted });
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

  const nextCiphersCache = new Map<string, VaultDecryptCacheEntry<Cipher>>();
  const ciphers: Cipher[] = [];
  let missCipherIndex = 0;
  for (const slot of plan.cipherSlots) {
    const decrypted = slot.hit ?? decryptedMisses.ciphers[missCipherIndex++];
    ciphers.push(decrypted);
    if (slot.raw.id) {
      nextCiphersCache.set(slot.raw.id, { raw: slot.raw, decrypted });
    }
  }

  return {
    result: { folders, ciphers },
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

  const ciphers = await Promise.all(args.ciphers.map((cipher) => decryptSingleCipher(cipher, userEnc, userMac)));

  return { folders, ciphers };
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
