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

const LABEL: Record<string, string> = { OPEN: 'Open', WIP: 'WIP', RESOLVED: 'Resolved', CANCELLED: 'Cancelled', DISPUTE: 'Dispute' };
const NOTE_LENGTH = 200;

/**
 * A status change on a project's issue posts one line in the project's group: who, the order, from, to
 * and the note. The group is never created here. A chat problem is logged and never fails the change.
 */
export const postStatusLine = async (input: {
  issueId: string;
  projectId: string | null;
  orderNumber: string;
  actorId: string;
  from: string;
  to: string;
  note: string;
  version: number;
}): Promise<void> => {
  if (!input.projectId) return;
  try {
    const group = await prisma.conversation.findFirst({
      where: { projectId: input.projectId, type: 'PROJECT' },
      select: { id: true },
    });
    if (!group) return;
    const who = await prisma.user.findUniqueOrThrow({ where: { id: input.actorId }, select: { fullName: true } });
    const note = input.note.length > NOTE_LENGTH ? `${input.note.slice(0, NOTE_LENGTH)}…` : input.note;
    await postSystemMessage({
      conversationId: group.id,
      senderId: input.actorId,
      clientId: `issue-${input.issueId}-v${input.version}`,
      body: `${who.fullName} changed the issue on ${input.orderNumber} from ${LABEL[input.from] ?? input.from} to ${LABEL[input.to] ?? input.to}: ${note}`,
    });
  } catch (err) {
    console.error('Posting the status line failed', input.issueId, (err as Error).message);
  }
};
