/** Whether a text is a web address, so a screen may draw it as a link. */
export const isWebUrl = (text: string | null | undefined): boolean => /^https?:\/\/\S+$/i.test((text ?? '').trim());

/** A stored link gives way to a newer one when it is empty, or when it is only words and the newer one is a real address. */
export const betterLink = (stored: string | null | undefined, next: string | null | undefined): boolean => !!next && (!stored || (!isWebUrl(stored) && isWebUrl(next)));
