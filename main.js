'use strict';

const { app, BrowserWindow, ipcMain, shell, session, dialog } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { execFile, spawn } = require('child_process');

const { computeHardwareHash, getHardwareProfile, regenerateNlId, setNlId } = require('./hardware-id.js');
const { saveToken, loadToken, clearToken } = require('./auth-token.js');

const APP_URL = 'https://nl.onajlikezz.xyz/app/v532/index.php';
const APP_ORIGIN = getAppOrigin(APP_URL);
const OFFLINE_FILE = path.join(__dirname, 'offline.html');
let mainWindow = null;
let keyWindow = null;
let steamPathPromise = null;
let loadingOfflinePage = false;

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';

function getAppOrigin(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('NIGHTLIGHT_APP_URL must be a valid URL.');
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw new Error('NIGHTLIGHT_APP_URL must use HTTPS.');
  }
  if (parsed.protocol !== 'https:' && !isLocalOrigin(parsed.origin)) {
    throw new Error('HTTP is allowed only for localhost development.');
  }
  return parsed.origin;
}

function isLocalOrigin(origin) {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

// ---------- Paths ----------
const LOCATIONS_FILE  = () => path.join(app.getPath('userData'), 'game_locations.json');
const STEAM_PATH_FILE = () => path.join(app.getPath('userData'), 'steam_path.txt');
const SETTINGS_FILE   = () => path.join(app.getPath('userData'), 'settings.json');
const LUA_MARKERS_DIR = path.join(app.getPath('userData'), 'lua_markers');
function getLuaMarkerPath(appId) {
  return path.join(LUA_MARKERS_DIR, `${appId}.json`);
}

function loadSettings() {
  try {
    const file = SETTINGS_FILE();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveSettings(data) {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

// ---------- Windows exclusion marker ----------
const EXCLUSION_MARKER = 'nl.winexc';

function hasExclusionMarker(folderPath) {
  try {
    if (!folderPath) return false;
    return fs.existsSync(path.join(folderPath, EXCLUSION_MARKER));
  } catch {
    return false;
  }
}

function writeExclusionMarker(folderPath) {
  try {
    fs.writeFileSync(
      path.join(folderPath, EXCLUSION_MARKER),
      'Nightlight Defender exclusion marker\n' + new Date().toISOString() + '\n',
      'utf8'
    );
    return true;
  } catch {
    return false;
  }
}

function removeExclusionMarker(folderPath) {
  try {
    const markerPath = path.join(folderPath, EXCLUSION_MARKER);
    if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath);
    return true;
  } catch {
    return false;
  }
}

// ---------- Elevated PowerShell (UAC prompt) ----------
function runElevatedPowerShell(innerScript, timeoutMs = 120000) {
  return new Promise((resolve) => {
    if (!IS_WIN) return resolve({ ok: false, error: 'unsupported' });

    const tmpFile = path.join(
      app.getPath('temp'),
      `nl-elev-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`
    );

    const wrapped = `\n$ErrorActionPreference = 'Stop'\ntry {\n  ${innerScript}\n  exit 0\n} catch {\n  [Console]::Error.WriteLine($_.Exception.Message)\n  exit 1\n}\n`;

    try {
      fs.writeFileSync(tmpFile, wrapped, 'utf8');
    } catch (e) {
      return resolve({ ok: false, error: 'temp_write_failed', message: e.message });
    }

    const outerScript = `
try {
  $proc = Start-Process -FilePath 'powershell.exe' ` +
      `-ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${tmpFile.replace(/'/g, "''")}') ` +
      `-Verb RunAs -WindowStyle Hidden -PassThru -Wait -ErrorAction Stop
  exit $proc.ExitCode
} catch {
  if ($_.Exception.HResult -eq -2147023673) { exit 1223 }
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', outerScript],
      { windowsHide: true, timeout: timeoutMs },
      (error, stdout, stderr) => {
        try { fs.unlinkSync(tmpFile); } catch {}

        if (error) {
          const code = typeof error.code === 'number' ? error.code : 0;
          const combined = (String(stderr || '') + ' ' + String(error.message || '')).trim();
          if (
            code === 1223 ||
            /\b1223\b/.test(combined) ||
            /canceled by the user/i.test(combined) ||
            /operation was canceled/i.test(combined)
          ) return resolve({ ok: false, error: 'uac_denied' });
          return resolve({ ok: false, error: 'failed', message: combined.slice(0, 500) || 'Unknown PowerShell error' });
        }
        resolve({ ok: true });
      }
    );
  });
}

// ---------- Steam helpers ----------
function steamBinaryName() {
  if (IS_WIN) return 'steam.exe';
  if (IS_MAC) return 'steam_osx';
  return 'steam';
}

function steamPathCandidates() {
  const home = os.homedir();
  if (IS_WIN) return ['C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'];
  if (IS_MAC) return [
    path.join(home, 'Library', 'Application Support', 'Steam'),
    '/Applications/Steam.app/Contents/MacOS',
  ];
  return [
    path.join(home, '.steam', 'steam'),
    path.join(home, '.steam', 'root'),
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
    path.join(home, '.flatpak', 'com.valvesoftware.Steam', '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
    '/usr/share/steam',
    '/usr/local/share/steam',
    '/snap/steam/common/.local/share/Steam',
  ];
}

async function findSteamPath() {
  try {
    if (fs.existsSync(STEAM_PATH_FILE())) {
      const saved = fs.readFileSync(STEAM_PATH_FILE(), 'utf8').trim();
      if (saved && fs.existsSync(saved)) return saved;
    }
  } catch {}

  if (steamPathPromise) return steamPathPromise;
  steamPathPromise = (async () => {
    const candidates = [...steamPathCandidates()];
    if (IS_WIN) {
      const registryPaths = await Promise.all([
        queryRegistry('HKCU\\Software\\Valve\\Steam', 'SteamPath'),
        queryRegistry('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'),
        queryRegistry('HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath'),
      ]);
      candidates.unshift(...registryPaths.filter(Boolean));
    }
    const binary = steamBinaryName();
    for (const candidate of [...new Set(candidates)]) {
      try {
        if (fs.existsSync(path.join(candidate, binary))) return candidate;
        if (fs.existsSync(path.join(candidate, 'steamapps'))) return candidate;
      } catch {}
    }
    return null;
  })();
  return steamPathPromise;
}

function isAllowedAppUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.origin === APP_ORIGIN && ['https:', 'http:'].includes(parsed.protocol);
  } catch { return false; }
}

function isAllowedExternalUrl(value) {
  try { return ['https:', 'http:'].includes(new URL(value).protocol); }
  catch { return false; }
}

function isAllowedDiscordOauthUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname === 'discord.com';
  } catch { return false; }
}

function isOfflineFileUrl(value) {
  try {
    const parsed = new URL(value);
    const normalized = path.resolve(decodeURIComponent(parsed.pathname.replace(/^\/(?:([a-zA-Z]:))/i, '$1')));
    return parsed.protocol === 'file:' && normalized === path.resolve(OFFLINE_FILE);
  } catch { return false; }
}

function senderIsMain(event) {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  return Boolean(senderWindow && senderWindow === mainWindow);
}

function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show();
}

function loadOfflinePage(errorCode, description) {
  if (!mainWindow || mainWindow.isDestroyed() || loadingOfflinePage) return;
  console.error(`Nightlight is loading offline.html: ${description || 'connection failed'} (${Number(errorCode) || 0})`);
  loadingOfflinePage = true;
  const loadPromise = fs.existsSync(OFFLINE_FILE)
    ? mainWindow.loadFile(OFFLINE_FILE)
    : Promise.reject(new Error(`Missing offline page: ${OFFLINE_FILE}`));
  loadPromise
    .catch((error) => console.error('Nightlight offline page failed to load:', error.message))
    .finally(() => { loadingOfflinePage = false; showMainWindow(); });
}

function retryConnection() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  loadingOfflinePage = false;
  mainWindow.loadURL(APP_URL).catch((error) => loadOfflinePage(0, error.message));
  return true;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280, height: 820, minWidth: 980, minHeight: 640,
    frame: false, show: false, backgroundColor: '#08060b',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      devTools: !app.isPackaged, spellcheck: false, webSecurity: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.once('ready-to-show', showMainWindow);
  mainWindow.webContents.once('did-finish-load', showMainWindow);
  const showFallback = setTimeout(showMainWindow, 5000);
  mainWindow.once('closed', () => {
    clearTimeout(showFallback);
    if (keyWindow && !keyWindow.isDestroyed()) {
      try { keyWindow.close(); } catch {}
      keyWindow = null;
    }
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedDiscordOauthUrl(url)) return { action: 'allow' };
    if (isAllowedExternalUrl(url) && !isAllowedAppUrl(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedAppUrl(url) && !isAllowedDiscordOauthUrl(url) && !isOfflineFileUrl(url)) event.preventDefault();
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, description, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || !validatedURL || isOfflineFileUrl(validatedURL)) return;
    console.error(`Nightlight failed to load ${validatedURL}: ${description} (${errorCode})`);
    if (isAllowedAppUrl(validatedURL)) loadOfflinePage(errorCode, description);
  });

  async function loadAppWithAuth() {
    const token = loadToken();
    const url = new URL(APP_URL);
    if (token) url.searchParams.set('auth_token', token);
    mainWindow.loadURL(url.toString()).catch((error) => {
      console.error('Nightlight initial load failed:', error);
      loadOfflinePage(0, error.message);
    });
  }
  loadAppWithAuth();

  return mainWindow;
}

function sendWindowState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('nightlight:window-state', { maximized: mainWindow.isMaximized() });
  }
}

function validText(value, max = 300) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes(String.fromCharCode(0));
}

function queryRegistry(key, value) {
  return new Promise((resolve) => {
    if (!IS_WIN) return resolve(null);
    execFile('reg', ['query', key, '/v', value], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      if (error) return resolve(null);
      const match = String(stdout).match(new RegExp(`${value}\\s+REG_SZ\\s+(.+)`, 'i'));
      return resolve(match ? match[1].trim().replace(/\//g, '\\') : null);
    });
  });
}

function listDrives() {
  if (!IS_WIN) return [];
  const drives = [];
  for (let code = 67; code <= 90; code += 1) {
    const drive = `${String.fromCharCode(code)}:\\`;
    try { if (fs.existsSync(drive)) drives.push(drive); } catch {}
  }
  return drives;
}

async function steamLibraries() {
  const steamPath = await findSteamPath();
  const libraries = new Set();
  if (steamPath) {
    libraries.add(steamPath);
    const vdf = path.join(steamPath, 'steamapps', 'libraryfolders.vdf');
    try {
      if (fs.existsSync(vdf)) {
        const content = fs.readFileSync(vdf, 'utf8');
        const regex = /"path"\s+"([^"]+)"/g;
        let match;
        while ((match = regex.exec(content)) !== null) libraries.add(match[1].replace(/\\\\/g, '\\'));
      }
    } catch {}
  }
  for (const drive of listDrives()) {
    for (const root of ['SteamLibrary', 'Steam', 'Games\\SteamLibrary', 'Program Files (x86)\\Steam']) {
      const candidate = path.join(drive, root);
      try { if (fs.existsSync(path.join(candidate, 'steamapps'))) libraries.add(candidate); } catch {}
    }
  }
  return [...libraries];
}

async function detectGameInstall(appId, executable) {
  const id = String(appId || '').replace(/[^\d]/g, '').slice(0, 20);
  const raw = typeof executable === 'string' ? executable.trim().replace(/[\\/]+/g, path.sep) : '';
  const exe = raw ? path.basename(raw).slice(0, 120) : '';
  const relExe = raw.slice(0, 260);
  const libraries = await steamLibraries();

  for (const library of libraries) {
    try {
      const manifest = path.join(library, 'steamapps', `appmanifest_${id}.acf`);
      if (!id || !fs.existsSync(manifest)) continue;
      const content = fs.readFileSync(manifest, 'utf8');
      const match = content.match(/"installdir"\s+"([^"]+)"/i);
      if (!match) continue;
      const folder = path.join(library, 'steamapps', 'common', match[1].replace(/\\\\/g, '\\'));
      if (!fs.existsSync(folder)) continue;
      if (relExe && fs.existsSync(path.join(folder, relExe))) return { path: folder, method: 'manifest' };
      if (exe && fs.existsSync(path.join(folder, exe))) return { path: folder, method: 'manifest' };
      return { path: folder, method: 'manifest' };
    } catch {}
  }

  if (!exe) return null;

  for (const library of libraries) {
    const common = path.join(library, 'steamapps', 'common');
    try {
      if (!fs.existsSync(common)) continue;
      for (const entry of fs.readdirSync(common, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const folder = path.join(common, entry.name);
        if (relExe && fs.existsSync(path.join(folder, relExe))) return { path: folder, method: 'scan' };
        if (fs.existsSync(path.join(folder, exe))) return { path: folder, method: 'scan' };
      }
    } catch {}
  }
  return null;
}

function loadLocations() {
  try {
    const file = LOCATIONS_FILE();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function saveLocation(appId, folder) {
  try {
    const data = loadLocations();
    data[String(appId)] = String(folder);
    fs.mkdirSync(path.dirname(LOCATIONS_FILE()), { recursive: true });
    fs.writeFileSync(LOCATIONS_FILE(), JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch { return false; }
}

function parseArguments(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  if (value.length > 500 || value.includes(String.fromCharCode(0))) throw new Error('Launch arguments are invalid.');
  const args = [];
  let current = '';
  let quoted = false;
  let backslashes = 0;
  for (const character of value.trim()) {
    if (character === '\\') { backslashes += 1; continue; }
    if (character === '"') {
      current += '\\'.repeat(Math.floor(backslashes / 2));
      if (backslashes % 2 === 1) current += '"';
      else quoted = !quoted;
      backslashes = 0;
      continue;
    }
    current += '\\'.repeat(backslashes);
    backslashes = 0;
    if (/\s/.test(character) && !quoted) {
      if (current) { args.push(current); current = ''; }
    } else {
      current += character;
    }
  }
  current += '\\'.repeat(backslashes);
  if (quoted) throw new Error('Launch arguments contain an unmatched quote.');
  if (current) args.push(current);
  if (args.length > 32 || args.some((argument) => argument.length > 260)) throw new Error('Too many or overly long launch arguments.');
  return args;
}

function resolveLaunchTarget(folder, executable, location) {
  if (!validText(folder, 500)) return { error: 'A valid game folder is required.' };
  const root = path.resolve(folder);
  const configured = typeof location === 'string' && location.trim()
    ? location.trim().replace(/^[\\/]+/, '')
    : (typeof executable === 'string' ? executable.trim() : '');
  if (!validText(configured, 260)) return { error: 'No launch file is configured.' };
  if (path.isAbsolute(configured) || /^[a-zA-Z]:/.test(configured) || configured.startsWith('\\\\')) return { error: 'The launch file must be relative to the game folder.' };
  const normalized = path.normalize(configured.replace(/[\\/]+/g, path.sep));
  if (normalized === '..' || normalized.startsWith(`..${path.sep}`)) return { error: 'The launch file cannot leave the game folder.' };
  const target = path.resolve(root, normalized);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return { error: 'The launch file is outside the selected game folder.' };
  const extension = path.extname(target).toLowerCase();
  const allowedExtensions = IS_WIN ? ['.exe', '.bat', '.cmd'] : ['.exe', '.sh'];
  if (!allowedExtensions.includes(extension)) return { error: `Only ${allowedExtensions.join(', ')} launch files are supported on this platform.` };
  return { root, target, extension };
}

function startDetached(command, args, cwd) {
  const child = spawn(command, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false, shell: false });
  child.on('error', (err) => console.error('spawn error:', err));
  child.unref();
}

async function launchGame(options) {
  const input = options && typeof options === 'object' ? options : {};
  const appId = String(input.appId || '').replace(/[^\d]/g, '').slice(0, 20);
  const resolved = resolveLaunchTarget(input.folder, input.executable, input.location);
  const exeNeedsSteam = !IS_WIN && !resolved.error && resolved.extension === '.exe';

  if (!resolved.error && !exeNeedsSteam) {
    if (!fs.existsSync(resolved.target)) return { ok: false, code: 'TARGET_NOT_FOUND', error: 'The configured launch file was not found.' };
    try {
      const args = parseArguments(input.arguments);
      if (resolved.extension === '.sh' && !IS_WIN) {
        try { fs.chmodSync(resolved.target, 0o755); } catch {}
        startDetached(resolved.target, args, path.dirname(resolved.target));
      } else if (resolved.extension === '.exe') {
        startDetached(resolved.target, args, path.dirname(resolved.target));
      } else {
        const commandProcessor = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
        startDetached(commandProcessor, ['/d', '/s', '/c', resolved.target, ...args], path.dirname(resolved.target));
      }
      return { ok: true, method: 'direct', target: path.basename(resolved.target) };
    } catch (error) {
      return { ok: false, code: 'LAUNCH_FAILED', error: error.message };
    }
  }

  const noTargetConfigured = !validText(input.folder, 500) || (!input.location && !input.executable);
  if (appId && (noTargetConfigured || exeNeedsSteam)) {
    try {
      await shell.openExternal(`steam://rungameid/${appId}`);
      return { ok: true, method: 'steam' };
    } catch (error) {
      return { ok: false, code: 'STEAM_FAILED', error: error.message };
    }
  }
  return { ok: false, code: 'INVALID_TARGET', error: resolved.error || 'No launch file configured.' };
}

// ---------- Protocol & Single Instance ----------
let pendingProtocolUrl = null;

function dispatchProtocolUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !/^nightlight:\/\//i.test(rawUrl)) return;

  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading()) {
    pendingProtocolUrl = rawUrl;
    return;
  }

  pendingProtocolUrl = null;

  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();

  let hash = '';
  let token = '';
  let expiresAt = 0;

  try {
    const normalized = rawUrl.replace(/^nightlight:\/\/\?/i, 'nightlight://activate?');
    const parsed = new URL(normalized);
    hash = (parsed.searchParams.get('hash') || '').trim();
    token = (parsed.searchParams.get('token') || '').trim();
    expiresAt = Number(parsed.searchParams.get('expires_at') || 0);
  } catch {
    const m = rawUrl.match(/[?&]hash=([^&#]+)/i);
    if (m) hash = decodeURIComponent(m[1]).trim();
  }

  if (hash) {
    if (keyWindow && !keyWindow.isDestroyed()) {
      try { keyWindow.close(); } catch {}
    }
    mainWindow.webContents.send('nightlight:lv-hash', hash);
    return;
  }

  if (token) {
    saveToken(token);
    if (keyWindow && !keyWindow.isDestroyed()) {
      try { keyWindow.close(); } catch {}
    }
    mainWindow.webContents.send('nightlight:activation-received', { token, expiresAt });
  }
}

// macOS: register open-url before ready so cold-start deep links are not missed
app.on('open-url', (event, url) => {
  event.preventDefault();
  dispatchProtocolUrl(url);
});

// Capture cold-start protocol URL on Windows/Linux
const startupProtoUrl = process.argv.find((arg) => typeof arg === 'string' && /^nightlight:\/\//i.test(arg));
if (startupProtoUrl) pendingProtocolUrl = startupProtoUrl;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Register nightlight:// protocol (passes project directory when running via `npm start`)
  const registered = process.defaultApp
    ? app.setAsDefaultProtocolClient('nightlight', process.execPath, [path.resolve(__dirname)])
    : app.setAsDefaultProtocolClient('nightlight');
  console.log('[Nightlight] Protocol nightlight:// registered:', registered, 'appDir:', path.resolve(__dirname));

  app.on('second-instance', (_event, commandLine) => {
    const protoUrl = commandLine.find((arg) => typeof arg === 'string' && /^nightlight:\/\//i.test(arg));
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    if (protoUrl) dispatchProtocolUrl(protoUrl);
  });

  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    const window = createWindow();
    window.on('maximize', sendWindowState);
    window.on('unmaximize', sendWindowState);
    window.webContents.on('did-finish-load', () => {
      if (pendingProtocolUrl) {
        const queued = pendingProtocolUrl;
        pendingProtocolUrl = null;
        setTimeout(() => dispatchProtocolUrl(queued), 300);
      }
    });
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }).catch((error) => {
    console.error('Nightlight startup failed:', error);
    dialog.showErrorBox('Nightlight startup failed', error.message);
    app.quit();
  });
}

// ---------- IPC: Steam / window / app ----------
ipcMain.handle('nightlight:steam-path-get', async (event) => {
  if (!senderIsMain(event)) return '';
  return (await findSteamPath()) || '';
});

ipcMain.handle('nightlight:steam-path-set', async (event, newPath) => {
  if (!senderIsMain(event)) return false;
  try {
    fs.mkdirSync(path.dirname(STEAM_PATH_FILE()), { recursive: true });
    fs.writeFileSync(STEAM_PATH_FILE(), String(newPath).trim(), 'utf8');
    steamPathPromise = null;
    return true;
  } catch { return false; }
});

ipcMain.handle('nightlight:window', (event, action) => {
  if (!senderIsMain(event)) return false;
  if (action === 'minimize') mainWindow.minimize();
  else if (action === 'toggleMaximize') mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
  else if (action === 'close') mainWindow.close();
  else return false;
  return true;
});

ipcMain.handle('nightlight:app-info', (event) => senderIsMain(event) ? ({
  version: app.getVersion(),
  platform: process.platform,
  isDev: !app.isPackaged,
  endpoint: APP_URL,
}) : null);

ipcMain.handle('nightlight:open-external', async (event, value) => {
  if (!senderIsMain(event) || !isAllowedExternalUrl(value)) return false;
  await shell.openExternal(value);
  return true;
});

ipcMain.handle('nightlight:retry-connection', (event) => senderIsMain(event) && retryConnection());

ipcMain.handle('nightlight:steam-open', async (event) => {
  if (!senderIsMain(event)) return false;
  try {
    if (IS_WIN) {
      const steamPath = await findSteamPath();
      const steamExe = steamPath && path.join(steamPath, 'steam.exe');
      if (steamExe && fs.existsSync(steamExe)) {
        startDetached(steamExe, [], steamPath);
        return true;
      }
    }
    await shell.openExternal('steam://open/main');
    return true;
  } catch { return false; }
});

ipcMain.handle('nightlight:windows-security-exclusions', async (event) => {
  if (!senderIsMain(event) || !IS_WIN) return false;
  try {
    await shell.openExternal('windowsdefender://threatsettings');
    return true;
  } catch {
    try {
      startDetached('explorer.exe', ['windowsdefender://threatsettings'], process.env.SystemRoot || 'C:\\Windows');
      return true;
    } catch { return false; }
  }
});

ipcMain.handle('nightlight:machine-guid', async (event) => {
  if (!senderIsMain(event)) return '';
  const profile = await getHardwareProfile(app, false);
  return profile.nl_id;
});

ipcMain.handle('nightlight:hardware-hash', async (event, forceRefresh) => {
  if (!senderIsMain(event)) return '';
  return computeHardwareHash(app, Boolean(forceRefresh));
});

ipcMain.handle('nightlight:hardware-info', async (event, forceRefresh) => {
  if (!senderIsMain(event)) return null;
  return getHardwareProfile(app, Boolean(forceRefresh));
});

ipcMain.handle('nightlight:regenerate-nl-id', async (event) => {
  if (!senderIsMain(event)) return null;
  clearToken();
  return regenerateNlId(app);
});

ipcMain.handle('nightlight:set-nl-id', async (event, newNlId) => {
  if (!senderIsMain(event)) return null;
  return setNlId(app, newNlId);
});

ipcMain.handle('nightlight:set-auth-token', (event, token) => {
  if (!senderIsMain(event)) return false;
  return saveToken(token);
});

ipcMain.handle('nightlight:get-auth-token', (event) => {
  if (!senderIsMain(event)) return '';
  return loadToken();
});

ipcMain.handle('nightlight:clear-auth-token', (event) => {
  if (!senderIsMain(event)) return false;
  clearToken();
  return true;
});

ipcMain.handle('nightlight:detect-game', async (event, appId, executable) => {
  if (!senderIsMain(event)) return null;
  return detectGameInstall(appId, executable);
});

ipcMain.handle('nightlight:select-folder', async (event) => {
  if (!senderIsMain(event)) return '';
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select the game installation folder',
    properties: ['openDirectory'],
  });
  return result.canceled ? '' : (result.filePaths[0] || '');
});

ipcMain.handle('nightlight:validate-folder', (event, folder, executable) => {
  if (!senderIsMain(event) || !validText(folder, 500)) return { ok: false, exists: false, reason: 'invalid_input' };
  if (!fs.existsSync(folder)) return { ok: false, exists: false, reason: 'folder_missing' };

  const raw = typeof executable === 'string' ? executable.trim().replace(/[\\/]+/g, path.sep) : '';
  if (!raw) return { ok: true, exists: true, executable: '', reason: 'no_exe_configured' };

  const baseName = path.basename(raw);
  const fullPath = path.join(folder, raw);
  const basePath = path.join(folder, baseName);

  if (fs.existsSync(fullPath)) return { ok: true, exists: true, found: fullPath, reason: 'full_match' };
  if (baseName && fs.existsSync(basePath)) return { ok: true, exists: true, found: basePath, reason: 'basename_match' };

  const needle = baseName.toLowerCase();
  const searched = [];
  let found = null;
  const search = (dir, depth) => {
    if (found || depth > 4) return;
    searched.push(dir);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (found) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) search(full, depth + 1);
      else if (entry.name.toLowerCase() === needle) { found = full; return; }
    }
  };
  search(folder, 0);

  if (found) return { ok: true, exists: true, found, reason: 'recursive_match' };
  console.warn(`[validate-folder] "${needle}" not found under "${folder}". Searched:`, searched.slice(0, 20));
  return { ok: false, exists: true, reason: 'not_found', needle, searchedCount: searched.length };
});

