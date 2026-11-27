import { ancestorsOf } from '../authz/rules';
import type { Actor, OrgTree } from '../authz/types';

/** The caller's team, and the service line that team sits in (or a line they belong to directly). */
export const homeUnits = (actor: Actor, tree: OrgTree): { teamId: string | null; serviceLineId: string | null } => {
  const units = actor.memberships.map((m) => tree.get(m.unitId)).filter((u) => !!u);
  const team = units.find((u) => u!.type === 'TEAM') ?? null;
  const line =
    (team ? ancestorsOf(tree, team.id).find((u) => u.type === 'SERVICE_LINE') : null) ??
    units.find((u) => u!.type === 'SERVICE_LINE') ??
    null;
  return { teamId: team?.id ?? null, serviceLineId: line?.id ?? null };
};
