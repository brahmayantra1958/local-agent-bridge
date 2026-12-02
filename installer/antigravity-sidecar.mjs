import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const id = 'agent-bridge';
const description = 'Delivers agent-bridge requests to existing Antigravity conversations.';
const displayName = 'Agent Bridge';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);
const errorWith = (code, message) => Object.assign(new Error(message), { code });

function sidecarFiles(home) {
  const configDirectory = join(home, '.gemini', 'config');
  return {
    config: join(configDirectory, 'config.json'),
    manifest: join(configDirectory, 'sidecars', id, 'sidecar.json'),
  };
}

function desiredManifest(installRoot, node) {
  return {
    display_name: displayName,
    description,
    command: resolve(node),
    args: [resolve(installRoot, 'bin', 'antigravity-sidecar-worker.mjs')],
    restart_policy: 'on-failure',
  };
}

function manages(manifest, wanted) {
  if (!object(manifest) || Object.keys(manifest).length !== Object.keys(wanted).length) return false;
  return manifest.display_name === wanted.display_name && manifest.description === wanted.description
    && manifest.restart_policy === wanted.restart_policy && typeof manifest.command === 'string'
    && isAbsolute(manifest.command) && Array.isArray(manifest.args) && manifest.args.length === 1
    && manifest.args[0] === wanted.args[0];
}

async function readText(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function readObject(path) {
  const text = await readText(path);
  if (text === null) return { path, text, value: {} };
  let value;
  try { value = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw errorWith('blocked', 'Antigravity Sidecar configuration is not valid JSON.'); }
  if (!object(value)) throw errorWith('blocked', 'Antigravity Sidecar configuration must be a JSON object.');
  return { path, text, value };
}

async function replace(snapshot, text) {
  if (snapshot.text === text) return;
  const { path } = snapshot;
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    if (text !== null) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    }
    for (let attempt = 0; ; attempt++) {
      if (await readText(path) !== snapshot.text) {
        throw errorWith('blocked', 'Antigravity Sidecar configuration changed during Setup. Retry after the other edit finishes.');
      }
      try {
        if (text === null) await unlink(path);
        else await rename(temporary, path);
        return;
      } catch (error) {
        if (attempt === 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

const json = value => JSON.stringify(value, null, 2) + '\n';

function sidecarsConfig(config) {
  const sidecars = own(config, 'sidecars') ? config.sidecars : {};
  if (!object(sidecars) || (own(sidecars, id) && !object(sidecars[id]))) {
    throw errorWith('blocked', 'Antigravity Sidecar settings do not have the expected structure.');
  }
  return sidecars;
}

export async function planAntigravitySidecar({ home, installRoot, node = process.execPath }) {
  const files = sidecarFiles(home);
  const [config, manifest] = await Promise.all([readObject(files.config), readObject(files.manifest)]);
  const wanted = desiredManifest(installRoot, node);
  const sidecars = sidecarsConfig(config.value), entry = sidecars[id] ?? {};
  if ((manifest.text !== null && !manages(manifest.value, wanted))
    || (manifest.text === null && own(entry, 'enabled'))) {
    throw errorWith('blocked', 'The Antigravity agent-bridge Sidecar belongs to another installation or has been edited.');
  }
  return { config, manifest, wanted, sidecars, entry,
    ready: manifest.text !== null && manifest.value.command === wanted.command && entry.enabled === true };
}

export async function installAntigravitySidecar(options) {
  const { config, manifest, wanted, sidecars, entry, ready } = await planAntigravitySidecar(options);
  const worker = await stat(wanted.args[0]).catch(() => null);
  if (!worker?.isFile()) throw errorWith('blocked', 'The Antigravity Agent Bridge Sidecar worker is missing from this installation.');
  if (ready) return { changed: false };
  const nextManifest = json(wanted);
  await replace(manifest, nextManifest);
  try {
    if (entry.enabled !== true) {
      await replace(config, json({ ...config.value, sidecars: { ...sidecars, [id]: { ...entry, enabled: true } } }));
    }
  } catch (error) {
    await replace({ ...manifest, text: nextManifest }, manifest.text);
    throw error;
  }
  return { changed: true };
}

/** Only the installation that owns the Sidecar manifest may remove it. */
export async function removeAntigravitySidecar({ home, installRoot, node = process.execPath }) {
  const files = sidecarFiles(home);
  const manifest = await readObject(files.manifest).catch(error => {
    if (error.code === 'blocked') return null;
    throw error;
  });
  if (!manages(manifest?.value, desiredManifest(installRoot, node))) return { changed: false, restore: async () => {} };
  const config = await readObject(files.config);
  const sidecars = { ...sidecarsConfig(config.value) };
  let nextConfig = config.text;
  if (own(sidecars[id] ?? {}, 'enabled')) {
    const entry = { ...sidecars[id] };
    delete entry.enabled;
    if (Object.keys(entry).length) sidecars[id] = entry;
    else delete sidecars[id];
    nextConfig = json({ ...config.value, sidecars });
    await replace(config, nextConfig);
  }
  try { await replace(manifest, null); }
  catch (error) {
    await replace({ ...config, text: nextConfig }, config.text);
    throw error;
  }
  return {
    changed: true,
    async restore() {
      await replace({ ...manifest, text: null }, manifest.text);
      await replace({ ...config, text: nextConfig }, config.text);
    },
  };
}
