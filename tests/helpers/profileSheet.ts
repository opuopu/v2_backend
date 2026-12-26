import { normaliseProfileName } from '../../src/lib/profileName';

/** For suites that add made-up profile names: the KAM sheet has every name asked for. tests/profiles/profile-sheet.test.ts covers the real check. */
export const anySheet = {
  profileSheet: { saved: async () => new Map(), live: async () => new Map() },
  // ADR 0122: the rename and delete checks pass; tests/profiles/profile-access-0122.test.ts covers the real ones.
  kamCheck: { rename: async (_old: string, name: string) => name, remove: async () => undefined, inSheet: async () => false },
  namesInSheet: async (names: string[]) => new Map(names.map((n) => [normaliseProfileName(n), n.trim().replace(/\s+/g, ' ')])),
};