ipcMain.handle('nightlight:locations-get', (event) => senderIsMain(event) ? loadLocations() : {});
ipcMain.handle('nightlight:location-set', (event, appId, folder) => {
  if (!senderIsMain(event) || !String(appId || '').slice(0, 20) || !validText(folder, 500)) return false;
  return saveLocation(String(appId).slice(0, 20), folder);
});
ipcMain.handle('nightlight:launch-game', (event, options) => {
  if (!senderIsMain(event)) return { ok: false, error: 'Unauthorized request.' };
  return launchGame(options);
});

// ---------- Windows Defender exclusions ----------
ipcMain.handle('open-folder', async (event, folderPath) => {
  if (!senderIsMain(event)) return false;
  if (typeof folderPath !== 'string' || !folderPath) return false;
  try { return !(await shell.openPath(folderPath)); } catch { return false; }
});

ipcMain.handle('nightlight:get-windows-exclusion-status', (event, folderPath) => {
  if (!senderIsMain(event)) return { exists: false, isAdmin: false };
  if (!IS_WIN) return { exists: false, isAdmin: false };
  if (!validText(folderPath, 500)) return { exists: false, isAdmin: false };
  return { exists: hasExclusionMarker(folderPath), isAdmin: true };
});

ipcMain.handle('nightlight:add-windows-exclusion', async (event, folderPath) => {
  if (!senderIsMain(event)) return { ok: false, error: 'unauthorized' };
  if (!IS_WIN) return { ok: false, error: 'unsupported' };
  if (!validText(folderPath, 500)) return { ok: false, error: 'invalid_folder' };
  if (!fs.existsSync(folderPath)) return { ok: false, error: 'folder_not_found' };

  const escaped = folderPath.replace(/'/g, "''");
  const result = await runElevatedPowerShell(`Add-MpPreference -ExclusionPath '${escaped}'`);
  if (!result.ok) return result;
  return { ok: true, marker: writeExclusionMarker(folderPath) };
});

ipcMain.handle('nightlight:remove-windows-exclusion', async (event, folderPath) => {
  if (!senderIsMain(event)) return { ok: false, error: 'unauthorized' };
  if (!IS_WIN) return { ok: false, error: 'unsupported' };
  if (!validText(folderPath, 500)) return { ok: false, error: 'invalid_folder' };
  const escaped = folderPath.replace(/'/g, "''");
  const result = await runElevatedPowerShell(`Remove-MpPreference -ExclusionPath '${escaped}' -ErrorAction SilentlyContinue`);
  if (!result.ok) return result;
  removeExclusionMarker(folderPath);
  return { ok: true };
});

ipcMain.handle('nightlight:settings-get', (event) => senderIsMain(event) ? loadSettings() : {});
ipcMain.handle('nightlight:settings-set', (event, settings) => {
  if (!senderIsMain(event)) return false;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  return saveSettings(settings);
});

// ---------- Steam login / zip ----------
const { checkAccount } = require('./steamChecker.js');

ipcMain.handle('nightlight:try-steam-login', async (event, username, password) => {
  if (!senderIsMain(event)) return { status: 'error', message: 'Unauthorized' };
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) return { status: 'error', message: 'Invalid credentials' };
  try {
    const result = await checkAccount(username, password);
    return { status: result.status, message: result.message || '' };
  } catch (err) {
    return { status: 'error', message: err.message };
  }
});

async function killSteam() {
  await new Promise((resolve) => {
    if (IS_WIN) execFile('taskkill', ['/F', '/IM', 'steam.exe'], { windowsHide: true, timeout: 10000 }, () => resolve());
    else execFile('pkill', ['-f', 'steam'], { timeout: 10000 }, () => resolve());
  });
  await new Promise((r) => setTimeout(r, 2000));
}

ipcMain.handle('nightlight:steam-login-account', async (event, username, password) => {
  if (!senderIsMain(event)) return { ok: false, error: 'Unauthorized' };
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) return { ok: false, error: 'Invalid credentials' };

  await killSteam();

  if (IS_WIN) {
    const steamPath = await findSteamPath();
    if (!steamPath) return { ok: false, error: 'Could not locate Steam installation.' };
    try { startDetached(path.join(steamPath, 'steam.exe'), ['-login', username, password], steamPath); return { ok: true }; }
    catch (err) { return { ok: false, error: err.message }; }
  }

  if (IS_MAC) {
    try {
      await new Promise((resolve, reject) => {
        execFile('open', ['-a', 'Steam', '--args', '-login', username, password], { timeout: 30000 }, (err) => err ? reject(err) : resolve());
      });
      return { ok: true };
    } catch (err) { return { ok: false, error: err.message }; }
  }

  try {
    const steamPath = await findSteamPath();
    const localBinary = steamPath && path.join(steamPath, 'steam');
    if (localBinary && fs.existsSync(localBinary)) {
      startDetached(localBinary, ['-login', username, password], steamPath);
      return { ok: true };
    }
    startDetached('steam', ['-login', username, password], os.homedir());
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});

async function writeFileWithRetry(destPath, data, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (fs.existsSync(destPath)) {
        try { fs.chmodSync(destPath, 0o666); } catch {}
        try { fs.unlinkSync(destPath); } catch {}
      }
      fs.writeFileSync(destPath, data, { flag: 'w' });
      return;
    } catch (error) {
      if (attempt === retries) throw error;
      await new Promise(resolve => setTimeout(resolve, 200 * attempt));
    }
  }
}

