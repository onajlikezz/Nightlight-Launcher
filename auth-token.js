'use strict';

const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

function encFile()   { return path.join(app.getPath('userData'), 'auth.token.bin'); }
function plainFile() { return path.join(app.getPath('userData'), 'auth.token.txt'); }

function saveToken(token) {
  if (typeof token !== 'string' || token.length < 10 || token.length > 4096) return false;
  try {
    fs.mkdirSync(path.dirname(encFile()), { recursive: true });
    if (safeStorage.isEncryptionAvailable()) {
      fs.writeFileSync(encFile(), safeStorage.encryptString(token), { mode: 0o600 });
      try { fs.unlinkSync(plainFile()); } catch {}
      return true;
    }
    fs.writeFileSync(plainFile(), token, { mode: 0o600 });
    return true;
  } catch (e) {
    console.error('saveToken failed:', e.message);
    return false;
  }
}

function loadToken() {
  try {
    if (safeStorage.isEncryptionAvailable() && fs.existsSync(encFile())) {
      return safeStorage.decryptString(fs.readFileSync(encFile()));
    }
    if (fs.existsSync(plainFile())) return fs.readFileSync(plainFile(), 'utf8').trim();
  } catch (e) {
    console.error('loadToken failed:', e.message);
  }
  return '';
}

function clearToken() {
  try { fs.unlinkSync(encFile()); } catch {}
  try { fs.unlinkSync(plainFile()); } catch {}
}

module.exports = { saveToken, loadToken, clearToken };