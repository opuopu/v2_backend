/** The one way a profile name is compared: lower case, trimmed, repeated spaces collapsed (ADR 0036). */
export const normaliseProfileName = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();
