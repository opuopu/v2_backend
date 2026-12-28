/**
 * A typed search as people write it: "#FO52A6F072CC7", " # fo52a6f072cc7 " and "FO52A6F072CC7" are the same order.
 * Trims, and drops the "#" people put before an Order ID. Undefined when nothing is left.
 */
export const searchTerm = (raw: string | null | undefined): string | undefined => {
  const q = (raw ?? '').trim().replace(/^#+\s*/, '').trim();
  return q || undefined;
};
