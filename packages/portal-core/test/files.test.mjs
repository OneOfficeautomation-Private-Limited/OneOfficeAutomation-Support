// Uploads: names, multipart parsing, the clamd scan, storage and downloads (src/files.mjs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { Readable, PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { cleanName, extOf, parseMultipart, dropTemp, clamScan, storeFiles, sendFile, showSize, ALLOWED } from '../src/files.mjs';
import { coreApp } from './helpers.mjs';

let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'ooa-files-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

test('cleanName drops folders, control and reserved characters and leading dots', () => {
  assert.equal(cleanName('../../etc/passwd'), 'passwd');
  assert.equal(cleanName('C:\\Users\\x\\report.pdf'), 'report.pdf');
  assert.equal(cleanName('a<b>c:"d|e?f*.txt'), 'a_b_c__d_e_f_.txt');
  assert.equal(cleanName('bad\u0000\u001f\u007fname.txt'), 'bad___name.txt');
  assert.equal(cleanName('...hidden'), 'hidden');
  assert.equal(cleanName(''), 'file');
  assert.equal(cleanName(null), 'file');
  assert.equal(cleanName('a/'), 'file');
  const long = `${'x'.repeat(300)}.log`;
  assert.equal(cleanName(long).length, 200);
  assert.ok(cleanName(long).endsWith('.log'), 'keeps the ending');
});

test('extOf', () => {
  assert.equal(extOf('a.PDF'), 'pdf');
  assert.equal(extOf('a.tar.gz'), 'gz');
  assert.equal(extOf('README'), '');
});

test('showSize', () => {
  assert.equal(showSize(0), '0 B');
  assert.equal(showSize(1023), '1023 B');
  assert.equal(showSize(1024), '1 KB');
  assert.equal(showSize(1536), '2 KB');
  assert.equal(showSize(1048576), '1.0 MB');
  assert.equal(showSize(5.25 * 1048576), '5.3 MB');
});

test('the allowlist has common files and no programs', () => {
  for (const ok of ['pdf', 'png', 'zip', 'docx', 'ooaflow']) assert.ok(ALLOWED.has(ok), ok);
  for (const bad of ['exe', 'bat', 'js', 'html', 'svg', 'ps1']) assert.ok(!ALLOWED.has(bad), bad);
});

/** A request-like stream carrying a multipart form. */
function form(parts) {
  const b = 'unitboundary';
  const chunks = [];
  for (const p of parts) {
    if (p.file === undefined) chunks.push(`--${b}\r\nContent-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}\r\n`);
    else chunks.push(`--${b}\r\nContent-Disposition: form-data; name="${p.name}"; filename="${p.file}"\r\nContent-Type: ${p.type ?? 'text/plain'}\r\n\r\n`, p.data ?? '', '\r\n');
  }
  chunks.push(`--${b}--\r\n`);
  const req = Readable.from(chunks.map((c) => Buffer.from(c)));
  req.headers = { 'content-type': `multipart/form-data; boundary=${b}` };
  return req;
}
const sha = (s) => createHash('sha256').update(s).digest('hex');

test('parseMultipart keeps allowed files with their hash, and fields', async () => {
  const tmpDir = path.join(dir, 'tmp1');
  const r = await parseMultipart(form([
    { name: 'subject', value: 'Hello' },
    { name: 'f', file: 'log.txt', data: 'line one' },
    { name: 'g', file: 'pic.png', type: 'image/png', data: 'PNGDATA' },
  ]), { tmpDir, maxBytes: 1024 });
  assert.deepEqual(r.fields, { subject: 'Hello' });
  assert.deepEqual(r.problems, []);
  assert.equal(r.files.length, 2);
  const [a, b] = r.files;
  assert.deepEqual({ name: a.name, mime: a.mime, size: a.size, sha256: a.sha256 }, { name: 'log.txt', mime: 'text/plain', size: 8, sha256: sha('line one') });
  assert.equal(b.mime, 'image/png');
  assert.equal(await readFile(a.tmp, 'utf8'), 'line one');
  await dropTemp(r.files);
  assert.equal(existsSync(a.tmp), false);
  assert.equal(existsSync(b.tmp), false);
});

