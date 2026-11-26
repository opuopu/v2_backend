// Express JSON replacer: BigInt ids (for example audit_logs.id) are sent as strings.
export const jsonReplacer = (_key: string, value: unknown) =>
  typeof value === 'bigint' ? value.toString() : value;
