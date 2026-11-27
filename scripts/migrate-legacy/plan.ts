import type {
  LegacyData,
  LegacyPermission,
  Plan,
  PlanOptions,
  PlannedMembership,
  PlannedPermission,
  PlannedUnit,
  PlannedUser,
  Position,
  ReviewItem,
  ToolPermission,
} from './types';

const BCRYPT = /^\$2[aby]\$\d{2}\$.{53}$/;

export const mapStatus = (s: string): PlannedUser['accountStatus'] | null =>
  s === 'PENDING' ? 'INVITED' : s === 'ACTIVE' ? 'ACTIVE' : s === 'DEACTIVE' ? 'BLOCKED' : null;

export const mapPosition = (r: string): Position => (r === 'Leader' ? 'HEAD' : r === 'Coleader' ? 'DEPUTY' : 'MEMBER');

/** One permission row gives one grant per true flag, and only the flags of the tool it names. */
export const mapPermissions = (p: LegacyPermission): ToolPermission[] => {
  const out: ToolPermission[] = [];
  if (p.name === 'UPDATE_SHEET') {
    if (p.isMessageCreateAllowed) out.push('UPDATE_SHEET_CREATE');
    if (p.isMessageTLCheckAllowed) out.push('UPDATE_SHEET_TL_CHECK');
    if (p.isMessageDoneByAllowed) out.push('UPDATE_SHEET_DONE');
  } else if (p.name === 'ISSUE_SHEET') {
    if (p.isIssueCreateAllowed) out.push('ISSUE_CREATE');
    if (p.isIssueUpdatAllowed) out.push('ISSUE_UPDATE');
  }
  return out;
};

const deptKey = (name: string | undefined): string | null =>
  name === 'Sales' ? 'dept:SALES' : name === 'Operation' ? 'dept:OPERATION' : null;