ipcMain.handle('nightlight:file-exists', (event, filePath) => {
  if (!senderIsMain(event)) return false;
  try { return fs.existsSync(filePath); } catch { return false; }
});

ipcMain.handle('nightlight:delete-file', (event, filePath) => {
  if (!senderIsMain(event) || typeof filePath !== 'string' || !filePath || filePath.length > 500) return false;
  try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); return true; } catch { return false; }
});

ipcMain.handle('nightlight:uninstall-mod', (event, gamePath, modId) => {
  if (!senderIsMain(event)) return { ok: false, error: 'Unauthorized' };
  if (!validText(gamePath, 500) || !/^\d+$/.test(String(modId || ''))) return { ok: false, error: 'Invalid input' };

  const markerPath = path.join(gamePath, `.nl_mod_${modId}.json`);
  if (!fs.existsSync(markerPath)) return { ok: true, deleted: 0, restored: 0, remaining: 0 };

  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(markerPath, 'utf8')); }
  catch { return { ok: false, error: 'Manifest is corrupted' }; }

  const installPathResolved = manifest.installPath ? path.resolve(manifest.installPath) : null;

  let deleted = 0, restored = 0;
  for (const f of manifest.files || []) {
    try {
      const backup = f + '.backup';
      if (fs.existsSync(backup)) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
        fs.renameSync(backup, f);
        restored++;
      } else if (fs.existsSync(f)) {
        fs.unlinkSync(f);
        deleted++;
      }
    } catch {}
  }

  const isStrictlyBelowInstallPath = (dir) => {
    if (!installPathResolved) return false;
    const resolved = path.resolve(dir);
    if (resolved === installPathResolved) return false;
    const rel = path.relative(installPathResolved, resolved);
    return !(rel === '' || rel.startsWith('..') || path.isAbsolute(rel));
  };

  const dirs = [...(manifest.dirs || [])].filter(isStrictlyBelowInstallPath).sort((a, b) => b.length - a.length);
  for (const d of dirs) {
    try { if (fs.existsSync(d) && fs.statSync(d).isDirectory() && fs.readdirSync(d).length === 0) fs.rmdirSync(d); } catch {}
  }

  if (installPathResolved && fs.existsSync(installPathResolved)) {
    try {
      const legacyBypass = path.join(installPathResolved, 'nl.bypass');
      if (fs.existsSync(legacyBypass)) fs.unlinkSync(legacyBypass);
    } catch {}
  }

  try { fs.unlinkSync(markerPath); } catch {}

  let remaining = 0;
  if (installPathResolved && fs.existsSync(installPathResolved)) {
    try { remaining = fs.readdirSync(installPathResolved).length; } catch {}
  }

  return {
    ok: true, deleted, restored, remaining,
    name: manifest.name || '',
    installPath: manifest.installPath || '',
    installPathPreserved: !!installPathResolved && fs.existsSync(installPathResolved),
  };
});