test('parseMultipart keeps the files in the order they were sent, even when a later one is saved first', async () => {
  const tmpDir = path.join(dir, 'tmp-order');
  const big = 'x'.repeat(2 * 1048576);
  const r = await parseMultipart(form([
    { name: 'a', file: 'first.txt', data: big },
    { name: 'b', file: 'second.txt', data: '2' },
    { name: 'c', file: 'empty.txt', data: '' },
    { name: 'd', file: 'third.txt', data: '3' },
  ]), { tmpDir, maxBytes: 4 * 1048576 });
  assert.deepEqual(r.files.map((f) => f.name), ['first.txt', 'second.txt', 'third.txt']);
  assert.equal(r.files[0].size, big.length);
  assert.deepEqual(r.problems, ['empty.txt: the file is empty.']);
  await dropTemp(r.files);
});

test('parseMultipart refuses other file types, empty files, too large files and too many files', async () => {
  const tmpDir = path.join(dir, 'tmp2');
  const r = await parseMultipart(form([
    { name: 'a', file: 'run.exe', data: 'MZ' },
    { name: 'b', file: 'empty.txt', data: '' },
    { name: 'c', file: 'big.log', data: 'x'.repeat(3000) },
    { name: 'd', file: '', data: 'ignored' },
    { name: 'e', file: 'ok.txt', data: 'fine' },
    { name: 'f', file: 'extra.txt', data: 'one too many' },
  ]), { tmpDir, maxBytes: 1024, maxFiles: 4 }); // 'd' has no file name, so it is a field, not a file: ok.txt is the 4th file
  assert.deepEqual(r.files.map((f) => f.name), ['ok.txt']);
  assert.ok(r.problems.includes('run.exe: this kind of file is not accepted.'));
  assert.ok(r.problems.includes('empty.txt: the file is empty.'));
  assert.ok(r.problems.some((p) => /^big\.log: larger than/.test(p)));
  assert.ok(r.problems.includes('At most 4 files at a time.'));
  // refused files leave nothing behind
  assert.deepEqual(await readdir(tmpDir), [path.basename(r.files[0].tmp)]);
  await dropTemp(r.files);
});

test('parseMultipart takes another allowlist and rejects a request that is not multipart', async () => {
  const r = await parseMultipart(form([{ name: 'a', file: 'x.txt', data: 'x' }, { name: 'b', file: 'y.csv', data: 'y' }]), { tmpDir: path.join(dir, 't3'), maxBytes: 100, allowed: new Set(['csv']) });
  assert.deepEqual(r.files.map((f) => f.name), ['y.csv']);
  await dropTemp(r.files);
  const notForm = Readable.from([]); notForm.headers = { 'content-type': 'text/plain' };
  await assert.rejects(parseMultipart(notForm, { tmpDir: path.join(dir, 't4'), maxBytes: 100 }));
});

/** A fake clamd that answers with `reply` after reading the stream (or closes, or never answers). */
async function fakeClamd(reply) {
  const got = [];
  const srv = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 4 && buf.subarray(-4).equals(Buffer.alloc(4))) { got.push(buf); sock.end(reply); }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { addr: `127.0.0.1:${srv.address().port}`, got, close: () => new Promise((r) => srv.close(r)) };
}

test('clamScan: clean, infected, other answers and no scanner', async () => {
  const f = path.join(dir, 'scan.txt');
  await writeFile(f, 'hello scanner');
  for (const [reply, want] of [['stream: OK\0', 'clean'], ['stream: Eicar-Test-Signature FOUND\0', 'infected: Eicar-Test-Signature'], ['stream: size limit exceeded ERROR\0', 'error: stream: size limit exceeded ERROR\0']]) {
    const c = await fakeClamd(reply);
    assert.equal(await clamScan(f, c.addr), want.replace('\0', '').trim() === want ? want : want.trimEnd(), reply);
    assert.ok(c.got[0].subarray(0, 10).toString() === 'zINSTREAM\0', 'speaks INSTREAM');
    assert.ok(c.got[0].includes(Buffer.from('hello scanner')));
    await c.close();
  }
  // nothing listening
  const dead = net.createServer(); await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const port = dead.address().port; await new Promise((r) => dead.close(r));
  assert.match(await clamScan(f, `127.0.0.1:${port}`), /^error: /);
  // a missing file
  const c = await fakeClamd('x');
  assert.match(await clamScan(path.join(dir, 'missing'), c.addr), /^error: .*ENOENT/);
  await c.close();
});

