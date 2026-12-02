// Multi-case Windows desktop app location & icon discovery for Setup GUI / CLI.
// Finds Codex, Claude, and Antigravity(Gemini) across:
//   1. Per-user & system install folders (%LOCALAPPDATA%\Programs, %ProgramFiles%, %ProgramFiles(x86)%, Scoop)
//   2. Squirrel versioned folders (%LOCALAPPDATA%\AnthropicClaude\app-*, etc.)
//   3. MSIX / WindowsApps packages (Get-AppxPackage + AppxManifest.xml / assets)
//   4. Windows Uninstall Registry (HKCU / HKLM / WOW6432Node InstallLocation & DisplayIcon)
//   5. Start Menu & Desktop .lnk shortcuts (TargetPath & IconLocation)
//   6. PATH shims / CLI wrappers (e.g. antigravity\bin\antigravity.cmd -> Antigravity.exe)
// Extracts crisp PNG/ICO data URLs directly from PE .exe resources (.rsrc RT_GROUP_ICON / RT_ICON),
// MSIX square logo PNGs, or .ico files without launching any app. When an app is not installed,
// path and icon are null.
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { AGENTS } from '../src/protocol.mjs';
import { powershell } from '../src/runtime.mjs';

const VERSION_RE = /^\d{1,6}(?:\.\d{1,9}){1,3}$/;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_ICON_BYTES = 512 * 1024;

const samePath = (a, b) => {
  const left = resolve(a), right = resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};

async function isRegularFile(path) {
  if (typeof path !== 'string' || !path.trim()) return false;
  const info = await stat(path).catch(() => null);
  return Boolean(info?.isFile());
}

async function isDirectory(path) {
  if (typeof path !== 'string' || !path.trim()) return false;
  const info = await stat(path).catch(() => null);
  return Boolean(info?.isDirectory());
}

function cleanWindowsPath(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;
  // Strip surrounding quotes and trailing ",0" icon index from DisplayIcon / IconLocation.
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1);
    if (end > 1) text = text.slice(1, end);
  } else {
    text = text.replace(/,\s*-?\d+\s*$/, '');
    const exeMatch = text.match(/^([A-Za-z]:\\[^"]*?\.exe)\b/i);
    if (exeMatch) text = exeMatch[1];
  }
  text = text.trim();
  return isAbsolute(text) ? resolve(text) : null;
}

function normalizeVersion(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (VERSION_RE.test(trimmed)) return trimmed;
  const prefix = trimmed.match(/^(\d{1,6}(?:\.\d{1,9}){1,3})/);
  return prefix && VERSION_RE.test(prefix[1]) ? prefix[1] : null;
}

/** Sort Squirrel `app-X.Y.Z` folder names newest first. */
async function newestSquirrelExe(baseDir, exeNames) {
  let entries;
  try { entries = await readdir(baseDir, { withFileTypes: true }); } catch { return null; }
  const appDirs = entries
    .filter(entry => entry.isDirectory() && /^app-\d+(?:\.\d+)*$/i.test(entry.name))
    .map(entry => ({ name: entry.name, version: entry.name.slice(4) }))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));

  for (const item of appDirs) {
    for (const exe of exeNames) {
      const candidate = join(baseDir, item.name, exe);
      if (await isRegularFile(candidate)) {
        const rootIco = join(baseDir, 'app.ico');
        return {
          executable: candidate,
          installDir: baseDir,
          version: normalizeVersion(item.version),
          iconHint: await isRegularFile(rootIco) ? rootIco : null,
          source: 'squirrel-folder',
        };
      }
    }
  }
  return null;
}

