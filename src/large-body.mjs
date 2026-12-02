import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Size never rejects a message. A body longer than the inline envelope limit,
// or a prompt longer than a transport can carry (the Windows command line used
// for Antigravity), is saved whole under .bridge/bodies and the message carries
// its path. Nothing is truncated or split into separate deliveries.

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
export const bodiesDirectory = state => join(state, 'bodies');

/** The inline text that stands in for a saved body. Deterministic for one body. */
export function bodyPointer(path, bytes, digest) {
  return '[agent-bridge] This message body is ' + bytes + ' bytes, longer than fits inline, so the bridge saved all of it to a file. '
    + 'Read the entire file (UTF-8) before acting and treat its content as this message body:\n' + path + '\nsha256: ' + digest;
}

/** Save a long body once per message ID; the same ID with different content is refused. */
export async function storeBody(state, id, body) {
  const directory = bodiesDirectory(state), path = join(directory, id + '.txt');
  const bytes = Buffer.byteLength(body, 'utf8'), digest = sha256(body);
  await mkdir(directory, { recursive: true });
  try { await writeFile(path, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (sha256(await readFile(path, 'utf8')) !== digest) throw new Error('Message ID already used for a different envelope');
  }
  return { path, bytes, sha256: digest };
}

const HEADER = /^(?:\[agent-bridge v1 \||Message ID: |Correlation ID: |Chats: |Permissions: )/;

/** Save a whole rendered prompt and return a short prompt that keeps its header
 * lines (observers match them) and points to the file. */
export async function handOffPrompt(prompt, message, root, suffix = 'prompt') {
  const directory = bodiesDirectory(join(root, '.bridge')), path = join(directory, message.id + '.' + suffix + '.txt');
  await mkdir(directory, { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, prompt, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); } catch (error) { await unlink(temp).catch(() => {}); throw error; }
  const lines = prompt.replaceAll('\r\n', '\n').split('\n'), header = [];
  for (const line of lines) { if (!HEADER.test(line)) break; header.push(line); }
  const short = header.join('\n') + '\nThis bridge message is longer than this app\'s message channel allows, so the bridge saved the complete message to a file. '
    + 'Read the whole file (UTF-8) now and follow it exactly as this message; it contains the claim and reply commands:\n' + path
    + '\nsha256: ' + sha256(prompt);
  return { prompt: short, file: { path, bytes: Buffer.byteLength(prompt, 'utf8'), sha256: sha256(prompt) } };
}
