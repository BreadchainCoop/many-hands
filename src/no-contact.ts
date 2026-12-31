/**
 * People the assistant must not contact on its own.
 *
 * Two fields in a person's KB file (`people/<slug>.md`) decide it:
 *   - `no_contact: true`, set by hand: they asked to be left alone, or are leaving.
 *   - `left_at: <date>`, kept by the Discord-members sync: they no longer hold
 *     a member role. The sync removes it when they come back.
 *
 * It is enforced where messages go out (DMs, Discord pings) and where tasks are
 * loaded, so it holds for every flow, whatever its own member list says.
 */
import fs from 'fs';
import path from 'path';

import matter from 'gray-matter';

import { GROUPS_DIR, SHARED_KB_GROUP } from './config.js';

export function isNoContact(fm: Record<string, unknown>): boolean {
  return fm.no_contact === true || Boolean(fm.left_at);
}

export interface NoContactList {
  discordIds: Set<string>;
  /** Lowercased names a task's `owners` may use: slug, title, handles. */
  names: Set<string>;
}

const NAME_FIELDS = [
  'title',
  'discord_username',
  'discord_display_name',
  'github_username',
];

function sharedKbPeopleDir(): string {
  return path.join(GROUPS_DIR, SHARED_KB_GROUP, 'context', 'people');
}

/** Read the list fresh each time, so an edit to a people file works at once. */
export function loadNoContact(
  dir: string = sharedKbPeopleDir(),
): NoContactList {
  const discordIds = new Set<string>();
  const names = new Set<string>();
  const othersNames = new Set<string>();
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return { discordIds, names };
  }
  for (const file of files) {
    let fm: Record<string, unknown>;
    try {
      fm = matter(fs.readFileSync(path.join(dir, file), 'utf-8')).data;
    } catch {
      continue;
    }
    const blocked = isNoContact(fm);
    if (blocked && fm.discord_id) discordIds.add(String(fm.discord_id));
    const target = blocked ? names : othersNames;
    target.add(file.replace(/\.md$/, '').toLowerCase());
    for (const field of NAME_FIELDS) {
      const value = fm[field];
      if (typeof value === 'string' && value.trim()) {
        target.add(value.trim().toLowerCase());
      }
    }
  }
  // A name shared with someone who can be contacted must not silence them.
  for (const name of othersNames) names.delete(name);
  return { discordIds, names };
}

/**
 * Drop no-contact people from tasks' owners. The task stays, so reminders show
 * it as unassigned and someone else can pick it up.
 */
export function withoutNoContactOwners<T extends { owners: string[] }>(
  items: T[],
  list: NoContactList = loadNoContact(),
): T[] {
  if (list.names.size === 0) return items;
  return items.map((item) => ({
    ...item,
    owners: item.owners.filter(
      (o) => !list.names.has(o.trim().replace(/^@/, '').toLowerCase()),
    ),
  }));
}

/**
 * User ids a Discord message may ping, or null when it mentions nobody on the
 * no-contact list and Discord's default applies.
 */
export function allowedUserPings(
  text: string,
  load: () => NoContactList = loadNoContact,
): string[] | null {
  const ids = [...new Set([...text.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
  if (ids.length === 0) return null;
  const { discordIds } = load();
  const allowed = ids.filter((id) => !discordIds.has(id));
  return allowed.length === ids.length ? null : allowed;
}
