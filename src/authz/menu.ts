import { isLive, isWriter } from './rules';
import type { Actor } from './types';

export type MenuItem = 'my-work' | 'projects' | 'issues' | 'chat' | 'team' | 'more';

/**
 * The menu items this person may use. The frontend hides every other item.
 * A Viewer reads every module but has no chat, because chat needs a write.
 * This only shapes the menu; each route still checks its own rule.
 */
export const menuFor = (actor: Actor): MenuItem[] => {
  if (!isLive(actor)) return [];
  const items: MenuItem[] = ['my-work', 'projects', 'issues'];
  if (isWriter(actor)) items.push('chat');
  items.push('team', 'more');
  return items;
};