/** Pure-Node extraction of the best icon from a Windows PE (.exe / .dll) resource table. */
export async function extractIconFromPeExecutable(exePath) {
  let handle;
  try { handle = await open(exePath, 'r'); } catch { return null; }
  try {
    const fileInfo = await handle.stat();
    if (fileInfo.size < 128) return null;

    const readAt = async (offset, length) => {
      if (offset < 0 || length <= 0 || offset + length > fileInfo.size) return null;
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return bytesRead === length ? buf : null;
    };

    const dos = await readAt(0, 64);
    if (!dos || dos.readUInt16LE(0) !== 0x5a4d) return null; // 'MZ'
    const peOffset = dos.readUInt32LE(0x3c);
    const peHead = await readAt(peOffset, 264);
    if (!peHead || peHead.readUInt32LE(0) !== 0x00004550) return null; // 'PE\0\0'

    const numSections = peHead.readUInt16LE(6);
    const optHeaderSize = peHead.readUInt16LE(20);
    if (numSections < 1 || numSections > 96 || optHeaderSize < 96) return null;

    const optMagic = peHead.readUInt16LE(24);
    const rsrcDirEntryOffset = optMagic === 0x20b ? 24 + 112 + 16 : optMagic === 0x10b ? 24 + 96 + 16 : -1;
    const rsrcDirRva = rsrcDirEntryOffset > 0 && peOffset + rsrcDirEntryOffset + 8 <= fileInfo.size
      ? peHead.readUInt32LE(rsrcDirEntryOffset)
      : 0;

    const secTable = await readAt(peOffset + 24 + optHeaderSize, numSections * 40);
    if (!secTable) return null;

    const sections = [];
    let rsrcSection = null;
    for (let i = 0; i < numSections; i++) {
      const base = i * 40;
      const name = secTable.subarray(base, base + 8).toString('ascii').replace(/\0+$/, '');
      const virtualSize = secTable.readUInt32LE(base + 8);
      const virtualAddress = secTable.readUInt32LE(base + 12);
      const rawSize = secTable.readUInt32LE(base + 16);
      const rawPtr = secTable.readUInt32LE(base + 20);
      const span = Math.max(virtualSize, rawSize);
      const sec = { name, virtualAddress, rawSize, rawPtr, span };
      sections.push(sec);
      if (rsrcDirRva && rsrcDirRva >= virtualAddress && rsrcDirRva < virtualAddress + span) rsrcSection = sec;
      else if (!rsrcSection && name === '.rsrc') rsrcSection = sec;
    }
    if (!rsrcSection || rsrcSection.rawPtr === 0 || rsrcSection.rawSize < 16) return null;

    const rsrcRootFileOffset = rsrcDirRva >= rsrcSection.virtualAddress
      ? rsrcSection.rawPtr + (rsrcDirRva - rsrcSection.virtualAddress)
      : rsrcSection.rawPtr;

    const rvaToFileOffset = rva => {
      for (const sec of sections) {
        if (rva >= sec.virtualAddress && rva < sec.virtualAddress + sec.span) {
          return sec.rawPtr + (rva - sec.virtualAddress);
        }
      }
      return -1;
    };

    const readResourceDir = async relOffset => {
      const abs = rsrcRootFileOffset + relOffset;
      const dirHead = await readAt(abs, 16);
      if (!dirHead) return [];
      const count = dirHead.readUInt16LE(12) + dirHead.readUInt16LE(14);
      if (count === 0 || count > 4096) return [];
      const rawEntries = await readAt(abs + 16, count * 8);
      if (!rawEntries) return [];
      const out = [];
      for (let i = 0; i < count; i++) {
        const nameOrId = rawEntries.readUInt32LE(i * 8);
        const offsetField = rawEntries.readUInt32LE(i * 8 + 4);
        out.push({
          isNamed: (nameOrId & 0x80000000) !== 0,
          id: nameOrId & 0xffff,
          isSubdir: (offsetField & 0x80000000) !== 0,
          offset: offsetField & 0x7fffffff,
        });
      }
      return out;
    };

    const firstDataEntry = async subdirOffset => {
      const level2 = await readResourceDir(subdirOffset);
      for (const entry of level2) {
        if (!entry.isSubdir) {
          const dataDesc = await readAt(rsrcRootFileOffset + entry.offset, 16);
          if (dataDesc) return { rva: dataDesc.readUInt32LE(0), size: dataDesc.readUInt32LE(4) };
        } else {
          const level3 = await readResourceDir(entry.offset);
          const leaf = level3.find(item => !item.isSubdir);
          if (leaf) {
            const dataDesc = await readAt(rsrcRootFileOffset + leaf.offset, 16);
            if (dataDesc) return { rva: dataDesc.readUInt32LE(0), size: dataDesc.readUInt32LE(4) };
          }
        }
      }
      return null;
    };

    const topEntries = await readResourceDir(0);
    const groupType = topEntries.find(e => !e.isNamed && e.id === 14 && e.isSubdir); // RT_GROUP_ICON
    const iconType = topEntries.find(e => !e.isNamed && e.id === 3 && e.isSubdir);   // RT_ICON
    if (!groupType || !iconType) return null;

    const groupData = await firstDataEntry(groupType.offset);
    if (!groupData || groupData.size < 20 || groupData.size > 65536) return null;
    const groupFileOff = rvaToFileOffset(groupData.rva);
    const grpBuf = await readAt(groupFileOff, groupData.size);
    if (!grpBuf || grpBuf.readUInt16LE(2) !== 1) return null;
    const grpCount = grpBuf.readUInt16LE(4);
    if (grpCount < 1 || 6 + grpCount * 14 > grpBuf.length) return null;

    // Map RT_ICON IDs -> { rva, size }.
    const iconMap = new Map();
    for (const iconEntry of await readResourceDir(iconType.offset)) {
      if (iconEntry.isNamed) continue;
      let dataDesc = null;
      if (!iconEntry.isSubdir) {
        dataDesc = await readAt(rsrcRootFileOffset + iconEntry.offset, 16);
      } else {
        const langs = await readResourceDir(iconEntry.offset);
        const leaf = langs.find(item => !item.isSubdir);
        if (leaf) dataDesc = await readAt(rsrcRootFileOffset + leaf.offset, 16);
      }
      if (dataDesc) iconMap.set(iconEntry.id, { rva: dataDesc.readUInt32LE(0), size: dataDesc.readUInt32LE(4) });
    }

    const candidates = [];
    for (let i = 0; i < grpCount; i++) {
      const base = 6 + i * 14;
      const width = grpBuf.readUInt8(base) || 256;
      const height = grpBuf.readUInt8(base + 1) || 256;
      const colorCount = grpBuf.readUInt8(base + 2);
      const planes = grpBuf.readUInt16LE(base + 4);
      const bitCount = grpBuf.readUInt16LE(base + 6);
      const bytesInRes = grpBuf.readUInt32LE(base + 8);
      const resourceId = grpBuf.readUInt16LE(base + 12);
      const iconLoc = iconMap.get(resourceId);
      if (!iconLoc || iconLoc.size <= 0 || iconLoc.size > MAX_ICON_BYTES) continue;
      // Score: prefer 48..256px high-bit-depth icons so Retina/HiDPI rendering is sharp.
      const sizeScore = width >= 48 && width <= 256 ? 1000 - Math.abs(width - 64) : width;
      const depthScore = (bitCount || 32) * 10;
      candidates.push({ width, height, colorCount, planes, bitCount, bytesInRes, iconLoc, score: sizeScore + depthScore });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.score - a.score);

    const best = candidates[0];
    const iconFileOff = rvaToFileOffset(best.iconLoc.rva);
    const rawIcon = await readAt(iconFileOff, best.iconLoc.size);
    if (!rawIcon) return null;

    // Embedded 256x256 / HiDPI PNG frame inside RT_ICON: return lossless PNG directly!
    if (rawIcon.length >= 8 && rawIcon.subarray(0, 8).equals(PNG_SIG)) {
      return 'data:image/png;base64,' + rawIcon.toString('base64');
    }

    // Standard DIB icon frame: wrap in a valid 22-byte single-image ICO container.
    const icoHeader = Buffer.alloc(22);
    icoHeader.writeUInt16LE(0, 0); // reserved
    icoHeader.writeUInt16LE(1, 2); // type = ICO
    icoHeader.writeUInt16LE(1, 4); // count = 1
    icoHeader.writeUInt8(best.width >= 256 ? 0 : best.width, 6);
    icoHeader.writeUInt8(best.height >= 256 ? 0 : best.height, 7);
    icoHeader.writeUInt8(best.colorCount, 8);
    icoHeader.writeUInt8(0, 9);
    icoHeader.writeUInt16LE(best.planes || 1, 10);
    icoHeader.writeUInt16LE(best.bitCount || 32, 12);
    icoHeader.writeUInt32LE(rawIcon.length, 14);
    icoHeader.writeUInt32LE(22, 18); // image offset
    return 'data:image/x-icon;base64,' + Buffer.concat([icoHeader, rawIcon]).toString('base64');
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readImageFileAsDataUrl(filePath) {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile() || info.size < 16 || info.size > MAX_ICON_BYTES) return null;
  const buf = await readFile(filePath).catch(() => null);
  if (!buf) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
    return 'data:image/png;base64,' + buf.toString('base64');
  }
  const ext = extname(filePath).toLowerCase();
  if (ext === '.ico' && buf.length >= 6 && buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1) {
    // Check if any entry inside the .ico is a raw PNG (sharper scaling in all browsers).
    const count = buf.readUInt16LE(4);
    if (count >= 1 && 6 + count * 16 <= buf.length) {
      let bestPng = null, bestWidth = 0;
      for (let i = 0; i < count; i++) {
        const entry = 6 + i * 16;
        const w = buf.readUInt8(entry) || 256;
        const size = buf.readUInt32LE(entry + 8);
        const offset = buf.readUInt32LE(entry + 12);
        if (offset + size <= buf.length && size >= 8 && buf.subarray(offset, offset + 8).equals(PNG_SIG)) {
          if (!bestPng || (w >= 48 && (bestWidth < 48 || Math.abs(w - 64) < Math.abs(bestWidth - 64)))) {
            bestPng = buf.subarray(offset, offset + size);
            bestWidth = w;
          }
        }
      }
      if (bestPng) return 'data:image/png;base64,' + bestPng.toString('base64');
    }
    return 'data:image/x-icon;base64,' + buf.toString('base64');
  }
  return null;
}

