/** The key that makes two sheet rows the same project (ADR 0035). */
export const projectKeyOf = (clientUserId: string, profileName: string): string =>
  `${clientUserId.trim().toLowerCase()}|${profileName.trim().toLowerCase()}`;

/** Whole dollars with thousand separators, or a dash when the amount is not known. */
export const formatAmount = (cents: bigint | number | null | undefined): string => {
  if (cents === null || cents === undefined) return '$ —';
  const dollars = BigInt(cents) / BigInt(100);
  return `$${dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
};

/** `<Client User ID> | <Profile> | $<Total Project Value>`. The one place a project title is built. */
export const projectName = (
  clientUserId: string,
  profileName: string,
  totalValueCents: bigint | number | null | undefined,
): string => `${clientUserId} | ${profileName} | ${formatAmount(totalValueCents)}`;
