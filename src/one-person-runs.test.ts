import { describe, expect, it } from 'vitest';

import { authorOf, canJoinRun, takeOnePerson } from './one-person-runs.js';
import { NewMessage } from './types.js';

let at = 0;
function msg(
  sender: string,
  content: string,
  more: Partial<NewMessage> = {},
): NewMessage {
  at += 1;
  return {
    id: `m${at}`,
    chat_jid: 'dc:1',
    sender,
    sender_name: sender,
    content,
    timestamp: new Date(at * 1000).toISOString(),
    ...more,
  };
}
const asks = (m: NewMessage) => m.content.startsWith('@bot');
const texts = (batch: { messages: NewMessage[] } | null) =>
  batch?.messages.map((m) => m.content);

describe('takeOnePerson', () => {
  it('finds nothing when nobody asked', () => {
    expect(takeOnePerson([msg('ann', 'hello')], asks)).toBeNull();
    expect(takeOnePerson([], asks)).toBeNull();
  });

  it('stops before the next person’s request', () => {
    const batch = takeOnePerson(
      [
        msg('bo', 'we should ask'),
        msg('ann', '@bot one'),
        msg('bo', 'good idea'),
        msg('ann', '@bot two'),
        msg('bo', '@bot three'),
        msg('ann', '@bot four'),
      ],
      asks,
    )!;
    expect(texts(batch)).toEqual([
      'we should ask',
      '@bot one',
      'good idea',
      '@bot two',
    ]);
    expect(batch.request?.sender).toBe('ann');
    expect(batch.replyTo.content).toBe('@bot two');
    expect(batch.more).toBe(true);
  });

  it('acts for nobody when two people asked at the same instant', () => {
    const first = msg('ann', '@bot one');
    const batch = takeOnePerson(
      [first, msg('bo', '@bot two', { timestamp: first.timestamp })],
      asks,
    )!;
    expect(texts(batch)).toEqual(['@bot one', '@bot two']);
    expect(batch.request).toBeNull();
    expect(batch.more).toBe(false);
  });

  it('drops conversation before it drops a request', () => {
    const batch = takeOnePerson(
      [
        msg('ann', '@bot one'),
        ...Array.from({ length: 5 }, (_, i) => msg('bo', `chat ${i}`)),
      ],
      asks,
      3,
    )!;
    expect(texts(batch)).toEqual(['@bot one', 'chat 3', 'chat 4']);
  });

  it('keeps the newest requests of a long list', () => {
    const batch = takeOnePerson(
      Array.from({ length: 5 }, (_, i) => msg('ann', `@bot ${i}`)),
      asks,
      2,
    )!;
    expect(texts(batch)).toEqual(['@bot 3', '@bot 4']);
  });

  it('doesn’t mix up the install’s own account and a member', () => {
    const own = msg('ann', '@bot one', { is_from_me: true });
    const batch = takeOnePerson([own, msg('ann', '@bot two')], asks)!;
    expect(batch.request).toBe(own);
    expect(batch.more).toBe(true);
  });
});

describe('canJoinRun', () => {
  const ann = authorOf(msg('ann', ''));
  it('lets only the same person add to a run', () => {
    expect(canJoinRun(ann, takeOnePerson([msg('ann', '@bot')], asks)!)).toBe(
      true,
    );
    expect(canJoinRun(ann, takeOnePerson([msg('bo', '@bot')], asks)!)).toBe(
      false,
    );
    expect(canJoinRun(null, takeOnePerson([msg('ann', '@bot')], asks)!)).toBe(
      false,
    );
  });
  it('waits when somebody else is waiting', () => {
    const next = takeOnePerson([msg('ann', '@bot'), msg('bo', '@bot')], asks)!;
    expect(canJoinRun(ann, next)).toBe(false);
  });
});
