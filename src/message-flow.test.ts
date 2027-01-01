/**
 * The message loop, the queue and the run together, with a stand-in container:
 * who does each request run as?
 */
import fs from 'fs';
import path from 'path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('os') as typeof import('os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fsx = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  return { dir: fsx.mkdtempSync(p.join(os.tmpdir(), 'message-flow-')) };
});

vi.mock('./config.js', async (original) => ({
  ...(await original<typeof import('./config.js')>()),
  DATA_DIR: `${h.dir}/data`,
  GROUPS_DIR: `${h.dir}/groups`,
}));

interface Spawned {
  prompt: string;
  systemPrompt?: string;
  /** Who the container finds in sender_context.json while it works. */
  sender: () => string | null;
  answer: (text: string) => Promise<void>;
  exit: () => void;
}
const spawned: Spawned[] = [];
const input = path.join(h.dir, 'data', 'ipc', 'room', 'input');

vi.mock('./container-runner.js', async (original) => ({
  ...(await original<typeof import('./container-runner.js')>()),
  writeTasksSnapshot: vi.fn(),
  writeGroupsSnapshot: vi.fn(),
  runContainerAgent: vi.fn(
    (
      group: { folder: string },
      given: { prompt: string; systemPromptAppend?: string },
      onProcess: (proc: object, name: string, folder: string) => void,
      onOutput: (o: object) => Promise<void>,
    ) => {
      onProcess({}, 'container', group.folder);
      return new Promise((resolve) => {
        spawned.push({
          prompt: given.prompt,
          systemPrompt: given.systemPromptAppend,
          sender: () => {
            try {
              const file = path.join(input, 'sender_context.json');
              return JSON.parse(fs.readFileSync(file, 'utf-8')).user_id;
            } catch {
              return null;
            }
          },
          answer: (text) => onOutput({ status: 'success', result: text }),
          exit: () => resolve({ status: 'success', result: null }),
        });
      });
    },
  ),
}));

import { _initTestDatabase, storeChatMetadata, storeMessage } from './db.js';
import { _connectForTests, _setRegisteredGroups } from './index.js';
import { addIdentity, loadPeopleFromKB } from './permissions.js';
import { Channel } from './types.js';

const JID = 'dc:room';
const sent: { text: string; replyTo?: string }[] = [];
const channel = {
  name: 'discord',
  ownsJid: (jid: string) => jid.startsWith('dc:'),
  isConnected: () => true,
  sendMessage: async (
    _jid: string,
    text: string,
    opts?: { replyToMessageId?: string },
  ) => {
    sent.push({ text, replyTo: opts?.replyToMessageId });
    return true;
  },
} as unknown as Channel;

// Only forward, because the loop remembers how far it has read.
let clock = Date.now();
function say(sender: string, id: string, content: string) {
  clock += 1000;
  storeMessage({
    id,
    chat_jid: JID,
    sender,
    sender_name: sender,
    content,
    timestamp: new Date(clock).toISOString(),
  });
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const piped = () =>
  fs.existsSync(input)
    ? fs
        .readdirSync(input)
        .filter((f) => /^\d+-.*\.json$/.test(f))
        .map((f) => fs.readFileSync(path.join(input, f), 'utf-8'))
    : [];
const closing = () => fs.existsSync(path.join(input, '_close'));

describe('who a request runs as', () => {
  let poll: () => void;

  beforeEach(async () => {
    // Let runs of the test before this one end.
    for (const run of spawned.splice(0)) run.exit();
    await settle();
    for (const run of spawned.splice(0)) run.exit();
    await settle();
    spawned.length = 0;
    sent.length = 0;
    fs.rmSync(path.join(h.dir, 'data'), { recursive: true, force: true });
    _initTestDatabase();
    storeChatMetadata(JID, new Date().toISOString(), 'room', 'discord', true);
    const context = path.join(h.dir, 'groups', 'slack_main', 'context');
    fs.mkdirSync(path.join(context, 'people'), { recursive: true });
    for (const who of ['ann', 'bo']) {
      fs.writeFileSync(
        path.join(context, 'people', `${who}.md`),
        `---\nname: ${who}\n---\n`,
      );
      addIdentity(who, 'discord', who);
    }
    loadPeopleFromKB(context);
    _setRegisteredGroups({
      [JID]: {
        name: 'room',
        folder: 'room',
        trigger: '@bot',
        added_at: '',
        requiresTrigger: true,
      },
    });
    poll = _connectForTests(channel);
  });

  it('gives a message that arrives mid-conversation its own run, as its author', async () => {
    say('ann', 'm1', '@bot what do I have to do?');
    poll();
    await settle();
    expect(spawned).toHaveLength(1);
    expect(spawned[0].sender()).toBe('ann');
    expect(spawned[0].systemPrompt).toContain('"ann"');

    say('bo', 'm2', '@bot and what do I have to do?');
    poll();
    await settle();
    // Not passed to Ann's run, and Ann's run isn't cut off.
    expect(piped()).toEqual([]);
    expect(closing()).toBe(false);
    expect(spawned[0].sender()).toBe('ann');

    await spawned[0].answer('Ann, this.');
    expect(closing()).toBe(true);
    spawned[0].exit();
    await settle();
    expect(spawned).toHaveLength(2);
    expect(spawned[1].sender()).toBe('bo');
    expect(spawned[1].prompt).toContain('and what do I have to do?');
    await spawned[1].answer('Bo, that.');
    expect(sent).toEqual([
      { text: 'Ann, this.', replyTo: 'm1' },
      { text: 'Bo, that.', replyTo: 'm2' },
    ]);
  });

  it('adds a follow-up by the same person to the run, and answers it there', async () => {
    say('ann', 'm1', '@bot one');
    poll();
    await settle();
    await spawned[0].answer('First.');
    say('ann', 'm2', '@bot two');
    poll();
    await settle();
    expect(spawned).toHaveLength(1);
    expect(piped()).toHaveLength(1);
    await spawned[0].answer('Second.');
    expect(sent.map((s) => s.replyTo)).toEqual(['m1', 'm2']);
  });

  it('splits requests that arrive together, and replies to the request', async () => {
    say('ann', 'm1', '@bot one');
    say('bo', 'm2', 'just talking');
    say('bo', 'm3', '@bot two');
    poll();
    await settle();
    expect(spawned[0].sender()).toBe('ann');
    expect(spawned[0].prompt).toContain('just talking');
    expect(spawned[0].prompt).not.toContain('@bot two');
    await spawned[0].answer('One.');
    expect(sent[0].replyTo).toBe('m1');
    expect(closing()).toBe(true);
    spawned[0].exit();
    await settle();
    expect(spawned[1].sender()).toBe('bo');
  });

  it('closes a run that only waits, when somebody else asks', async () => {
    say('ann', 'm1', '@bot one');
    poll();
    await settle();
    await spawned[0].answer('One.');
    expect(closing()).toBe(false);
    say('bo', 'm2', '@bot two');
    poll();
    expect(closing()).toBe(true);
    spawned[0].exit();
    await settle();
    expect(spawned[1].sender()).toBe('bo');
  });
});
