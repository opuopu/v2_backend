import type { Actor, OrgTree } from '../authz/types';

declare global {
  namespace Express {
    interface Request {
      /** Set by requireActor(). */
      actor?: Actor;
      /** Set by requireActor(). */
      orgTree?: OrgTree;
    }
  }
}
