// Finds the KAM sheet columns by header name, so moved, added or removed columns do not break the sync.

// ADR 0035: only the two columns that make the project key are required.
export const REQUIRED_HEADERS = {
  profileName: 'Profile Name',
  clientUserId: 'Client User ID',
} as const;

export const OPTIONAL_HEADERS = {
  orderNumber: 'Order Number',
  employeeId: 'E. ID',
  deliveredBy: 'Delivered By',
  status: 'Order status',
  orderDate: 'Incoming Date',
  totalValue: 'Total Project Value',
  employeeName: 'Employee Name',
  orderLink: 'Order Link',
  instructionUrl: 'Instruction Sheet',
  category: 'Category',
  value: 'Delivered Amount',
  deadline: 'Deli_Last_Time',
  salesTeam: 'Sales Department',
} as const;

// Other spellings of the employee ID header that the sheet owners have used or may use.
const EMPLOYEE_ID_ALIASES = ['e. id', 'e.id', 'e id', 'eid', 'emp id', 'employee id', 'employee_id'];

export type RequiredColumn = keyof typeof REQUIRED_HEADERS;
export type OptionalColumn = keyof typeof OPTIONAL_HEADERS;

export type ColumnMap = {
  required: Record<RequiredColumn, number>;
  optional: Partial<Record<OptionalColumn, number>>;
};

export type HeaderResult = { ok: true; columns: ColumnMap } | { ok: false; missing: string[] };

const normalise = (text: unknown): string =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Maps each wanted header to its column index. When a header appears twice, the first one wins. */
export const findHeaders = (headerRow: readonly unknown[]): HeaderResult => {
  const index = new Map<string, number>();
  headerRow.forEach((cell, i) => {
    const key = normalise(cell);
    if (key && !index.has(key)) index.set(key, i);
  });

  // The November sheet has the employee ID in the first column with no header at all, right before
  // "Employee Name". Accept that layout so the sync works until the header is added.
  const employeeIdAt = (): number | undefined => {
    for (const alias of EMPLOYEE_ID_ALIASES) {
      const at = index.get(alias);
      if (at !== undefined) return at;
    }
    const nameAt = index.get('employee name');
    return nameAt !== undefined && nameAt > 0 && normalise(headerRow[nameAt - 1]) === '' ? nameAt - 1 : undefined;
  };

  const missing: string[] = [];
  const required = {} as Record<RequiredColumn, number>;
  for (const [key, header] of Object.entries(REQUIRED_HEADERS) as [RequiredColumn, string][]) {
    const at = index.get(normalise(header));
    if (at === undefined) missing.push(header);
    else required[key] = at;
  }
  if (missing.length > 0) return { ok: false, missing };

  const optional: Partial<Record<OptionalColumn, number>> = {};
  for (const [key, header] of Object.entries(OPTIONAL_HEADERS) as [OptionalColumn, string][]) {
    const at = key === 'employeeId' ? employeeIdAt() : index.get(normalise(header));
    if (at !== undefined) optional[key] = at;
  }
  return { ok: true, columns: { required, optional } };
};
