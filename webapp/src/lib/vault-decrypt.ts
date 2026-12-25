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
