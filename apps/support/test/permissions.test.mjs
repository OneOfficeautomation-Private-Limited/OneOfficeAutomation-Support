// The permission table kept in the repository (permissions.json): the built-in roles, their shared role and every
// permission with its reach. It must match what the code defines; after changing roles or permissions run
// `npm run permissions` (writes the file) and commit it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDb } from '@ooa-portals/portal-core/db.mjs';
import { createApp } from '@ooa-portals/portal-core/app.mjs';
import { permissionTable } from '@ooa-portals/portal-core/modules/access.mjs';
import { modules } from '../src/modules/index.mjs';

const FILE = new URL('../permissions.json', import.meta.url);
const quiet = { info() {}, warn() {}, error() {} };

test('permissions.json matches the roles and permissions in the code', async () => {
  // the modules define their roles and permissions when the app is made (an empty database in memory is enough)
  const dir = await mkdtemp(path.join(tmpdir(), 'ooa-perm-'));
  const db = await createDb({ dialect: 'sqlite' });
  try {
    await createApp({ db, config: { site: { id: 'support', name: 'test', cookie: 'ooa_test' }, baseUrl: 'http://127.0.0.1:1', dataDir: dir }, modules, log: quiet });
    const now = `${JSON.stringify(permissionTable(), null, 2)}\n`;
    if (process.env.PERMISSIONS_WRITE === '1') writeFileSync(FILE, now);
    assert.ok(existsSync(FILE), 'permissions.json is missing: run npm run permissions');
    assert.equal(readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n'), now, 'permissions.json is out of date: run npm run permissions and commit it');
  } finally { await db.close(); await rm(dir, { recursive: true, force: true }); }
});
