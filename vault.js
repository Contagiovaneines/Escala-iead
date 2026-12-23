const crypto = require('node:crypto');

// AES-256-GCM. Cada valor é amarrado ao dono: copiar o de uma pessoa para outra não abre.
const PREFIX = 'enc1:';
let cachedKey = null;
function key() {
  const secret = process.env.SESSION_SECRET || (process.env.VERCEL ? '' : 'local-demo-secret-change-before-deploy');
  if (secret && !cachedKey) cachedKey = crypto.scryptSync(secret, 'escala-dados-pessoais-v1', 32);
  return cachedKey;
}
function isSealed(value) { return typeof value === 'string' && value.startsWith(PREFIX); }
function seal(text, owner) {
  if (!text) return text;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(owner));
  const content = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), content]).toString('base64');
}
function open(value, owner) {
  if (!isSealed(value)) return value;
  const data = Buffer.from(value.slice(PREFIX.length), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(owner));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}
function opens(value, owner) { try { open(value, owner); return true; } catch { return false; } }

module.exports = { enabled: () => Boolean(key()), isSealed, seal, open, opens };
