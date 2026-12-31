import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GROUPS_DIR, SHARED_KB_GROUP } from './config.js';
import { IpcDeps, processTaskIpc } from './ipc.js';
import {
  allowedUserPings,
  loadNoContact,
  withoutNoContactOwners,
} from './no-contact.js';

const dir = path.join(GROUPS_DIR, SHARED_KB_GROUP, 'context', 'people');
const files: string[] = [];

function person(slug: string, frontmatter: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${slug}.md`);
  fs.writeFileSync(file, `---\n${frontmatter}\n---\n`);
  files.push(file);
}

beforeEach(() => {
  person('nc-active', `title: NC Active\ndiscord_id: '90000001'`);
  person(
    'nc-asked',
    `title: NC Asked\ndiscord_id: '90000002'\ngithub_username: ncAsked\nno_contact: true`,
  );
  person(
    'nc-left',
    `title: NC Active\ndiscord_id: '90000003'\nleft_at: 2026-01-02`,
  );
});

afterEach(() => {
  for (const f of files.splice(0)) fs.rmSync(f, { force: true });
});

describe('no-contact people', () => {
  it('drops them from task owners but keeps the task', () => {
    const [task] = withoutNoContactOwners([
      { id: 'T1', owners: ['@NCasked', 'nc-left', 'nc-active'] },
    ]);
    expect(task).toEqual({ id: 'T1', owners: ['nc-active'] });
  });

  it('never silences someone who shares a name with a person who left', () => {
    expect(loadNoContact().names.has('nc active')).toBe(false);
    expect(loadNoContact().names.has('nc-left')).toBe(true);
  });

  it('lets a message ping only the others', () => {
    expect(allowedUserPings('hi <@90000001>')).toBeNull();
    expect(allowedUserPings('hi <@90000001> <@!90000002> <@90000003>')).toEqual(
      ['90000001'],
    );
  });

  it('refuses the DM, whoever asks for it, and still sends to others', async () => {
    const dmDiscordUser = vi.fn().mockResolvedValue('dm-channel');
    const sendMessage = vi.fn();
    const deps = {
      dmDiscordUser,
      sendMessage,
      registeredGroups: () => ({}),
    } as unknown as IpcDeps;
    for (const target of ['nc-asked', 'nc-left', 'nc-active']) {
      await processTaskIpc(
        { type: 'dm_user', target, text: 'hello', sourceJid: 'dc:1' },
        'nc-test-group',
        false,
        deps,
      );
    }
    expect(dmDiscordUser.mock.calls).toEqual([['90000001', 'hello']]);
    // A background flow's skipped DM must not turn into a channel message.
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
