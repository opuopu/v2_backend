import type { Prisma } from '../../../generated/prisma/client';

export type MemberMoved = { userId: string; fromUnitId: string; toUnitId: string };

/**
 * Called inside the move transaction. A later task re-checks the member's open project
 * assignments here (ORG-11); until then it does nothing. Throwing rolls the move back.
 */
export const onMemberMoved = async (_tx: Prisma.TransactionClient, _moved: MemberMoved): Promise<void> => {};
