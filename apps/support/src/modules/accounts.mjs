// Accounts of the support portal: the shared accounts module with approval by an administrator, partner or customer
// sign-up, joining an organisation by e-mail domain, and the support roles that manage people.
import { html, field, select } from '@ooa-portals/portal-core/html.mjs';
import { createAccountsModule, grantRoles, notifyApprovers } from '@ooa-portals/portal-core/modules/accounts.mjs';

/** After the e-mail check: join the organisation of the e-mail domain when allowed, otherwise tell the approvers. */
export async function onVerified(S, u) {
  const db = S.db;
  if (await S.settings.get('accounts.auto_join_domain')) {
    const org = await db.get("SELECT * FROM organisations WHERE domain = ? AND status = 'active'", [u.email.split('@')[1]]);
    if (org) {
      await db.update('users', u.id, { org_id: org.id, status: 'active', audience: org.kind === 'customer' ? 'customer' : 'partner' });
      await grantRoles(db, u.id, [org.kind === 'customer' ? 'customer_user' : 'partner_user']);
      await S.audit(null, 'user.auto_join', 'user', u.id, { org: org.id });
      await S.mail.queue({ to: u.email, template: 'account.approved', locale: u.locale, vars: { name: u.name, org: org.name } });
      return;
    }
  }
  await notifyApprovers(S, u);
}

export const accountsModule = createAccountsModule({
  approval: true,
  audience: 'partner',
  askCompany: true,
  setupNext: 'Next: regions, plans and teams.',
  signupIntro: async (S) => `Partners of ONEOFFICEAUTOMATION ask for an account here. An administrator checks each request.${(await S.settings.get('accounts.customer_signup')) ? ' Customers may ask too.' : ' Customers get their account from their partner.'}`,
  signupExtra: async (S) => ((await S.settings.get('accounts.customer_signup'))
    ? field('Your company is', select('audience', [{ value: 'partner', label: 'A partner of ONEOFFICEAUTOMATION' }, { value: 'customer', label: 'A customer' }], 'partner'))
    : html``),
  signupAudience: async (S, body) => (body.audience === 'customer' && (await S.settings.get('accounts.customer_signup')) ? 'customer' : 'partner'),
  onVerified,
  settings: [
    { key: 'accounts.customer_signup', value: false, label: 'Customers may sign up themselves (otherwise their partner invites them)', group: 'Accounts', type: 'bool' },
    { key: 'accounts.auto_join_domain', value: false, label: 'Approve sign-ups at once when the e-mail domain matches an organisation', group: 'Accounts', type: 'bool' },
  ],
  extraRoles: [
    {
      code: 'support_manager', name: 'Support manager', audience: 'staff', shared: 'staff', description: 'Runs the support team: queues, targets, reports, approvals.',
      grants: { 'users.approve': 'all', 'users.manage': 'all', 'admin.lists': 'all', 'audit.view': 'all', 'mail.manage': 'all' },
    },
    { code: 'partner_admin', name: 'Partner administrator', audience: 'partner', shared: 'partner_admin', description: 'Manages the people of the partner and of its customers.', grants: { 'users.manage': 'partner' } },
    { code: 'auditor', grants: { 'audit.view': 'all' } },
  ],
});