async function findMsixLogoPng(installDir) {
  if (!installDir || !await isDirectory(installDir)) return null;
  const assetDirs = [join(installDir, 'assets'), join(installDir, 'Assets'), installDir];
  const preferred = [
    /^Square44x44Logo\.scale-200\.png$/i,
    /^Square44x44Logo\.png$/i,
    /^Square44x44Logo\.targetsize-(?:64|48|96|256)_altform-unplated\.png$/i,
    /^Square150x150Logo\.scale-200\.png$/i,
    /^Square150x150Logo\.png$/i,
    /^StoreLogo.*\.png$/i,
    /^icon\.png$/i,
  ];
  for (const dir of assetDirs) {
    let names;
    try { names = await readdir(dir); } catch { continue; }
    for (const pattern of preferred) {
      const hit = names.find(name => pattern.test(name));
      if (hit) {
        const dataUrl = await readImageFileAsDataUrl(join(dir, hit));
        if (dataUrl) return dataUrl;
      }
    }
  }
  return null;
}

async function findAdjacentIconFile(executable, installDir) {
  const dirs = [
    installDir,
    executable ? dirname(executable) : null,
    executable ? join(dirname(executable), 'resources') : null,
    executable ? join(dirname(executable), 'resources', 'app', 'resources', 'win32') : null,
    executable ? dirname(dirname(executable)) : null,
  ].filter(Boolean);
  for (const dir of dirs) {
    for (const name of ['app.ico', 'icon.ico', 'code.ico', 'antigravity.ico', 'claude.ico', 'codex.ico', 'icon.png']) {
      const candidate = join(dir, name);
      const dataUrl = await readImageFileAsDataUrl(candidate);
      if (dataUrl) return dataUrl;
    }
  }
  return null;
}