ipcMain.handle('nightlight:read-file', (event, filePath) => {
  if (!senderIsMain(event) || typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 500) return '';
  try { return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : ''; } catch { return ''; }
});

const REQUEST_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache',
};

function detectArchiveKind(buf) {
  if (!buf || buf.length < 8) return 'unknown';
  const hex = buf.slice(0, 8).toString('hex').toUpperCase();
  if (hex.startsWith('504B0304') || hex.startsWith('504B0506') || hex.startsWith('504B0708')) return 'zip';
  if (hex.startsWith('526172211A0700') || hex.startsWith('526172211A070100')) return 'rar';
  if (hex.startsWith('377ABCAF271C')) return '7z';
  if (hex.startsWith('4D5A')) return 'exe';
  if (hex.startsWith('3C21444F43') || hex.startsWith('3C68746D6C') || hex.startsWith('3C3F786D6C') || hex.startsWith('7B') || hex.startsWith('5B')) return 'text';
  return 'unknown';
}

async function handleZipDownloadAndExtract(event, url, folder, password, progressId) {
  if (!senderIsMain(event)) return { ok: false, error: 'Unauthorized' };
  if (!validText(folder, 500)) return { ok: false, error: 'Invalid folder' };

  if (!password) {
    try {
      const basename = path.basename(new URL(url).pathname);
      if (basename.toLowerCase().endsWith('.zip')) password = basename.slice(0, -4);
    } catch {}
  }

  const sendProgress = (percent, downloaded, total) => {
    if (progressId && event.sender && !event.sender.isDestroyed()) {
      event.sender.send(`nightlight:download-progress-${progressId}`, { percent, downloaded, total });
    }
  };

  const temp = require('temp').track();
  const tempFile = temp.path({ suffix: '.zip' });
  let unlinked = false;
  const cleanup = () => { if (!unlinked) { try { fs.unlinkSync(tempFile); } catch {} unlinked = true; } };

  try {
    const fsExtra = require('fs-extra');
    const StreamZip = require('node-stream-zip');
    const fileStream = fs.createWriteStream(tempFile);

    const response = await new Promise((resolve, reject) => {
      const proto = url.startsWith('https') ? require('https') : require('http');
      let redirectCount = 0;
      const handleResponse = (resp) => {
        if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
          if (redirectCount >= 6) return reject(new Error('Too many redirects'));
          redirectCount++;
          const redirectUrl = new URL(resp.headers.location, url).toString();
          proto.get(redirectUrl, { headers: { ...REQUEST_HEADERS, 'Referer': new URL(url).origin + '/' } }, handleResponse).on('error', reject);
          return;
        }
        if (resp.statusCode === 403) return reject(new Error('Server returned 403 (blocked). This site may block automated downloads.'));
        if (resp.statusCode === 404) return reject(new Error('File not found (404). The download URL may be outdated.'));
        if (resp.statusCode !== 200) return reject(new Error(`Download failed with status ${resp.statusCode}`));
        resolve(resp);
      };
      proto.get(url, { headers: { ...REQUEST_HEADERS, 'Referer': new URL(url).origin + '/' } }, handleResponse).on('error', reject);
    });

    const totalSize = parseInt(response.headers['content-length'] || '0', 10);
    let downloadedSize = 0;

    response.on('data', (chunk) => {
      downloadedSize += chunk.length;
      fileStream.write(chunk);
      if (totalSize > 0) sendProgress(Math.min(100, Math.round((downloadedSize / totalSize) * 100)), downloadedSize, totalSize);
      else sendProgress(-1, downloadedSize, 0);
    });

    await new Promise((resolve, reject) => {
      response.on('end', resolve);
      response.on('error', reject);
      fileStream.on('finish', resolve);
      fileStream.on('error', reject);
    });

    fileStream.close();
    sendProgress(100, totalSize || downloadedSize, totalSize || downloadedSize);

    let head = Buffer.alloc(0);
    try {
      const fd = fs.openSync(tempFile, 'r');
      const buf = Buffer.alloc(16);
      fs.readSync(fd, buf, 0, 16, 0);
      fs.closeSync(fd);
      head = buf;
    } catch {}

    const kind = detectArchiveKind(head);
    if (kind === 'text') throw new Error('Server returned an HTML page instead of a file. The link may be blocked or expired.');
    if (kind === 'rar') throw new Error('This is a .rar archive — only .zip is supported right now. Ask the admin to re-host as .zip.');
    if (kind === '7z') throw new Error('This is a .7z archive — only .zip is supported right now.');
    if (kind === 'exe') throw new Error('This is a .exe installer — automated extraction is not supported.');
    if (kind !== 'zip') {
      const headerHex = head.slice(0, 8).toString('hex').toUpperCase();
      throw new Error(`Downloaded file is not a ZIP archive (detected: ${kind}, header: ${headerHex}). The link may be blocked, expired, or protected.`);
    }

    let zip, entries;
    try {
      zip = new StreamZip.async({ file: tempFile, password: password || undefined });
      entries = await zip.entries();
    } catch (err) {
      if (password) {
        try { await zip?.close(); } catch {}
        zip = new StreamZip.async({ file: tempFile });
        entries = await zip.entries();
      } else throw err;
    }

    const entryList = Object.values(entries).filter(e => !e.isDirectory);
    if (!entryList.length) { await zip.close(); throw new Error('Archive is empty.'); }

    await fsExtra.ensureDir(folder);

    const createdDirs = [];
    const ensureDirTracked = (dir) => {
      if (!dir) return;
      const resolved = path.resolve(dir);
      const root = path.resolve(folder);
      const rel = path.relative(root, resolved);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return;
      try {
        if (fs.existsSync(resolved)) return;
        const parent = path.dirname(resolved);
        if (parent && parent !== resolved && parent !== root) ensureDirTracked(parent);
        fs.mkdirSync(resolved);
        createdDirs.push(resolved);
      } catch {}
    };

    for (const entry of entryList) ensureDirTracked(path.dirname(path.join(folder, entry.name)));

    const extractedFiles = [];
    let errorCount = 0, lastError = null;

    for (const entry of entryList) {
      const destPath = path.join(folder, entry.name);
      try {
        const data = await zip.entryData(entry);
        if (fs.existsSync(destPath)) {
          const backupPath = destPath + '.backup';
          if (!fs.existsSync(backupPath)) {
            try { fs.renameSync(destPath, backupPath); }
            catch { try { fs.copyFileSync(destPath, backupPath); } catch {} }
          }
        }
        await writeFileWithRetry(destPath, data);
        extractedFiles.push(destPath);
      } catch (error) {
        errorCount++;
        lastError = error;
        console.error(`Failed to extract ${entry.name}: ${error.message}`);
      }
    }

    await zip.close();

    if (errorCount > 0 && extractedFiles.length === 0) throw new Error(`All files failed to extract. Last error: ${lastError?.message}`);
    cleanup();

    return {
      ok: true, files: extractedFiles, dirs: createdDirs, count: extractedFiles.length,
      warning: errorCount > 0 ? `${errorCount} file(s) could not be extracted (${lastError?.message})` : undefined,
    };
  } catch (e) {
    cleanup();
    return { ok: false, error: e.message };
  }
}

