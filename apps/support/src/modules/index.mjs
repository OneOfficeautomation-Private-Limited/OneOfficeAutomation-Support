// The parts of the support portal. Order does not matter: the app orders them by what each depends on.
// Optional parts can be switched off under Setup > Parts; the others are the base.
import { accountsModule } from './accounts.mjs';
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

export const modules = [
  accountsModule, geoModule, orgsModule, teamsModule, ticketsModule, routingModule, slaModule, escalationModule, notifyModule, inboundModule,
  macrosModule, knowledgeModule, csatModule, reportsModule, apiModule, privacyModule, helpModule, adminModule,
];
