import { hasTool } from '../authz/rules';
import type { Actor, ToolPermission } from '../authz/types';

/** For other modules: does the caller hold this tool permission? No grant means not allowed. */
export const hasToolPermission = (actor: Actor, permission: ToolPermission): boolean =>
  hasTool(actor, permission);
