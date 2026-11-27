/** One spelling for a Delivered By text: trimmed, single spaces, lower case. The sync and the mapping list both use it. */
export const normaliseAliasText = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();