test('storeFiles keeps files by hash, records them, and keeps one copy of the same content', async () => {
  const { db, S } = await coreApp({ config: { dataDir: dir } });
  try {
    const up = async (name, data) => { const p = path.join(dir, `up-${Math.random()}`); await writeFile(p, data); return { name, mime: 'text/plain', size: Buffer.byteLength(data), sha256: sha(data), tmp: p }; };
    const a = await up('a.txt', 'same content');
    const b = await up('b.txt', 'same content');
    const { kept, problems } = await storeFiles(S, [a, b], null);
    assert.deepEqual(problems, []);
    assert.deepEqual(kept.map((k) => k.name), ['a.txt', 'b.txt']);
    const rel = `${sha('same content').slice(0, 2)}/${sha('same content')}`;
    assert.equal(await readFile(path.join(dir, 'files', rel), 'utf8'), 'same content');
    assert.equal(existsSync(a.tmp), false);
    assert.equal(existsSync(b.tmp), false, 'the duplicate temp file is removed');
    const row = await db.get('SELECT * FROM files WHERE id = ?', [kept[0].id]);
    assert.equal(row.path, rel);
    assert.equal(row.scan, 'not_scanned');
  } finally { await db.close(); }
});

test('storeFiles with a scanner: infected files are refused; scanner errors refuse only when set to', async () => {
  const { db, S } = await coreApp({ config: { dataDir: dir } });
  try {
    const up = async (name, data) => { const p = path.join(dir, `up-${Math.random()}`); await writeFile(p, data); return { name, mime: 'text/plain', size: data.length, sha256: sha(data), tmp: p }; };
    const bad = await fakeClamd('stream: Eicar FOUND\0');
    await S.settings.set('files.clamd', bad.addr);
    const v = await up('v.txt', 'virus');
    let r = await storeFiles(S, [v], 1);
    assert.deepEqual(r.kept, []);
    assert.equal(r.problems[0], 'v.txt: refused, the virus scan found Eicar.');
    assert.equal(existsSync(v.tmp), false);
    await bad.close();

    const good = await fakeClamd('stream: OK\0');
    await S.settings.set('files.clamd', good.addr);
    r = await storeFiles(S, [await up('g.txt', 'good')], 1);
    assert.equal((await db.get('SELECT scan FROM files WHERE id = ?', [r.kept[0].id])).scan, 'clean');
    await good.close();

    const err = await fakeClamd('stream: oops ERROR\0');
    await S.settings.set('files.clamd', err.addr);
    r = await storeFiles(S, [await up('e1.txt', 'e1')], 1);
    assert.equal(r.kept.length, 1, 'kept while refuse_unscanned is off');
    assert.equal((await db.get('SELECT scan FROM files WHERE id = ?', [r.kept[0].id])).scan, 'error: stream: oops ');
    await S.settings.set('files.refuse_unscanned', true);
    r = await storeFiles(S, [await up('e2.txt', 'e2')], 1);
    assert.deepEqual(r.kept, []);
    assert.equal(r.problems[0], 'e2.txt: refused, the virus scan is not working.');
    await err.close();
  } finally { await db.close(); }
});

/** A response-like stream that records headers and body. */
function fakeRes() {
  const res = new PassThrough();
  res.headers = {};
  res.set = (h) => Object.assign(res.headers, h);
  res.body = new Promise((ok) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => ok(Buffer.concat(c).toString())); });
  return res;
}

test('sendFile sends a download with safe headers; images may show, everything else is octet-stream', async () => {
  const S = { config: { dataDir: dir } };
  const rel = 'zz/sendme';
  await (await import('node:fs/promises')).mkdir(path.join(dir, 'files', 'zz'), { recursive: true });
  await writeFile(path.join(dir, 'files', rel), 'payload');
  const res = fakeRes();
  sendFile(res, S, { name: 'Résumé "final".html', mime: 'text/html', size: 7, path: rel });
  assert.equal(await res.body, 'payload');
  assert.equal(res.headers['Content-Type'], 'application/octet-stream');
  assert.equal(res.headers['Content-Disposition'], `attachment; filename="R_sum_ _final_.html"; filename*=UTF-8''${encodeURIComponent('Résumé "final".html')}`);
  assert.equal(res.headers['Content-Security-Policy'], "default-src 'none'; sandbox");
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  const img = fakeRes();
  sendFile(img, S, { name: 'a.png', mime: 'image/png', size: 7, path: rel });
  await img.body;
  assert.equal(img.headers['Content-Type'], 'image/png');
  // a missing file ends the response
  const gone = fakeRes();
  let destroyed = false; gone.destroy = () => { destroyed = true; gone.end(); };
  sendFile(gone, S, { name: 'x', mime: 'text/plain', size: 1, path: 'no/such' });
  await gone.body;
  assert.equal(destroyed, true);
});
