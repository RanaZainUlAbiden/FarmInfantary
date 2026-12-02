/**
 * Locks a backup with a password, in the owner's browser. The password never goes
 * to the server, so nobody but the owner can open the file. If the password is
 * lost the file cannot be opened by anyone.
 *
 * PBKDF2-SHA-256 (600,000 rounds) makes the key from the password. AES-256-GCM
 * encrypts and also detects any change to the file. The file's own heading is
 * covered by the check, so it cannot be altered either.
 */
export const BACKUP_FILE_FORMAT = 'FarmInfantary-encrypted-backup';
const ROUNDS = 600_000;
export const MIN_PASSWORD_LENGTH = 10;

const bytesToBase64 = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
};
const base64ToBytes = (text: string): Uint8Array => {
  const raw = atob(text), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
};
const heading = (rounds: number): Uint8Array => new TextEncoder().encode(`${BACKUP_FILE_FORMAT}|1|PBKDF2-SHA256|${rounds}|AES-256-GCM|gzip`);

async function keyFrom(password: string, salt: Uint8Array, rounds: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: rounds },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  void writer.write(bytes as BufferSource).then(() => writer.close()).catch(() => {});
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

export async function encryptBackup(plain: string, password: string): Promise<string> {
  if ([...password].length < MIN_PASSWORD_LENGTH) throw new Error(`Use a password of at least ${MIN_PASSWORD_LENGTH} characters.`);
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const packed = await pipe(new TextEncoder().encode(plain), new CompressionStream('gzip'));
  const key = await keyFrom(password, salt, ROUNDS);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: heading(ROUNDS) as BufferSource }, key, packed as BufferSource));
  return JSON.stringify({ format: BACKUP_FILE_FORMAT, version: 1, kdf: 'PBKDF2-SHA256', rounds: ROUNDS, cipher: 'AES-256-GCM', compression: 'gzip',
    salt: bytesToBase64(salt), iv: bytesToBase64(iv), data: bytesToBase64(sealed) });
}

/** Throws one plain message whether the password is wrong or the file was changed. */
export async function decryptBackup(fileText: string, password: string): Promise<string> {
  const bad = new Error('Wrong password, or this file is damaged.');
  let file: any;
  try { file = JSON.parse(fileText); } catch { throw new Error('This is not a FarmInfantary backup file.'); }
  if (!file || file.format !== BACKUP_FILE_FORMAT || file.version !== 1 || file.kdf !== 'PBKDF2-SHA256' || file.cipher !== 'AES-256-GCM' || file.compression !== 'gzip'
    || typeof file.salt !== 'string' || typeof file.iv !== 'string' || typeof file.data !== 'string') throw new Error('This is not a FarmInfantary backup file.');
  // Never let a file set the work to an absurd amount (or none at all).
  if (!Number.isInteger(file.rounds) || file.rounds < 100_000 || file.rounds > 5_000_000) throw new Error('This is not a FarmInfantary backup file.');
  try {
    const key = await keyFrom(password, base64ToBytes(file.salt), file.rounds);
    const packed = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(file.iv) as BufferSource, additionalData: heading(file.rounds) as BufferSource },
      key, base64ToBytes(file.data) as BufferSource));
    return new TextDecoder().decode(await pipe(packed, new DecompressionStream('gzip')));
  } catch { throw bad; }
}
