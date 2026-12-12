// The permission table kept in the repository (permissions.json): the built-in roles, their shared role and every
// permission with its reach. It must match what the code defines; after changing roles or permissions run
// `npm run permissions` (writes the file) and commit it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { orderModules } from '@ooa-portals/portal-core/app.mjs';
import { coreModule } from '@ooa-portals/portal-core/kernel.mjs';
import { definePermissions, defineRole } from '@ooa-portals/portal-core/rbac.mjs';
import { permissionTable } from '@ooa-portals/portal-core/modules/access.mjs';
import { modules } from '../src/modules/index.mjs';

const FILE = new URL('../permissions.json', import.meta.url);

test('permissions.json matches the roles and permissions in the code', () => {
  // what createApp does with the modules' roles and permissions, without a database (CI runs this file on MySQL too)
  for (const m of orderModules([coreModule, ...modules])) {
    definePermissions(m.permissions ?? []);
    for (const r of m.roles ?? []) defineRole(r);
  }
  const now = `${JSON.stringify(permissionTable(), null, 2)}\n`;
  if (process.env.PERMISSIONS_WRITE === '1') writeFileSync(FILE, now);
  assert.ok(existsSync(FILE), 'permissions.json is missing: run npm run permissions');
  assert.equal(readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n'), now, 'permissions.json is out of date: run npm run permissions and commit it');
});
