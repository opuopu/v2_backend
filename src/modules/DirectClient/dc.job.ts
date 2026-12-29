import { registerJob } from '../../jobs/registry';
import { dcResyncMembers } from './dc.resync';

// ADR 0140 §6: every 10 minutes (which also covers the nightly run).
export const DC_RESYNC_CRON = '*/10 * * * *';

registerJob({ name: 'dc-resync-members', cron: DC_RESYNC_CRON, singleton: true, handler: dcResyncMembers });
