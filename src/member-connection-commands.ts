/**
 * `!connect` and `!disconnect`: how a member signs in to a server that works
 * with their own account (src/member-connections.ts), and out again.
 *
 * These are plain commands instead of something the agent does, so that the link
 * and code never pass through a model or a shared conversation.
 */
import { ChatCommandContext, registerChatCommand } from './chat-commands.js';
import { logger } from './logger.js';
import { MemberConnections, Person } from './member-connections.js';

interface Setup {
  connections: MemberConnections;
  personOf: (ctx: ChatCommandContext) => Person;
  /** Write to someone in private. Null where the platform can't. */
  sendPrivately: (
    person: Person,
  ) => ((text: string) => Promise<unknown>) | null;
}

const RESULT = {
  connected: (name: string) =>
    `You’re signed in to ${name}, so you can ask me to do things there. If it wants you to allow me first, I’ll send you the link when you ask.`,
  refused: (name: string) => `You said no, so I’m not signed in to ${name}.`,
  expired: (name: string) =>
    `The code for ${name} has ended. Send "!connect ${name}" for a new one.`,
  failed: (name: string) =>
    `I couldn’t sign in to ${name}. Send "!connect ${name}" to try again.`,
};

export function registerMemberConnectionCommands(setup: Setup): void {
  const { connections, personOf, sendPrivately } = setup;
  const names = connections.names();
  if (names.length === 0) return;

  /** The server they mean. With one server its name isn't needed. */
  const pick = (args: string): string | undefined => {
    const asked = args.toLowerCase();
    if (!asked && names.length === 1) return names[0];
    return names.find((n) => n === asked);
  };
  const which = (command: string) =>
    `Which one? ${names.map((n) => `"${command} ${n}"`).join(', ')}`;

  registerChatCommand('!connect', async (args, ctx) => {
    const name = pick(args);
    if (!name) return ctx.reply(which('!connect'));
    const person = personOf(ctx);
    const tell = ctx.isGroup ? sendPrivately(person) : ctx.reply;
    if (!tell) {
      return ctx.reply(
        `Send me "!connect ${name}" in a direct message, because the code is only for you.`,
      );
    }
    let signIn;
    try {
      signIn = await connections.signIn(name, person);
    } catch (err) {
      logger.error({ server: name, err: String(err) }, 'Sign-in didn’t start');
      return ctx.reply(`I couldn’t start the sign-in to ${name}. Try later.`);
    }
    try {
      await tell(
        `To let me work for you in ${name}, open ${signIn.link} and enter this code within ${signIn.minutes} minutes: ${signIn.code}\n` +
          'I’ll have the rights of whoever signs in, so don’t pass it on. "!disconnect ' +
          `${name}" ends it.`,
      );
    } catch {
      connections.cancelSignIn(name, person);
      return ctx.reply(
        `I can’t send you a direct message. Allow them, or write to me first, then send "!connect ${name}" there.`,
      );
    }
    if (ctx.isGroup) await ctx.reply('I’ve sent you the link in private.');
    const result = await signIn.result;
    if (result) await tell(RESULT[result](name));
  });

  registerChatCommand('!disconnect', (args, ctx) => {
    const name = pick(args);
    if (!name) return ctx.reply(which('!disconnect'));
    return ctx.reply(
      connections.signOut(name, personOf(ctx))
        ? `I’m signed out of ${name} for you.`
        : `I wasn’t signed in to ${name} for you.`,
    );
  });
}