ipcMain.handle('nightlight:download-extract-zip', (event, url, folder, password) => handleZipDownloadAndExtract(event, url, folder, password, null));
ipcMain.handle('nightlight:download-extract-zip-progress', (event, url, folder, password, progressId) => handleZipDownloadAndExtract(event, url, folder, password, progressId));

const STEAM_TOOL_DLL_CANDIDATES = ['OpenSteamTool.dll', 'BetterSteamTool.dll', 'BetterSteamTools.dll'];
const STEAM_TOOL_VERSION_FILE = 'st_version.txt';

ipcMain.handle('nightlight:check-steam-tool', (event, steamPath) => {
  const supported = process.platform === 'win32';
  const fallback = { installed: false, version: 'Unknown', platform: process.platform, supported };
  if (!senderIsMain(event) || typeof steamPath !== 'string') return fallback;
  try {
    let installed = false;
    for (const dll of STEAM_TOOL_DLL_CANDIDATES) {
      if (fs.existsSync(path.join(steamPath, dll))) { installed = true; break; }
    }
    let version = 'Unknown';
    const verPath = path.join(steamPath, STEAM_TOOL_VERSION_FILE);
    if (fs.existsSync(verPath)) version = fs.readFileSync(verPath, 'utf8').trim();
    return { installed, version, platform: process.platform, supported };
  } catch { return fallback; }
});

