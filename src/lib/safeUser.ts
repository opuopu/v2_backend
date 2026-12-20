import { Prisma } from '../../generated/prisma/client';

// The only user shape allowed in API responses (A-18). Email, password hash and
// everything else stay on the server. Build user output only through these two exports.

const unitFields = { name: true, type: true } as const;

export const safeUserSelect = {
  id: true,
  employeeId: true,
  fullName: true,
  designation: { select: { name: true } },
  memberships: {
    select: {
      unit: {
        select: {
          ...unitFields,
          parent: {
            select: {
              ...unitFields,
              parent: { select: { ...unitFields, parent: { select: unitFields } } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.UserSelect;

export type SafeUserRow = Prisma.UserGetPayload<{ select: typeof safeUserSelect }>;

export type SafeUser = {
  id: string;
  name: string;
  employeeId: string;
  designation: string | null;
  teamName: string | null;
  /** The service lines of the person's units, by name: an Operation Manager has no team, only this. */
  serviceLineName: string | null;
  departmentName: string | null;
};

type UnitNode = { name: string; type: string; parent?: UnitNode | null };

const findDepartment = (unit: UnitNode | null | undefined): string | null => {
  let current = unit;
  while (current) {
    if (current.type === 'DEPARTMENT') return current.name;
    current = current.parent;
  }
  return null;
};

const findLine = (unit: UnitNode | null | undefined): string | null => {
  let current = unit;
  while (current) {
    if (current.type === 'SERVICE_LINE') return current.name;
    current = current.parent;
  }
  return null;
};

export const toSafeUser = (row: SafeUserRow): SafeUser => {
  const units: UnitNode[] = (row.memberships ?? []).map((m) => m.unit as UnitNode);
  const team = units.find((u) => u.type === 'TEAM') ?? null;
  const departmentName =
    findDepartment(team) ??
    units.map(findDepartment).find((name): name is string => name !== null) ??
    null;

  const lines = [...new Set(units.map(findLine).filter((name): name is string => name !== null))].sort((a, b) => a.localeCompare(b));

  // Each field is copied by name, so extra properties on the input never reach the output.
  return {
    id: String(row.id),
    name: String(row.fullName),
    employeeId: String(row.employeeId),
    designation: row.designation?.name ?? null,
    teamName: team?.name ?? null,
    serviceLineName: lines.join(', ') || null,
    departmentName,
  };
};
