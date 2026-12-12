// The parts of the support portal. Order does not matter: the app orders them by what each depends on.
// Optional parts can be switched off under Setup > Parts; the others are the base.
import { accountsModule, onVerified } from './accounts.mjs';
import { geoModule } from './geo.mjs';
import { orgsModule } from './orgs.mjs';
import { teamsModule } from './teams.mjs';
import { ticketsModule } from './tickets.mjs';
import { slaModule } from './sla.mjs';
import { routingModule } from './routing.mjs';
import { escalationModule } from './escalation.mjs';
import { notifyModule } from './notify.mjs';
import { inboundModule } from './inbound.mjs';
import { macrosModule } from './macros.mjs';
import { knowledgeModule } from './knowledge.mjs';
import { csatModule } from './csat.mjs';
import { reportsModule } from './reports.mjs';
import { apiModule } from './api.mjs';
import { privacyModule } from './privacy.mjs';
import { helpModule } from './help.mjs';
import { adminModule } from '@ooa-portals/portal-core/modules/admin.mjs';
import { createSsoModule } from '@ooa-portals/portal-core/modules/sso.mjs';
import { accessModule } from '@ooa-portals/portal-core/modules/access.mjs';

// Single sign-on first: when it is on, its routes answer /signin and the password pages before accounts does.
// A person new to support waits until an administrator places them in an organisation (or joins by e-mail domain).
const ssoModule = createSsoModule({ status: 'pending', audience: 'partner', roles: [], onNewPerson: onVerified });

export const modules = [
  ssoModule, accountsModule, geoModule, orgsModule, teamsModule, ticketsModule, routingModule, slaModule, escalationModule, notifyModule, inboundModule,
  macrosModule, knowledgeModule, csatModule, reportsModule, apiModule, privacyModule, helpModule, adminModule, accessModule,
];