/** Resolve the best icon data URL for a discovered app installation. */
export async function resolveAppIcon({ executable, installDir, iconHint } = {}) {
  if (iconHint) {
    const ext = extname(iconHint).toLowerCase();
    if (ext === '.png' || ext === '.ico') {
      const direct = await readImageFileAsDataUrl(iconHint);
      if (direct) return direct;
    } else if (ext === '.exe' || ext === '.dll') {
      const pe = await extractIconFromPeExecutable(iconHint);
      if (pe) return pe;
    }
  }
  if (executable) {
    const pe = await extractIconFromPeExecutable(executable);
    if (pe) return pe;
  }
  const msixLogo = await findMsixLogoPng(installDir ?? (executable ? dirname(dirname(executable)) : null));
  if (msixLogo) return msixLogo;
  const adjacent = await findAdjacentIconFile(executable, installDir);
  if (adjacent) return adjacent;
  return null;
}

// --------------------------------------------------------- Multi-Source Filesystem + System Probe

async function directFilesystemSearch(app, { home, env, includeSystem }) {
  const localAppData = samePath(home, homedir()) && env.LOCALAPPDATA ? env.LOCALAPPDATA : join(home, 'AppData', 'Local');
  const scoopDir = join(home, 'scoop', 'apps');
  const progFiles = includeSystem ? [env.ProgramFiles ?? 'C:\\Program Files', env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'].filter(Boolean) : [];

  if (app === 'claude') {
    for (const squirrelBase of [join(localAppData, 'AnthropicClaude'), join(localAppData, 'Claude')]) {
      const sq = await newestSquirrelExe(squirrelBase, ['claude.exe', 'Claude.exe']);
      if (sq) return sq;
    }
    const candidates = [
      join(localAppData, 'Programs', 'Claude', 'Claude.exe'),
      join(localAppData, 'Programs', 'claude-desktop', 'Claude.exe'),
      join(localAppData, 'Programs', 'AnthropicClaude', 'claude.exe'),
      join(localAppData, 'AnthropicClaude', 'claude.exe'),
      join(scoopDir, 'claude', 'current', 'Claude.exe'),
      ...progFiles.flatMap(pf => [join(pf, 'Claude', 'Claude.exe'), join(pf, 'AnthropicClaude', 'claude.exe')]),
    ];
    for (const exe of candidates) {
      if (await isRegularFile(exe)) return { executable: exe, installDir: dirname(exe), version: null, iconHint: null, source: 'filesystem' };
    }
    // Legacy test / install layout where AnthropicClaude\app-X.Y.Z exists without inner .exe stub
    const legacyClaudeDirs = (await readdir(join(localAppData, 'AnthropicClaude')).catch(() => []))
      .filter(name => /^app-\d+(?:\.\d+)*$/.test(name))
      .sort((a, b) => b.slice(4).localeCompare(a.slice(4), undefined, { numeric: true }));
    if (legacyClaudeDirs.length) {
      const base = join(localAppData, 'AnthropicClaude');
      const ico = join(base, 'app.ico');
      return {
        executable: null,
        installDir: join(base, legacyClaudeDirs[0]),
        version: normalizeVersion(legacyClaudeDirs[0].slice(4)),
        iconHint: await isRegularFile(ico) ? ico : null,
        source: 'squirrel-version-dir',
      };
    }
  }

  if (app === 'codex') {
    for (const squirrelBase of [join(localAppData, 'Codex'), join(localAppData, 'OpenAICodex')]) {
      const sq = await newestSquirrelExe(squirrelBase, ['Codex.exe', 'codex.exe']);
      if (sq) return sq;
    }
    const candidates = [
      join(localAppData, 'Programs', 'Codex', 'Codex.exe'),
      join(localAppData, 'Programs', 'openai-codex', 'Codex.exe'),
      join(localAppData, 'Codex', 'Codex.exe'),
      join(scoopDir, 'codex', 'current', 'Codex.exe'),
      ...progFiles.map(pf => join(pf, 'Codex', 'Codex.exe')),
    ];
    for (const exe of candidates) {
      if (await isRegularFile(exe)) return { executable: exe, installDir: dirname(exe), version: null, iconHint: null, source: 'filesystem' };
    }
  }

  if (app === 'gemini') {
    const sq = await newestSquirrelExe(join(localAppData, 'Antigravity'), ['Antigravity.exe']);
    if (sq) return sq;
    const candidates = [
      join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
      join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      join(localAppData, 'Antigravity', 'Antigravity.exe'),
      join(scoopDir, 'antigravity', 'current', 'Antigravity.exe'),
      ...progFiles.flatMap(pf => [join(pf, 'Antigravity', 'Antigravity.exe'), join(pf, 'Google', 'Antigravity', 'Antigravity.exe')]),
    ];
    if (includeSystem && typeof env.PATH === 'string') {
      for (const part of env.PATH.split(';').map(s => s.trim()).filter(Boolean)) {
        if (/antigravity/i.test(part)) {
          candidates.push(join(part, 'Antigravity.exe'), join(part, '..', 'Antigravity.exe'));
        }
      }
    }
    for (const exe of candidates) {
      const resolved = resolve(exe);
      if (await isRegularFile(resolved)) {
        return { executable: resolved, installDir: dirname(resolved), version: null, iconHint: null, source: 'filesystem' };
      }
    }
  }

  return null;
}

const WINDOWS_PROBE_SCRIPT = `
$result = @{ appx = @(); registry = @(); shortcuts = @(); fileVersions = @{} }
try {
  $pkgs = Get-AppxPackage -ErrorAction SilentlyContinue | Where-Object {
    $_.Name -match '^(OpenAI\\.Codex|Anthropic|Claude)|Antigravity'
  }
  foreach ($p in $pkgs) {
    $result.appx += @{ name = [string]$p.Name; version = [string]$p.Version; location = [string]$p.InstallLocation }
  }
} catch {}

$regRoots = @(
  'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
foreach ($rk in $regRoots) {
  try {
    Get-ItemProperty -Path $rk -ErrorAction SilentlyContinue | Where-Object {
      $_.DisplayName -match '\\b(Codex|Claude|Antigravity)\\b'
    } | ForEach-Object {
      $result.registry += @{
        name = [string]$_.DisplayName
        version = [string]$_.DisplayVersion
        location = [string]$_.InstallLocation
        icon = [string]$_.DisplayIcon
      }
    }
  } catch {}
}

try {
  $lnkRoots = @(
    (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),
    (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
  $lnks = foreach ($lr in $lnkRoots) {
    Get-ChildItem -LiteralPath $lr -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object {
      $_.BaseName -match '^(Codex|Claude|Antigravity)\\b'
    }
  }
  if ($lnks) {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($f in ($lnks | Select-Object -First 12)) {
      try {
        $sc = $shell.CreateShortcut($f.FullName)
        $result.shortcuts += @{ name = [string]$f.BaseName; target = [string]$sc.TargetPath; icon = [string]$sc.IconLocation }
      } catch {}
    }
  }
} catch {}

foreach ($exe in $bridgeExeList) {
  if ($exe -and (Test-Path -LiteralPath $exe)) {
    try { $result.fileVersions[$exe] = [string](Get-Item -LiteralPath $exe).VersionInfo.FileVersion } catch {}
  }
}
ConvertTo-Json -InputObject $result -Depth 5 -Compress
`.trim();

function psQuote(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}

async function resolveInstallDirExe(installDir, exeNames) {
  if (!installDir || !await isDirectory(installDir)) return null;
  for (const sub of ['', 'app', 'bin']) {
    for (const exe of exeNames) {
      const candidate = sub ? join(installDir, sub, exe) : join(installDir, exe);
      if (await isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

const APP_MATCHERS = {
  codex: { pattern: /\bcodex\b|^OpenAI\.Codex/i, exes: ['Codex.exe', 'codex.exe'] },
  claude: { pattern: /\bclaude\b|Anthropic/i, exes: ['Claude.exe', 'claude.exe'] },
  gemini: { pattern: /\bantigravity\b/i, exes: ['Antigravity.exe', 'antigravity.exe'] },
};

/** Discover installed state, version, executable/folder path, and Data-URI icon for Codex, Claude, and Antigravity. */
export async function discoverInstalledApps({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  includeSystemLocations,
  runPowerShell = powershell,
} = {}) {
  home = resolve(home);
  const includeSystem = includeSystemLocations ?? (platform === 'win32' && samePath(home, homedir()));

  const found = {};
  for (const app of AGENTS) {
    found[app] = await directFilesystemSearch(app, { home, env, includeSystem });
  }

  // Batched Windows probe for MSIX packages, Registry, Shortcuts, and missing PE FileVersions.
  if (platform === 'win32') {
    const exeToReadVersion = Object.values(found)
      .filter(item => item?.executable && !item.version)
      .map(item => item.executable);

    if (includeSystem || exeToReadVersion.length > 0) {
      const header = `$bridgeExeList = @(${exeToReadVersion.map(psQuote).join(',')}); `;
      const script = includeSystem
        ? header + WINDOWS_PROBE_SCRIPT
        : header + `$v = @{}; foreach ($e in $bridgeExeList) { if (Test-Path -LiteralPath $e) { $v[$e] = [string](Get-Item -LiteralPath $e).VersionInfo.FileVersion } }; ConvertTo-Json @{ appx=@(); registry=@(); shortcuts=@(); fileVersions=$v } -Compress`;
      let probe = null;
      try { probe = JSON.parse(await runPowerShell(script, { timeoutMs: 15000 })); } catch { probe = null; }

      if (probe) {
        // Fill missing PE FileVersions on already-found executables.
        for (const app of AGENTS) {
          const cur = found[app];
          if (cur?.executable && !cur.version && probe.fileVersions?.[cur.executable]) {
            cur.version = normalizeVersion(probe.fileVersions[cur.executable]);
          }
        }

        // Fill unfound apps (such as MSIX Codex or custom-drive Registry/Shortcut installs).
        if (includeSystem) {
          const newlyFoundExes = [];
          for (const app of AGENTS) {
            if (found[app]) continue;
            const { pattern, exes } = APP_MATCHERS[app];

            // 1. MSIX / Appx
            const appx = (probe.appx ?? []).find(row => pattern.test(row?.name ?? ''));
            if (appx?.location) {
              const exe = await resolveInstallDirExe(appx.location, exes);
              found[app] = {
                executable: exe,
                installDir: appx.location,
                version: normalizeVersion(appx.version),
                iconHint: null,
                source: 'appx-package',
              };
              continue;
            }

            // 2. Uninstall Registry
            for (const reg of probe.registry ?? []) {
              if (!pattern.test(reg?.name ?? '')) continue;
              const iconFile = cleanWindowsPath(reg.icon);
              const locDir = cleanWindowsPath(reg.location) ?? (iconFile ? dirname(iconFile) : null);
              const exe = (iconFile && /\.exe$/i.test(iconFile) && await isRegularFile(iconFile))
                ? iconFile
                : await resolveInstallDirExe(locDir, exes);
              if (exe || (locDir && await isDirectory(locDir))) {
                found[app] = {
                  executable: exe,
                  installDir: locDir ?? (exe ? dirname(exe) : null),
                  version: normalizeVersion(reg.version),
                  iconHint: iconFile && await isRegularFile(iconFile) ? iconFile : null,
                  source: 'registry',
                };
                if (exe && !found[app].version) newlyFoundExes.push({ app, exe });
                break;
              }
            }
            if (found[app]) continue;

            // 3. Start MenuShortcuts (.lnk)
            for (const sc of probe.shortcuts ?? []) {
              if (!pattern.test(sc?.name ?? '')) continue;
              const target = cleanWindowsPath(sc.target);
              const iconFile = cleanWindowsPath(sc.icon);
              if (target && await isRegularFile(target)) {
                found[app] = {
                  executable: target,
                  installDir: dirname(target),
                  version: null,
                  iconHint: iconFile && await isRegularFile(iconFile) ? iconFile : null,
                  source: 'shortcut',
                };
                newlyFoundExes.push({ app, exe: target });
                break;
              }
            }
          }

          if (newlyFoundExes.length) {
            try {
              const vOut = JSON.parse(await runPowerShell(
                `$v = @{}; foreach ($e in @(${newlyFoundExes.map(r => psQuote(r.exe)).join(',')})) { if (Test-Path -LiteralPath $e) { $v[$e] = [string](Get-Item -LiteralPath $e).VersionInfo.FileVersion } }; ConvertTo-Json $v -Compress`,
                { timeoutMs: 8000 },
              ));
              for (const { app, exe } of newlyFoundExes) {
                if (vOut?.[exe]) found[app].version = normalizeVersion(vOut[exe]);
              }
            } catch { /* Version stays null if unreadable. */ }
          }
        }
      }
    }
  }

  const output = {};
  for (const app of AGENTS) {
    const info = found[app];
    if (!info) {
      output[app] = { installed: false, version: null, path: null, icon: null };
      continue;
    }
    const icon = await resolveAppIcon(info);
    output[app] = {
      installed: true,
      version: info.version ?? null,
      path: info.executable ?? info.installDir ?? null,
      icon: icon ?? null,
    };
  }
  return output;
}
