import { prisma } from '../../lib/prisma';
import { syncProjectGroup } from '../Conversation/projectGroup';
import { postSystemMessage } from '../Message/systemMessage';

const SUMMARY_LENGTH = 140;

/**
 * A new issue on a project posts one line in the project's group (CHAT-14). The group is created
 * first if it does not exist yet. A chat problem is logged and never fails the issue.
 */
export const postIssueLine = async (issue: {
  id: string;
  projectId: string | null;
  orderNumber: string;
  summary: string;
  riskLevel: string;
  createdById: string;
}): Promise<void> => {
  if (!issue.projectId) return;
  try {
    const group = await syncProjectGroup(issue.projectId);
    if (!group) return;
    const who = await prisma.user.findUniqueOrThrow({ where: { id: issue.createdById }, select: { fullName: true } });
    const summary = issue.summary.length > SUMMARY_LENGTH ? `${issue.summary.slice(0, SUMMARY_LENGTH)}…` : issue.summary;
    await postSystemMessage({
      conversationId: group.conversationId,
      senderId: issue.createdById,
      clientId: `issue-${issue.id}`,
      body: `${who.fullName} raised an issue on ${issue.orderNumber} (${issue.riskLevel.toLowerCase()} risk): ${summary}`,
    });
  } catch (err) {
    console.error('Posting the issue line failed', issue.id, (err as Error).message);
  }
};
