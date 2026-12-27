'use strict';

/**
 * Encrypts small secrets (such as a bKash PIN) at rest with AES-256-GCM.
 *
 * Key: PIN_ENCRYPTION_KEY from the environment, at least 32 characters. It is hashed with
 * SHA-256 to get a 256-bit key. Generate one with: openssl rand -base64 32
 *
 * If the key is missing or too short, encrypt() and decrypt() refuse to run, so a secret is
 * never stored in plain text.
 */

const crypto = require('node:crypto');

const MIN_KEY_LENGTH = 32;
const VERSION = 'v1';

function getKey() {
  const raw = (process.env.PIN_ENCRYPTION_KEY || '').trim();
  if (raw.length < MIN_KEY_LENGTH) return null;
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

function isEncryptionConfigured() {
  return getKey() !== null;
}

function encryptSecret(plain) {
  const key = getKey();
  if (!key) {
    const err = new Error('PIN_ENCRYPTION_KEY is not configured.');
    err.code = 'PIN_ENCRYPTION_NOT_CONFIGURED';
    throw err;
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

function decryptSecret(blob) {
  const key = getKey();
  if (!key) {
    const err = new Error('PIN_ENCRYPTION_KEY is not configured.');
    err.code = 'PIN_ENCRYPTION_NOT_CONFIGURED';
    throw err;
  }
  const [version, ivB64, tagB64, ctB64] = String(blob || '').split(':');
  if (version !== VERSION || !ivB64 || !tagB64 || !ctB64) {
    throw new Error('Unrecognised secret format.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
}

module.exports = { encryptSecret, decryptSecret, isEncryptionConfigured };