ipcMain.handle('nightlight:delete-steam-tool', async (event, steamPath) => {
  if (!senderIsMain(event) || typeof steamPath !== 'string') return false;
  try {
    for (const dll of STEAM_TOOL_DLL_CANDIDATES) {
      const p = path.join(steamPath, dll);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    const verPath = path.join(steamPath, STEAM_TOOL_VERSION_FILE);
    if (fs.existsSync(verPath)) fs.unlinkSync(verPath);
    return true;
  } catch { return false; }
});

// ---------- Lua & manifest injection ----------
ipcMain.handle('nightlight:check-lua-status', async (event, appId, steamPath) => {
  if (!senderIsMain(event) || !steamPath) return { installed: false };
  const luaFile = path.join(steamPath, 'config', 'stplug-in', `${appId}.lua`);
  const markerPath = getLuaMarkerPath(appId);
  return { installed: fs.existsSync(luaFile) || fs.existsSync(markerPath) };
});

ipcMain.handle('nightlight:install-lua', async (event, appId, url, steamPath) => {
  if (!senderIsMain(event)) return { ok: false, error: 'Unauthorized' };
  if (!steamPath) return { ok: false, error: 'Steam path not found' };

  const luaDir = path.join(steamPath, 'config', 'stplug-in');
  const depotDir = path.join(steamPath, 'depotcache');
  try {
    fs.mkdirSync(luaDir, { recursive: true });
    fs.mkdirSync(depotDir, { recursive: true });
    fs.mkdirSync(LUA_MARKERS_DIR, { recursive: true });
  } catch { return { ok: false, error: 'Cannot create directories' }; }

  const temp = require('temp').track();
  const tempFile = temp.path({ suffix: '.tmp' });
  const tempDir = temp.mkdirSync('nl-lua-');
  let unlinked = false;
  const cleanup = () => {
    if (!unlinked) {
      try { fs.unlinkSync(tempFile); } catch {}
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      unlinked = true;
    }
  };

  try {
    const fileStream = fs.createWriteStream(tempFile);
    const response = await new Promise((resolve, reject) => {
      const proto = url.startsWith('https') ? require('https') : require('http');
      const req = proto.get(url, { headers: { 'User-Agent': 'Nightlight/1.0' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const redirectUrl = new URL(res.headers.location, url).toString();
          const rProto = redirectUrl.startsWith('https') ? require('https') : require('http');
          rProto.get(redirectUrl, (r) => { if (r.statusCode !== 200) reject(new Error('HTTP ' + r.statusCode)); else resolve(r); }).on('error', reject);
          return;
        }
        if (res.statusCode !== 200) reject(new Error('HTTP ' + res.statusCode));
        else resolve(res);
      });
      req.on('error', reject);
    });

    await new Promise((resolve, reject) => {
      response.pipe(fileStream);
      fileStream.on('finish', resolve);
      fileStream.on('error', reject);
    });

    let isZip = false;
    try {
      const fd = fs.openSync(tempFile, 'r');
      const buf = Buffer.alloc(4);
      fs.readSync(fd, buf, 0, 4, 0);
      fs.closeSync(fd);
      if (buf.toString('hex').toUpperCase() === '504B0304') isZip = true;
    } catch {}
    if (url.toLowerCase().endsWith('.zip')) isZip = true;

    const installedFiles = [];

    if (isZip) {
      const StreamZip = require('node-stream-zip');
      const zip = new StreamZip.async({ file: tempFile });
      await zip.extract(null, tempDir);
      await zip.close();

      const walk = (dir) => {
        for (const file of fs.readdirSync(dir)) {
          const fullPath = path.join(dir, file);
          if (fs.statSync(fullPath).isDirectory()) walk(fullPath);
          else if (file.endsWith('.lua')) {
            const dest = path.join(luaDir, file);
            fs.copyFileSync(fullPath, dest);
            installedFiles.push(dest);
          } else if (file.endsWith('.manifest')) {
            const dest = path.join(depotDir, file);
            fs.copyFileSync(fullPath, dest);
            installedFiles.push(dest);
          }
        }
      };
      walk(tempDir);
    } else {
      const dest = path.join(luaDir, `${appId}.lua`);
      fs.copyFileSync(tempFile, dest);
      installedFiles.push(dest);
    }

    if (installedFiles.length === 0) throw new Error('No valid .lua or .manifest files found in the download.');

    fs.writeFileSync(getLuaMarkerPath(appId), JSON.stringify({ files: installedFiles, installedAt: Date.now() }), 'utf8');
    cleanup();
    return { ok: true, files: installedFiles.length };
  } catch (e) {
    cleanup();
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('nightlight:remove-lua', async (event, appId, steamPath) => {
  if (!senderIsMain(event) || !steamPath) return { ok: false, error: 'Invalid request' };

  const luaDir = path.join(steamPath, 'config', 'stplug-in');
  const markerPath = getLuaMarkerPath(appId);
  const filesToDelete = new Set();
  filesToDelete.add(path.join(luaDir, `${appId}.lua`));

  if (fs.existsSync(markerPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      if (data.files && Array.isArray(data.files)) data.files.forEach(f => filesToDelete.add(f));
    } catch {}
  }

  let deletedCount = 0;
  for (const file of filesToDelete) {
    if (fs.existsSync(file)) {
      try { fs.unlinkSync(file); deletedCount++; } catch {}
    }
  }

  if (fs.existsSync(markerPath)) {
    try { fs.unlinkSync(markerPath); } catch {}
  }
  return { ok: true, deleted: deletedCount };
});

ipcMain.handle('nightlight:write-file', async (event, destPath, content) => {
  if (!senderIsMain(event) || typeof destPath !== 'string') return false;
  try { await writeFileWithRetry(destPath, content); return true; } catch { return false; }
});

ipcMain.handle('nightlight:write-lua', async (event, steamPath, appId, content) => {
  if (!senderIsMain(event) || typeof steamPath !== 'string') return false;
  try {
    await writeFileWithRetry(path.join(steamPath, 'config', 'lua', `${appId}.lua`), content);
    return true;
  } catch { return false; }
});

const LINKVERTISE_URL = 'https://link-target.net/501526/jRTpfox7LAt7';

ipcMain.handle('nightlight:open-key-window', async (event) => {
  if (!senderIsMain(event)) return false;
  try {
    if (keyWindow && !keyWindow.isDestroyed()) {
      if (keyWindow.isMinimized()) keyWindow.restore();
      keyWindow.focus();
      return true;
    }

    const keySession = session.fromPartition('persist:nightlight-key');

    keyWindow = new BrowserWindow({
      width: 960, height: 880, minWidth: 720, minHeight: 620,
      parent: mainWindow || undefined,
      backgroundColor: '#0b061a',
      autoHideMenuBar: true,
      title: 'Activate Access — Nightlight',
      icon: path.join(__dirname, 'assets', 'icon.png'),
      webPreferences: {
        preload: path.join(__dirname, 'preload-key.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: !app.isPackaged,
        spellcheck: false,
        session: keySession,
        partition: 'persist:nightlight-key',
        webSecurity: true,
      },
    });

    // Catch the final ?hash=... URL before the page renders, close keyWindow, and pass hash to mainWindow
    const appHost = new URL(APP_URL).hostname;

    let hashClaimed = false;
    const tryInterceptHash = (rawUrl) => {
      if (hashClaimed || !rawUrl) return false;
      try {
        const parsed = new URL(rawUrl);
        const hash = parsed.searchParams.get('hash');
        if (parsed.hostname === appHost && hash && hash.trim()) {
          hashClaimed = true;
          const cleanHash = hash.trim();
          try { keySession.webRequest.onBeforeRequest(null); } catch {}
          setImmediate(() => {
            if (keyWindow && !keyWindow.isDestroyed()) keyWindow.close();
            if (mainWindow && !mainWindow.isDestroyed()) {
              if (mainWindow.isMinimized()) mainWindow.restore();
              mainWindow.focus();
              mainWindow.webContents.send('nightlight:lv-hash', cleanHash);
            }
          });
          return true;
        }
      } catch {}
      return false;
    };

    keySession.webRequest.onBeforeRequest(
      { urls: [`https://${appHost}/*`, `http://${appHost}/*`] },
      (details, callback) => {
        if (tryInterceptHash(details.url)) {
          return callback({ cancel: true });
        }
        callback({});
      }
    );

    keyWindow.on('closed', () => {
      try { keySession.webRequest.onBeforeRequest(null); } catch {}
      keyWindow = null;
    });

    keyWindow.webContents.on('will-navigate', (e, url) => {
      if (tryInterceptHash(url)) e.preventDefault();
    });

    keyWindow.webContents.on('will-redirect', (e, url) => {
      if (tryInterceptHash(url)) e.preventDefault();
    });

    keyWindow.webContents.on('did-navigate', (_e, url) => {
      tryInterceptHash(url);
    });

    keyWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (tryInterceptHash(url)) return { action: 'deny' };
      try {
        const host = new URL(url).hostname;
        const isLv =
          host === 'linkvertise.com' ||
          host.endsWith('.linkvertise.com') ||
          /^link-(target|center|hub|to)\.net$/i.test(host) ||
          /^(direct|file)-link\.net$/i.test(host);

        if (isAllowedAppUrl(url) || isLv) {
          keyWindow.loadURL(url).catch(() => {});
          return { action: 'deny' };
        }
      } catch {}
      if (isAllowedExternalUrl(url)) shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    });

    keyWindow.loadURL(LINKVERTISE_URL).catch((err) => {
      console.error('Linkvertise window failed to load:', err);
    });

    return true;
  } catch (e) {
    console.error('open-key-window error:', e);
    return false;
  }
});

ipcMain.on('nightlight:key-window-return', (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && win === keyWindow && !win.isDestroyed()) win.close();

  const token = typeof payload === 'object' && payload ? String(payload.token || '') : '';
  if (token) saveToken(token);

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('nightlight:activation-received', {
      token,
      expiresAt: payload && payload.expires_at ? Number(payload.expires_at) : 0,
    });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

process.on('uncaughtException', (error) => console.error('Nightlight main process error:', error));
process.on('unhandledRejection', (error) => console.error('Nightlight main process rejection:', error));