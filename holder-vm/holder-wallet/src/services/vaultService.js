/**
 * Secure Holder Wallet Storage Service
 * Implements OWASP A04 (Insecure Design) Remediation:
 * - Uses WebCrypto API
 * - PBKDF2 Key Derivation (100,000 iterations, SHA-256)
 * - AES-GCM 256-bit Authenticated Encryption with unique salt & IV
 * - Prevents plaintext private keys from ever being written to localStorage
 */

const ITERATIONS = 100000;

async function deriveKey(passphrase, salt) {
  const enc = new TextEncoder();
  const baseKey = await window.crypto.subtle.importKey(
    'raw',
    enc.encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  return window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: ITERATIONS,
      hash: 'SHA-256'
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptKey(plainTextKey, passphrase) {
  if (!plainTextKey || !passphrase) {
    throw new Error('Key and passphrase are required for encryption');
  }

  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveKey(passphrase, salt);

  const enc = new TextEncoder();
  const cipherBuffer = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    enc.encode(plainTextKey)
  );

  return {
    cipherText: Array.from(new Uint8Array(cipherBuffer)).map(b => b.toString(16).padStart(2, '0')).join(''),
    iv: Array.from(iv).map(b => b.toString(16).padStart(2, '0')).join(''),
    salt: Array.from(salt).map(b => b.toString(16).padStart(2, '0')).join('')
  };
}

export async function decryptKey(vaultObj, passphrase) {
  if (!vaultObj || !vaultObj.cipherText || !vaultObj.iv || !vaultObj.salt) {
    throw new Error('Invalid vault object structure');
  }

  const salt = new Uint8Array(vaultObj.salt.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));
  const iv = new Uint8Array(vaultObj.iv.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));
  const cipherBytes = new Uint8Array(vaultObj.cipherText.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));

  const aesKey = await deriveKey(passphrase, salt);
  const decryptedBuffer = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    cipherBytes
  );

  return new TextDecoder().decode(decryptedBuffer);
}

export async function saveSecureWallet(userId, privateKeyHex, passphrase) {
  const encrypted = await encryptKey(privateKeyHex, passphrase);
  localStorage.setItem(`ssi-vault-${userId}`, JSON.stringify(encrypted));
  // Remove any legacy plaintext session key from storage
  localStorage.removeItem(`ssi-auth-session`);
  return encrypted;
}

export async function unlockSecureWallet(userId, passphrase) {
  const raw = localStorage.getItem(`ssi-vault-${userId}`);
  if (!raw) return null;
  const vaultObj = JSON.parse(raw);
  return await decryptKey(vaultObj, passphrase);
}

export function hasSecureWallet(userId) {
  return Boolean(localStorage.getItem(`ssi-vault-${userId}`));
}

export function removeSecureWallet(userId) {
  localStorage.removeItem(`ssi-vault-${userId}`);
  localStorage.removeItem(`ssi-auth-session`);
}
