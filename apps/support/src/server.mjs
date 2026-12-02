// Starts the support portal: database, parts, web server on 127.0.0.1 (nginx in front), background jobs.
import { mkdir } from 'node:fs/promises';
import { createDb } from '@ooa-portals/portal-core/db.mjs';
import { createApp } from '@ooa-portals/portal-core/app.mjs';
import { configFromEnv } from './config.mjs';
import { modules } from './modules/index.mjs';

const config = configFromEnv();
await mkdir(config.dataDir, { recursive: true });
const db = await createDb(config.db);
const { app, startJobs, stopJobs } = await createApp({ db, config, modules });
const server = app.listen(config.port, config.host, () => {
  console.log(`support portal on http://${config.host}:${config.port} (${config.db.dialect}), public address ${config.baseUrl}`);
  if (config.setupToken) console.log('Setup token is set: the first administrator can be created at /setup.');
});
startJobs();

const stop = async (sig) => {
  console.log(`${sig}: stopping`);
  stopJobs();
  server.close(async () => { await db.close(); process.exit(0); });
  setTimeout(() => process.exit(1), 10000).unref();
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
