import { FlowRoutes } from '../modules/Flow/flow.route';
import { Router } from 'express';
import { AnnouncementRoutes } from '../modules/Announcement/announcement.route';
import { AuditLogRoutes } from '../modules/AuditLog/auditLog.route';
import { TeamActivityRoutes } from '../modules/AuditLog/teamActivity.route';
import { AuthRoutes } from '../modules/Auth/auth.route';
import { BdtUpdateRoutes } from '../modules/BdtUpdate/bdtUpdate.route';
import config from '../config';
import { ChatRoutes, ChatTokenRoutes } from '../modules/Chat/chat.route';
import { ConversationRoutes } from '../modules/Conversation/conversation.route';
import { MessageRoutes } from '../modules/Message/message.route';
import { MessageActionRoutes } from '../modules/Message/messageAction.route';
import { ComplaintRoutes } from '../modules/Complaint/complaint.route';
import { DataToolRoutes } from '../modules/DataTool/dataTool.route';
import { DesignationRoutes } from '../modules/Designation/designation.route';
import { DirectClientRoutes } from '../modules/DirectClient/directClient.route';
import { FileRoutes } from '../modules/File/file.route';
import { InviteRoutes } from '../modules/Invite/invite.route';
import { NotificationRoutes } from '../modules/Notification/notification.route';
import { ProjectRoutes } from '../modules/Project/project.route';
import { PushRoutes } from '../modules/Push/push.route';
import { ProfileRoutes } from '../modules/Profile/profile.route';
import { ProfileStationRoutes } from '../modules/ProfileStation/profileStation.route';
import { TeamProfileRoutes } from '../modules/TeamProfile/teamProfile.route';
import { IssueRoutes } from '../modules/Issue/issue.route';
import { MembershipRoutes } from '../modules/Membership/membership.route';
import { OpsTeamRoutes } from '../modules/OpsTeam/opsTeam.route';
import { OrgUnitRoutes } from '../modules/OrgUnit/orgUnit.route';
import { SavedViewRoutes } from '../modules/SavedView/savedView.route';
import { SheetSourceRoutes } from '../modules/SheetSource/sheetSource.route';
import { ShiftRoutes } from '../modules/Shift/shift.route';
import { SyncRoutes } from '../modules/Sync/sync.route';
import { SyncIssueRoutes } from '../modules/SyncIssue/syncIssue.route';
import { TeamAliasRoutes } from '../modules/TeamAlias/teamAlias.route';
import { TicketRoutes } from '../modules/Ticket/ticket.route';
import { AiRoutes } from '../modules/Ai/ai.route';
import { MeetingRecordingRoutes } from '../modules/MeetingRecording/meetingRecording.route';
import { ToolPermissionRoutes } from '../modules/ToolPermission/toolPermission.route';
import { UpdateSheetRoutes } from '../modules/UpdateSheet/updateSheet.route';
import { TeamMemberRoutes, UserRoutes } from '../modules/User/user.route';
import { WorkRoutes } from '../modules/Work/work.route';
import { WhatsAppRoutes } from '../modules/WhatsApp/wa.settings.route';
import { PinRoutes } from '../modules/Pin/pin.route';
import { prisma } from '../lib/prisma';

type TModuleRoutes = {
  path: string;
  route: Router;
};

const router = Router();

// Feature modules register here as they are built.
const moduleRoutes: TModuleRoutes[] = [
  { path: '/auth', route: AuthRoutes },
  { path: '/invites', route: InviteRoutes },
  { path: '/designations', route: DesignationRoutes },
  { path: '/org-units', route: OrgUnitRoutes },
  { path: '/memberships', route: MembershipRoutes },
  { path: '/users', route: UserRoutes },
  { path: '/teams', route: TeamMemberRoutes },
  { path: '/tool-permissions', route: ToolPermissionRoutes },
  { path: '/audit-logs', route: AuditLogRoutes },
  { path: '/audit', route: TeamActivityRoutes },
  // ADR 0052: with chat off, only GET /chat/token is mounted; every other chat route is a 404.
  ...(config.chat_enabled
    ? [
        { path: '/chat', route: ChatRoutes },
        { path: '/conversations', route: ConversationRoutes },
        { path: '/conversations', route: MessageRoutes },
        { path: '/messages', route: MessageActionRoutes },
      ]
    : [{ path: '/chat', route: ChatTokenRoutes }]),
  { path: '/complaints', route: ComplaintRoutes },
  { path: '/update-sheet', route: UpdateSheetRoutes },
  { path: '/work', route: WorkRoutes },
  { path: '/flow', route: FlowRoutes }, // ADR 0102
  { path: '/bdt-updates', route: BdtUpdateRoutes }, // ADR 0123
  { path: '/ops-teams', route: OpsTeamRoutes },
  { path: '/announcements', route: AnnouncementRoutes },
  { path: '/profiles', route: ProfileRoutes },
  { path: '/profile-stations', route: ProfileStationRoutes },
  { path: '/teams', route: TeamProfileRoutes },
  { path: '/files', route: FileRoutes },
  { path: '/notifications', route: NotificationRoutes },
  { path: '/data-tools', route: DataToolRoutes },
  { path: '/sheet-sources', route: SheetSourceRoutes },
  { path: '/projects', route: ProjectRoutes },
  { path: '/issues', route: IssueRoutes },
  { path: '/saved-views', route: SavedViewRoutes },
  { path: '/sync', route: SyncRoutes },
  { path: '/sync-issues', route: SyncIssueRoutes },
  { path: '/team-aliases', route: TeamAliasRoutes },
  { path: '/push', route: PushRoutes },
  { path: '/shifts', route: ShiftRoutes },
  { path: '/tickets', route: TicketRoutes },
  { path: '/ai', route: AiRoutes },
  { path: '/work', route: MeetingRecordingRoutes }, // T-316
  { path: '/direct-clients', route: DirectClientRoutes }, // ADR 0140
  { path: '/whatsapp', route: WhatsAppRoutes }, // ADR 0140 (the webhook is mounted in app.ts)
  { path: '/pins', route: PinRoutes }, // ADR 0156
];

/** ADR 0114: healthy only when the database answers within 3 seconds. Docker and uptime checks read this. */
const HEALTH_DB_TIMEOUT_MS = 3000;
router.get('/health', async (_req, res) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), HEALTH_DB_TIMEOUT_MS);
      }),
    ]);
    res.status(200).json({ status: 'ok', db: 'ok', uptime: Math.round(process.uptime()) });
  } catch {
    res.status(503).json({ status: 'error', db: 'down' });
  } finally {
    clearTimeout(timer);
  }
});

moduleRoutes.forEach((route) => router.use(route.path, route.route));

export default router;
