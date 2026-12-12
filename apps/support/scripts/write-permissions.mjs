// npm run permissions: writes permissions.json from the code (the test in test/permissions.test.mjs, with writing on).
import { spawnSync } from 'node:child_process';
const r = spawnSync(process.execPath, ['--test', 'test/permissions.test.mjs'], { stdio: 'inherit', env: { ...process.env, PERMISSIONS_WRITE: '1' } });
process.exit(r.status ?? 1);
