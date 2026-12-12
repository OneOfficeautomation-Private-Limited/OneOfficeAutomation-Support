// Settings from the environment (on the server: /srv/portals/support/shared/support.env, read with node --env-file).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ssoConfigFromEnv } from '@ooa-portals/portal-core/modules/sso.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export function configFromEnv(env = process.env) {
  const baseUrl = (env.SUPPORT_BASE_URL ?? 'http://localhost:3101').replace(/\/$/, '');
  const oauth = {};
  if (env.GOOGLE_CLIENT_ID) oauth.google = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
  if (env.GITHUB_CLIENT_ID) oauth.github = { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET };
  const sso = ssoConfigFromEnv(env, 'support');
  return {
    site: {
      id: 'support', name: 'ONEOFFICEAUTOMATION support', label: 'Support', cookie: 'ooa_support',
      // signed out: Register, Customer or partner sign in, Employee sign in. Support is open to anyone with a .com
      // account (SSO_OPEN=on), so all three show; only with single sign-on on (without it: the one Sign in button)
      ...(sso?.enabled ? { signIn: ['register', 'customer', 'employee'] } : {}),
      // the few words beside the sign-in form
      pitch: {
        title: 'Support for partners and customers',
        text: 'Raise tickets, follow every answer and reach the right team in your region.',
        points: ['Response targets by plan and priority', 'Teams in India, the United States and Europe', 'Answers by e-mail or here, in one conversation'],
        shot: 'runs.png', alt: 'The Runs page of One CommandCenter, with sample data',
      },
    },
    publicDir: path.join(here, '../public'),
    port: Number(env.SUPPORT_PORT ?? 3101),
    host: env.SUPPORT_HOST ?? '127.0.0.1',
    baseUrl,
    secureCookies: baseUrl.startsWith('https://'),
    dataDir: path.resolve(env.SUPPORT_DATA_DIR ?? path.join(here, '../data')),
    db: env.DB_DIALECT === 'mysql'
      ? { dialect: 'mysql', host: env.DB_HOST ?? '127.0.0.1', port: Number(env.DB_PORT ?? 3306), user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME ?? 'ooa_support' }
      : { dialect: 'sqlite', file: env.SQLITE_FILE ?? path.resolve(env.SUPPORT_DATA_DIR ?? path.join(here, '../data'), 'support.sqlite') },
    smtpUrl: env.SMTP_URL || null,
    mailFrom: env.MAIL_FROM ?? 'ONEOFFICEAUTOMATION support <support@oneofficeautomation.com>',
    setupToken: env.SUPPORT_SETUP_TOKEN && env.SUPPORT_SETUP_TOKEN.length >= 24 ? env.SUPPORT_SETUP_TOKEN : null,
    oauth,
    // single sign-on with oneofficeautomation.com (SSO=on and the SSO_* values; see packages/portal-core/docs/SSO.md)
    sso,
    inbound: env.IMAP_HOST ? { host: env.IMAP_HOST, port: Number(env.IMAP_PORT ?? 993), user: env.IMAP_USER, password: env.IMAP_PASSWORD, address: env.INBOUND_ADDRESS ?? env.IMAP_USER, mailbox: env.IMAP_MAILBOX ?? 'INBOX' } : null,
    docsUrl: (env.DOCS_URL ?? 'https://docs.oneofficeautomation.com').replace(/\/$/, ''),
    // links to the documentation site (help centre topics and search, article suggestions): off, because no portal
    // links to another one (12 Dec 2026); DOCS_LINKS=on brings them back
    docsLinks: env.DOCS_LINKS === 'on',
    allowHttpWebhooks: env.ALLOW_HTTP_WEBHOOKS === '1',
  };
}
