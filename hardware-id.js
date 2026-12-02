'use strict';

const { execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';

const BAD_VALUES = /^(to be filled by o\.e\.m\.?|default string|system product name|system manufacturer|not specified|none|n\/a|0|unknown)$/i;

function cleanStr(val) {
  const s = String(val || '').replace(/\s+/g, ' ').trim();
  return s && !BAD_VALUES.test(s) ? s : '';
}

function generateRandomNlId() {
  // 12-digit random numeric NL ID (e.g. "482910483920")
  const num = crypto.randomInt(100000000000, 999999999999);
  return String(num);
}

function runPowerShell(script, timeout = 8000) {
  return new Promise((resolve) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { timeout, windowsHide: true, maxBuffer: 1024 * 64 },
        (err, stdout) => resolve(err ? '' : String(stdout || '').trim())
      );
    } catch {
      resolve('');
    }
  });
}

async function detectHardwareComponents() {
  const cpus = os.cpus() || [];
  let cpu = cleanStr(cpus[0] && cpus[0].model) || 'Generic CPU';
  let mb = '';
  let gpu = '';

  if (IS_WIN) {
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      '$bb = Get-CimInstance -ClassName Win32_BaseBoard | Select-Object -First 1',
      '$cs = Get-CimInstance -ClassName Win32_ComputerSystem | Select-Object -First 1',
      '$pr = Get-CimInstance -ClassName Win32_Processor | Select-Object -First 1',
      "$gpus = @(Get-CimInstance -ClassName Win32_VideoController | Where-Object { $_.Name -and $_.Name -notmatch 'Microsoft Basic Display|Remote Display|Virtual' } | Select-Object -ExpandProperty Name)",
      'if ($gpus.Count -eq 0) { $gpus = @(Get-CimInstance -ClassName Win32_VideoController | Select-Object -ExpandProperty Name) }',
      '$mbOut = if ($bb.Product) { "$($bb.Manufacturer) $($bb.Product)" } else { "$($cs.Manufacturer) $($cs.Model)" }',
      "Write-Output ($mbOut + '|' + $pr.Name + '|' + ($gpus -join ' + '))",
    ].join('\n');

    const out = await runPowerShell(script);
    const [mbRaw, cpuRaw, gpuRaw] = out.split('|');
    mb = cleanStr(mbRaw);
    if (cleanStr(cpuRaw)) cpu = cleanStr(cpuRaw);
    gpu = cleanStr(gpuRaw);
  } else if (IS_MAC) {
    try {
      mb = cleanStr(execFileSync('sysctl', ['-n', 'hw.model'], { timeout: 4000, encoding: 'utf8' }));
    } catch {}
    try {
      const disp = execFileSync('system_profiler', ['SPDisplaysDataType'], { timeout: 5000, encoding: 'utf8' });
      const match = disp.match(/Chipset Model:\s*(.+)/i);
      if (match) gpu = cleanStr(match[1]);
    } catch {}
  } else if (IS_LINUX) {
    const read = (f) => {
      try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; }
    };
    const vendor = cleanStr(read('/sys/class/dmi/id/board_vendor'));
    const board = cleanStr(read('/sys/class/dmi/id/board_name')) || cleanStr(read('/sys/class/dmi/id/product_name'));
    mb = cleanStr(`${vendor} ${board}`);
    try {
      const lspci = execFileSync('lspci', [], { timeout: 4000, encoding: 'utf8' });
      const line = lspci.split('\n').find((l) => /VGA compatible controller|3D controller/i.test(l));
      if (line) gpu = cleanStr(line.split(':').slice(2).join(':'));
    } catch {}
  }

  if (!mb) mb = `${process.platform}-${os.arch()}-board`;
  if (!gpu) gpu = 'Standard Graphics Adapter';

  return { mb, cpu, gpu };
}

function profileFile(app) {
  return path.join(app.getPath('userData'), 'nl_device_profile.json');
}

function readStoredNlId(app) {
  try {
    const file = profileFile(app);
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && typeof data.nl_id === 'string' && /^\d{10,20}$/.test(data.nl_id)) {
        return data.nl_id;
      }
    }
  } catch {}
  return '';
}

function saveProfile(app, profile) {
  try {
    fs.mkdirSync(path.dirname(profileFile(app)), { recursive: true });
    fs.writeFileSync(profileFile(app), JSON.stringify(profile, null, 2), { mode: 0o600 });
  } catch {}
}

async function getHardwareProfile(app, forceRefresh = false) {
  let nlId = readStoredNlId(app);
  if (!nlId) {
    nlId = generateRandomNlId();
  }

  if (!forceRefresh) {
    try {
      const file = profileFile(app);
      if (fs.existsSync(file)) {
        const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (
          cached &&
          cached.nl_id === nlId &&
          typeof cached.mb === 'string' && cached.mb &&
          typeof cached.cpu === 'string' && cached.cpu &&
          typeof cached.gpu === 'string' && cached.gpu
        ) {
          return cached;
        }
      }
    } catch {}
  }

  const hw = await detectHardwareComponents();
  const profile = {
    nl_id: nlId,
    mb: hw.mb,
    cpu: hw.cpu,
    gpu: hw.gpu,
    updated_at: Date.now(),
  };
  saveProfile(app, profile);
  return profile;
}

async function regenerateNlId(app) {
  const hw = await detectHardwareComponents();
  const profile = {
    nl_id: generateRandomNlId(),
    mb: hw.mb,
    cpu: hw.cpu,
    gpu: hw.gpu,
    updated_at: Date.now(),
  };
  saveProfile(app, profile);
  return profile;
}

async function setNlId(app, newNlId) {
  const clean = String(newNlId || '').replace(/[^0-9]/g, '');
  if (!/^\d{10,20}$/.test(clean)) return getHardwareProfile(app, false);
  const hw = await detectHardwareComponents();
  const profile = {
    nl_id: clean,
    mb: hw.mb,
    cpu: hw.cpu,
    gpu: hw.gpu,
    updated_at: Date.now(),
  };
  saveProfile(app, profile);
  return profile;
}

module.exports = { computeHardwareHash, getHardwareProfile, regenerateNlId, setNlId };

async function computeHardwareHash(app, forceRefresh = false) {
  const profile = await getHardwareProfile(app, forceRefresh);
  return profile.nl_id;
}

module.exports = { computeHardwareHash, getHardwareProfile, regenerateNlId, setNlId };