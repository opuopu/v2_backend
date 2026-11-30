import type { Actor, OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { workScope } from '../Work/work.access';
import { loadProject } from '../Work/work.service';

// ADR 0043: mute per project, per person. Muted: no toast, sound, browser notification or Web Push for that project;
// the rows, Activity and counts are unchanged. Each call reads or changes only the caller's own mutes.

export const listMutes = async (userId: string) => {
  const rows = await prisma.projectMute.findMany({ where: { userId }, orderBy: { createdAt: 'asc' }, select: { projectId: true } });
  return { projectIds: rows.map((r) => r.projectId) };
};

/** Mutes or unmutes a project the caller can see on My Work; any other project is 404, as on My Work. */
export const setMute = async (actor: Actor, tree: OrgTree, projectId: string, muted: boolean) => {
  await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  if (muted) {
    await prisma.projectMute.upsert({ where: { userId_projectId: { userId: actor.id, projectId } }, create: { userId: actor.id, projectId }, update: {} });
  } else {
    await prisma.projectMute.deleteMany({ where: { userId: actor.id, projectId } });
  }
  return { projectId, muted };
};
