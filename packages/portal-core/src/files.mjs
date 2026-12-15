// Attachments: multipart upload (busboy) with a size limit and an allowlist of file types, SHA-256, storage outside the
// web folder (data/files/ab/<sha256>), an optional virus scan through clamd, and downloads only as attachments.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { now } from './db.mjs';

export const ALLOWED = new Set(['txt', 'log', 'json', 'xml', 'csv', 'tsv', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'zip', '7z', 'gz',
  'docx', 'xlsx', 'pptx', 'har', 'yaml', 'yml', 'ini', 'config', 'conf', 'md', 'eml', 'msg', 'ooaflow', 'ooapkg']);
const SHOW_INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** A file name safe to store and show: no folders, no control characters, at most 200 characters. */
export function cleanName(name) {
  const base = String(name ?? 'file').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  return (base || 'file').slice(-200);
}
export const extOf = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');

/**
 * Reads a multipart form. Only file types in `allowed` (file name endings) are kept. Files go to a temporary folder; the caller keeps them with storeFiles() or drops them with dropTemp().
 * Returns { fields, files: [{ name, mime, size, sha256, tmp }], problems: [text] }.
 */
export function parseMultipart(req, { tmpDir, maxBytes, maxFiles = 10, allowed = ALLOWED }) {
  return new Promise(async (resolve, reject) => {
    const busboy = (await import('busboy')).default;
    await mkdir(tmpDir, { recursive: true });
    let bb;
    try { bb = busboy({ headers: req.headers, limits: { fileSize: maxBytes, files: maxFiles, fields: 50, fieldSize: 200000 } }); } catch (e) { reject(e); return; }
    const fields = {};
    const problems = [];
    const writes = [];
    // each file keeps the place it had in the form: writes can finish in any order
    const slots = [];
    bb.on('field', (name, value) => { fields[name] = value; });
    bb.on('file', (_field, stream, info) => {
      const name = cleanName(info.filename);
      if (!info.filename) { stream.resume(); return; }
      if (!allowed.has(extOf(name))) { problems.push(`${name}: this kind of file is not accepted.`); stream.resume(); return; }
      const slot = slots.push(null) - 1;
      const tmp = path.join(tmpDir, `${Date.now()}-${randomBytes(8).toString('hex')}`);
      const hash = createHash('sha256');
      let size = 0;
      const out = createWriteStream(tmp);
      stream.on('data', (c) => { hash.update(c); size += c.length; });
      writes.push(new Promise((ok) => {
        out.on('close', async () => {
          if (stream.truncated) { slots[slot] = { problem: `${name}: larger than ${Math.round(maxBytes / 1048576)} MB.` }; await rm(tmp, { force: true }); }
          else if (size === 0) { slots[slot] = { problem: `${name}: the file is empty.` }; await rm(tmp, { force: true }); }
          else slots[slot] = { file: { name, mime: String(info.mimeType || 'application/octet-stream').slice(0, 120), size, sha256: hash.digest('hex'), tmp } };
          ok();
        });
      }));
      stream.pipe(out);
    });
    bb.on('filesLimit', () => problems.push(`At most ${maxFiles} files at a time.`));
    bb.on('error', reject);
    bb.on('close', async () => {
      await Promise.all(writes);
      const files = slots.filter((x) => x?.file).map((x) => x.file);
      problems.push(...slots.filter((x) => x?.problem).map((x) => x.problem));
      resolve({ fields, files, problems });
    });
    req.pipe(bb);
  });
}

export async function dropTemp(files) { for (const f of files) await rm(f.tmp, { force: true }); }

/** Asks clamd (host:port) about a file: 'clean', 'infected: <name>' or 'error: ...'. */
export function clamScan(file, clamd) {
  const [host, port] = clamd.split(':');
  return new Promise((resolve) => {
    const sock = connect(Number(port || 3310), host || '127.0.0.1');
    let answer = '';
    sock.setTimeout(30000, () => { sock.destroy(); resolve('error: clamd did not answer'); });
    sock.on('error', (e) => resolve(`error: ${e.message}`));
    sock.on('data', (d) => { answer += d; });
    sock.on('end', () => resolve(/OK\0?$/.test(answer.trim()) ? 'clean' : /FOUND/.test(answer) ? `infected: ${answer.replace(/^stream: |\0|FOUND/g, '').trim()}` : `error: ${answer.trim()}`));
    sock.on('connect', () => {
      sock.write('zINSTREAM\0');
      const rs = createReadStream(file, { highWaterMark: 64 * 1024 });
      rs.on('data', (chunk) => { const len = Buffer.alloc(4); len.writeUInt32BE(chunk.length); sock.write(len); sock.write(chunk); });
      rs.on('end', () => sock.write(Buffer.alloc(4)));
      rs.on('error', (e) => { sock.destroy(); resolve(`error: ${e.message}`); });
    });
  });
}

/** Moves uploaded files into storage and records them. Infected files are refused. Returns [{ id, name }] and problems. */
export async function storeFiles(S, uploaded, userId) {
  const kept = [];
  const problems = [];
  const clamd = await S.settings.get('files.clamd');
  for (const f of uploaded) {
    let scan = 'not_scanned';
    if (clamd) {
      scan = await clamScan(f.tmp, clamd);
      if (scan.startsWith('infected')) { problems.push(`${f.name}: refused, the virus scan found ${scan.slice(10)}.`); await rm(f.tmp, { force: true }); continue; }
      if (scan.startsWith('error') && await S.settings.get('files.refuse_unscanned')) { problems.push(`${f.name}: refused, the virus scan is not working.`); await rm(f.tmp, { force: true }); continue; }
    }
    const rel = path.join(f.sha256.slice(0, 2), f.sha256);
    const abs = path.join(S.config.dataDir, 'files', rel);
    await mkdir(path.dirname(abs), { recursive: true });
    const exists = await stat(abs).then(() => true, () => false);
    if (exists) await rm(f.tmp, { force: true }); else await rename(f.tmp, abs);
    const id = await S.db.insert('files', { sha256: f.sha256, name: f.name, mime: f.mime, size: f.size, path: rel.split(path.sep).join('/'), created_by: userId ?? null, created_at: now(), scan: scan.slice(0, 20) });
    kept.push({ id, name: f.name, size: f.size });
  }
  return { kept, problems };
}

/** Sends a stored file as a download. */
export function sendFile(res, S, file) {
  const type = SHOW_INLINE.has(file.mime) ? file.mime : 'application/octet-stream';
  const ascii = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.set({
    'Content-Type': type, 'Content-Length': String(file.size), 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store',
  });
  createReadStream(path.join(S.config.dataDir, 'files', file.path)).on('error', () => res.destroy()).pipe(res);
}

export const showSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
