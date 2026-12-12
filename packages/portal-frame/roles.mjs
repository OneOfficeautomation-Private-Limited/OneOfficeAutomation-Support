// The role list every portal shares (list item 30, answered 12 Dec 2026). A portal's own roles (its role templates)
// each say which of these they are (`shared`), so "Who has access" reads the same on every portal, and .com's Admin
// screen can show one permission table per portal in the same order. A portal may add its own extra roles; they show
// under the shared role they name, or under "Portal's own role" when they name none.

export const SHARED_ROLES = [
  { code: 'viewer', label: 'Viewer', what: 'Reads what is shared with their company. Changes nothing.' },
  { code: 'member', label: 'Member', what: 'Uses the portal for their own work: raises and follows their own records.' },
  { code: 'customer_admin', label: 'Customer admin', what: 'Everything of their own company, and who in it has access.' },
  { code: 'partner_admin', label: 'Partner admin', what: 'Their partner company and the customers under it.' },
  { code: 'staff', label: 'Staff', what: 'OneOfficeAutomation employees: every company, signed in with two steps.' },
  { code: 'portal_admin', label: 'Portal admin', what: 'Settings, roles and people of this portal. Staff only.' },
];
export const OWN_ROLE = { code: '', label: "Portal's own role", what: 'A role only this portal has.' };

/** The shared role a portal role belongs to: its own `shared`, else by its code (admin -> Portal admin, member -> Member). */
export function sharedRoleOf(role) {
  const code = role?.shared ?? ({ admin: 'portal_admin', member: 'member', viewer: 'viewer', staff: 'staff' })[role?.code] ?? '';
  return SHARED_ROLES.find((r) => r.code === code) ?? OWN_ROLE;
}
