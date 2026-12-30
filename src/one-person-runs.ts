/**
 * One person per run.
 *
 * A run acts with somebody's rights: `sender_context.json` says who is asking,
 * and a member's own connection (src/member-connections.ts) works as them. So a
 * run only ever answers one person. Everybody else's request waits for a run of
 * its own, including one that arrives while the agent is still working.
 *
 * Pure, so the rules can be tested without a database or a container.
 */
import { NewMessage } from './types.js';

/** Who wrote a message. The install's own account is one person too. */
export function authorOf(m: NewMessage): string {
  return m.is_from_me ? 'me' : `from:${m.sender}`;
}

export interface OnePersonBatch {
  /** What this run reads: the person's requests, and what others said around them. */
  messages: NewMessage[];
  /** The person's latest request. Null when two people wrote at the same instant. */
  request: NewMessage | null;
  /** The message to reply to. */
  replyTo: NewMessage;
  /** Whether somebody else's request comes after this batch. */
  more: boolean;
}

/**
 * Take the first person's request from the pending messages, up to the next
 * request by somebody else.
 *
 * `isRequest` says which messages ask for something. In a chat that needs a
 * trigger the rest is conversation, which is read but never acted for.
 *
 * The caller's cursor is a timestamp, so messages with the same timestamp can't
 * be split. If two people asked at the same instant, the batch holds both and
 * `request` is null: the run answers, with nobody's rights.
 */
export function takeOnePerson(
  pending: NewMessage[],
  isRequest: (m: NewMessage) => boolean,
  limit = Infinity,
): OnePersonBatch | null {
  const first = pending.find(isRequest);
  if (!first) return null;
  const author = authorOf(first);
  const others = (m: NewMessage) => isRequest(m) && authorOf(m) !== author;

  let end = pending.findIndex(others);
  if (end === -1) end = pending.length;
  while (
    end < pending.length &&
    pending[end].timestamp === pending[end - 1].timestamp
  ) {
    end++;
  }

  const all = pending.slice(0, end);
  const requests = all.filter((m) => isRequest(m));
  const last = requests[requests.length - 1];
  return {
    messages: newestWithin(all, isRequest, limit),
    request: requests.some(others) ? null : last,
    replyTo: last,
    more: pending.slice(end).some(isRequest),
  };
}

/**
 * Whether pending messages can go to a run that's already working, for `author`.
 * They can't if anybody else is waiting, so requests stay in order.
 */
export function canJoinRun(
  author: string | null,
  next: OnePersonBatch,
): boolean {
  return (
    author !== null &&
    next.request !== null &&
    authorOf(next.request) === author &&
    !next.more
  );
}

/** Keep the newest messages, but drop conversation before dropping a request. */
function newestWithin(
  messages: NewMessage[],
  isRequest: (m: NewMessage) => boolean,
  limit: number,
): NewMessage[] {
  if (messages.length <= limit) return messages;
  const keep = new Set(messages.filter((m) => isRequest(m)).slice(-limit));
  for (let i = messages.length - 1; i >= 0 && keep.size < limit; i--) {
    keep.add(messages[i]);
  }
  return messages.filter((m) => keep.has(m));
}
