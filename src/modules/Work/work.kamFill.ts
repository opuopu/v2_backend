import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { queueFanout } from '../Notification/notification.fanout';
import { applyUpdate, loadLookups, loadProfiles, newProjectNotice, shownProfile } from '../Sync/kam.create';
import { planSync, type ExistingProject } from '../Sync/kam.plan';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { canKamFill, workScope } from './work.access';
import { groupsOf, readCurrentTab } from './work.kamImport';
import { projectNotice } from './work.notify';
import { loadProject, sidesOf } from './work.service';

// ADR 0058 §3: "Sync from KAM" inside a project fills only fields that are empty in the portal, mainly the
// Operation team. It never overwrites a value, never changes the status and never creates anything.

export const FILL_NOTHING = 'Nothing new in the KAM sheet yet.';
export const FILL_ROW_GONE = "This project's row is not in this month's KAM sheet.";

const LABEL: Record<string, string> = {
  orderNumber: 'Order Number',
  salesPersonId: 'Sales person',
  salesEmployeeId: 'E. ID',
  salesTeamText: 'Sales Department',
  orderDate: 'Incoming Date',
  profileId: 'Profile',
  orderLink: 'Order Link',
  instructionUrl: 'Instruction Sheet',
  category: 'Category',
  deliveredBy: 'Delivered By',
  valueCents: 'Delivered Amount',
  deadlineAt: 'Deli_Last_Time',
  totalValueCents: 'Total Project Value',
};

export type FillResult = { filled: string[]; message: string };

export const kamFill = async (actor: Actor, tree: OrgTree, projectId: string): Promise<FillResult> => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  if (!canKamFill(actor, scope, sidesOf(p))) throw new AppError(403, 'You are not allowed to sync this project from KAM');

  const tab = await readCurrentTab();
  const lookups = await loadLookups();
  const now = new Date();

  const out = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
      const project = await tx.project.findUniqueOrThrow({ where: { id: projectId } });
      const profiles = await loadProfiles(tx);
      const lookupsNow = { ...lookups, profiles: profiles.byKey };
      if (groupsOf(tab, lookupsNow, (r) => r.projectKey === project.projectKey).length === 0) return { gone: true as const };
      // Only this project is "existing", and the status never follows here.
      const existing = new Map<string, ExistingProject>([[project.projectKey, project]]);
      const plan = planSync(tab.rows, tab.headers, lookupsNow, existing, { statusFollows: false });
      const u = plan.updates.find((x) => x.existing.id === projectId);
      if (!u) return { gone: false as const, filled: [] as string[], labels: [] as string[], teamId: null, publish: null };
      const res = await applyUpdate(tx, { ...u, status: null }, now, shownProfile(profiles));
      const labels = res.filled.map((k) => (k === 'teamId' ? `Operation team (${res.teamName ?? ''})` : (LABEL[k] ?? k)));
      const publish = res.teamFilled ? (await projectNotice(tx, tree, projectId, newProjectNotice(res.teamFilled, res.name), now)).publish : null;
      return { gone: false as const, filled: res.filled, labels, teamId: res.teamFilled, publish };
    },
    { timeout: 60_000, maxWait: 60_000 },
  );

  if (out.gone) return { filled: [], message: FILL_ROW_GONE };
  if (out.filled.length === 0) return { filled: [], message: FILL_NOTHING };
  if (out.publish) await out.publish();
  if (out.teamId) {
    await syncProjectGroupSafely(projectId);
    const members = await prisma.membership.findMany({ where: { unitId: out.teamId }, select: { userId: true } });
    await queueFanout({ userIds: members.map((m) => m.userId), event: { type: 'projects_changed', teamId: out.teamId } });
  }
  // The team first: it is what the button is mostly for.
  const labels = [...out.labels].sort((a, b) => Number(b.startsWith('Operation team')) - Number(a.startsWith('Operation team')));
  return { filled: out.filled, message: `Filled from the KAM sheet: ${labels.join(', ')}.` };
};