/** Turns what MongoDB holds into rows to write. Pure: no database, no logging of secrets. */
export const buildPlan = (data: LegacyData, options: PlanOptions = {}): Plan => {
  const warnings: string[] = [];
  const adminReview: ReviewItem[] = [];

  // ── Designations: one company list, same names (any case) merged ──
  const desByName = new Map<string, { name: string; legacyId: string; mergedLegacyIds: string[] }>();
  const desIdToName = new Map<string, string>();
  for (const d of data.designations) {
    const name = d.name.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const found = desByName.get(key);
    if (found) found.mergedLegacyIds.push(d._id);
    else desByName.set(key, { name, legacyId: d._id, mergedLegacyIds: [] });
    desIdToName.set(d._id, desByName.get(key)!.name);
  }

  // ── Org units ──
  const deptNameById = new Map(data.departments.map((d) => [d._id, d.name]));
  const units: PlannedUnit[] = [];
  const unitKeys = new Set<string>();
  const skippedDepartments = new Set<string>();
  for (const d of data.departments) if (!deptKey(d.name)) skippedDepartments.add(d._id);
  if (skippedDepartments.size > 0) {
    warnings.push(`${skippedDepartments.size} department(s) other than Sales and Operation were not copied.`);
  }

  for (const s of data.services) {
    const parent = deptKey(s.departmentId ? deptNameById.get(s.departmentId) : undefined) ?? 'dept:OPERATION';
    if (parent !== 'dept:OPERATION') warnings.push(`Service line "${s.name}" sits under Sales, not Operation. Check it.`);
    units.push({ key: `svc:${s._id}`, legacyId: s._id, name: s.name.trim(), type: 'SERVICE_LINE', parent });
    unitKeys.add(`svc:${s._id}`);
  }
  for (const t of data.teams) {
    let parent: string | null = null;
    if (t.serviceId && unitKeys.has(`svc:${t.serviceId}`)) parent = `svc:${t.serviceId}`;
    else if (t.departmentId) parent = deptKey(deptNameById.get(t.departmentId));
    if (!parent) {
      warnings.push(`Team "${t.name}" has no service line or Sales or Operation department. It was not copied.`);
      continue;
    }
    units.push({ key: `team:${t._id}`, legacyId: t._id, name: t.name.trim(), type: 'TEAM', parent });
    unitKeys.add(`team:${t._id}`);
  }
  const seenSiblings = new Set<string>();
  const uniqueUnits = units.filter((u) => {
    const k = `${u.parent}|${u.name.toLowerCase()}`;
    if (seenSiblings.has(k)) {
      warnings.push(`Two units named "${u.name}" under the same parent. The second was not copied.`);
      unitKeys.delete(u.key);
      return false;
    }
    seenSiblings.add(k);
    return true;
  });

  // ── Users ──
  const users: PlannedUser[] = [];
  const keptUserIds = new Set<string>();
  const seenEmails = new Set<string>();
  const seenEmployeeIds = new Set<string>();
  const adminMode = options.admins ?? 'review';
  let badHashes = 0;
  for (const u of data.users) {
    const info = { legacyId: u._id, employeeId: u.employeeId, fullName: u.fullName, email: u.email.trim().toLowerCase() };
    if (u.role === 'ADMIN' && adminMode === 'review') {
      adminReview.push({ ...info, reason: 'ADMIN is retired. Decide: department Head, Viewer, or leave out.' });
      continue;
    }
    const status = mapStatus(u.accountStatus);
    if (!status) {
      warnings.push(`User ${u.employeeId} has an unknown status "${u.accountStatus}". Not copied.`);
      continue;
    }
    if (seenEmails.has(info.email) || seenEmployeeIds.has(u.employeeId)) {
      warnings.push(`User ${u.employeeId} repeats an email or employee ID already copied. Not copied.`);
      continue;
    }
    seenEmails.add(info.email);
    seenEmployeeIds.add(u.employeeId);
    const hash = u.passwordHash && BCRYPT.test(u.passwordHash) ? u.passwordHash : null;
    if (u.passwordHash && !hash) badHashes += 1;
    users.push({
      legacyId: u._id,
      employeeId: u.employeeId,
      fullName: u.fullName.trim(),
      email: info.email,
      // An invited person sets a password when they accept, so no hash is carried for them.
      passwordHash: status === 'INVITED' ? null : hash,
      emailVerified: u.emailVerified,
      systemRole: u.role === 'SUPER_ADMIN' ? 'SUPER_ADMIN' : u.role === 'ADMIN' ? 'VIEWER' : 'USER',
      accountStatus: status,
      designationName: u.designationId ? (desIdToName.get(u.designationId) ?? null) : null,
    });
    keptUserIds.add(u._id);
  }
  if (badHashes > 0) warnings.push(`${badHashes} user(s) had a password hash in an unknown format. They must reset their password.`);
  if (adminReview.length > 0) warnings.push(`${adminReview.length} ADMIN user(s) were left out for a manual decision.`);

  // ── Memberships ──
  const memberships: PlannedMembership[] = [];
  const have = new Set<string>();
  const headOf = new Set<string>(); // units that already have a HEAD (one allowed per unit)
  const add = (userLegacyId: string, unitKey: string, wanted: Position) => {
    const id = `${userLegacyId}|${unitKey}`;
    if (have.has(id)) {
      // The same person twice in a unit: keep the higher position.
      const existing = memberships.find((m) => m.userLegacyId === userLegacyId && m.unitKey === unitKey)!;
      if (wanted === 'HEAD' && existing.position !== 'HEAD' && !headOf.has(unitKey)) {
        existing.position = 'HEAD';
        headOf.add(unitKey);
      }
      return;
    }
    let position = wanted;
    if (position === 'HEAD') {
      if (headOf.has(unitKey)) {
        position = 'DEPUTY';
        warnings.push(`Unit ${unitKey} had more than one leader. The extra one became Deputy.`);
      } else headOf.add(unitKey);
    }
    have.add(id);
    memberships.push({ userLegacyId, unitKey, position });
  };

  // Service managers first, so they get the HEAD of their line.
  for (const s of data.services) {
    if (s.serviceManagerId && keptUserIds.has(s.serviceManagerId) && unitKeys.has(`svc:${s._id}`)) {
      add(s.serviceManagerId, `svc:${s._id}`, 'HEAD');
    }
  }
  const inTeam = new Set<string>();
  for (const ut of data.userTeams) {
    if (!keptUserIds.has(ut.userId) || !unitKeys.has(`team:${ut.teamId}`)) continue;
    inTeam.add(ut.userId);
    add(ut.userId, `team:${ut.teamId}`, mapPosition(ut.responsibility));
  }
  // People with no team still need a place in the tree, or they would see nothing.
  let placed = 0;
  let unplaced = 0;
  for (const u of data.users) {
    if (!keptUserIds.has(u._id) || u.role === 'SUPER_ADMIN') continue;
    if (inTeam.has(u._id) || memberships.some((m) => m.userLegacyId === u._id)) continue;
    const line = u.serviceId && unitKeys.has(`svc:${u.serviceId}`) ? `svc:${u.serviceId}` : null;
    const dept = u.departmentId ? deptKey(deptNameById.get(u.departmentId)) : null;
    const target = line ?? dept;
    if (target) {
      add(u._id, target, 'MEMBER');
      placed += 1;
    } else unplaced += 1;
  }
  if (placed > 0) warnings.push(`${placed} user(s) had no team and were placed in their service line or department.`);
  if (unplaced > 0) warnings.push(`${unplaced} user(s) have no team, line or department. They have no membership.`);

  // ── Tool permissions ──
  const permissions: PlannedPermission[] = [];
  const grant = new Set<string>();
  for (const p of data.permissions) {
    if (!p.userId || !keptUserIds.has(p.userId)) continue;
    for (const permission of mapPermissions(p)) {
      const k = `${p.userId}|${permission}`;
      if (grant.has(k)) continue;
      grant.add(k);
      permissions.push({ userLegacyId: p.userId, permission });
    }
  }

  // ── Profiles ──
  const profileByName = new Map<string, { legacyId: string; name: string }>();
  for (const p of data.profiles) {
    const key = p.name.trim().toLowerCase();
    if (!profileByName.has(key)) profileByName.set(key, { legacyId: p._id, name: p.name.trim() });
  }
  const profiles = [...profileByName.values()];
  if (profiles.length !== data.profiles.length) warnings.push('Some profiles shared a name (ignoring case). Only the first was copied.');

  return {
    designations: [...desByName.values()],
    units: uniqueUnits,
    users,
    memberships,
    permissions,
    profiles,
    adminReview,
    warnings,
  };
};
