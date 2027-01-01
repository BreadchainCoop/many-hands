/**
 * Connections that belong to one member.
 *
 * An MCP server configured with `"signIn": "member"` has no shared key. Each
 * member signs in to it themselves, and a run reaches it only as the one person
 * it answers. Timers, chat flows and runs for nobody in particular don't get it.
 *
 * Sign-in is OAuth's device authorization grant (RFC 8628), because a chat bot
 * can't open a browser: the member gets a link and a code in private and signs
 * in on their own device. The server's own address is sent as the `resource`
 * (RFC 8707), so the token works there and nowhere else.
 *
 * Tokens stay in this process and in one file outside every container mount.
 * The agent gets an address on the credential proxy with a key that is valid
 * only while its run lasts. The proxy adds the member's token and says who is
 * asking, so the agent can neither read the token nor change the name.
 *
 * See docs/MCP-SERVERS.md, "A connection for each member".
 */
import { randomBytes } from 'crypto';
import fs from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import path from 'path';
import { Readable } from 'stream';

import { logger } from './logger.js';
import {
  isMemberServer,
  type McpServerConfig,
  type McpServerHttpConfig,
} from './mcp-servers.js';

/** Where the credential proxy serves members' connections. */
export const MEMBER_MCP_PATH = '/member-mcp/';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** Renew a token this long before it ends, so it can't end on the way. */
const RENEW_BEFORE_MS = 60_000;

/** A chat account. The sign-in belongs to it, so it can't be claimed by name. */
export interface Person {
  /** 'discord', 'slack', … as in `user_identities`. */
  platform: string;
  id: string;
  name: string;
}

/** Whether others can read the conversation. */
export type Place = 'direct' | 'shared';

interface Connection {
  /** The server's address when the member signed in. A new address needs a new sign-in. */
  resource: string;
  clientId: string;
  tokenEndpoint: string;
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
}

interface Saved {
  /** Client IDs we registered, by authorization server and resource. */
  clients: Record<string, string>;
  connections: Record<string, Connection>;
}

interface AuthorizationServer {
  deviceEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
}

export type SignInResult = 'connected' | 'refused' | 'expired' | 'failed';

export interface SignIn {
  link: string;
  code: string;
  minutes: number;
  /** Settles when the member finishes, or when the code ends. Null if a newer sign-in replaced it. */
  result: Promise<SignInResult | null>;
}

export interface MemberAccess {
  /** Servers to give this run, in the shape the container already understands. */
  servers: McpServerConfig[];
  /** Servers this person could sign in to, but hasn't. */
  notConnected: string[];
  /** Whether the person signed in or out since the run started. */
  changed: () => boolean;
  /** End the access. Call it when the run ends, however it ends. */
  close: () => void;
}

interface Run {
  person: Person;
  place: Place;
  servers: Map<string, McpServerHttpConfig>;
}

export interface MemberConnectionsOptions {
  servers: McpServerConfig[];
  /** Must be outside every directory a container can see. */
  file: string;
  agentName: string;
  /** Address of the credential proxy as containers see it. Unset when there's no proxy. */
  proxyUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

/** Keep sign-in and tokens off plain HTTP, apart from this machine. */
function safeUrl(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new Error(`No ${what}`);
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(`The ${what} is not https`);
  }
  return value;
}

export class MemberConnections {
  private readonly servers: Map<string, McpServerHttpConfig>;
  private readonly saved: Saved;
  private readonly runs = new Map<string, Run>();
  private readonly signIns = new Map<string, symbol>();
  private readonly renewals = new Map<string, Promise<string | null>>();
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly wait: (ms: number) => Promise<void>;

  constructor(private readonly options: MemberConnectionsOptions) {
    this.servers = new Map(
      options.servers.filter(isMemberServer).map((s) => [s.name, s]),
    );
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.wait =
      options.wait ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
    this.saved = this.servers.size ? this.load() : empty();
  }

  /** Names of the servers members can sign in to. */
  names(): string[] {
    return this.options.proxyUrl ? [...this.servers.keys()] : [];
  }

  isConnected(name: string, person: Person): boolean {
    return this.find(name, person) !== undefined;
  }

  // --- Runs ---

  /** Give a run the servers its one person has signed in to. */
  open(person: Person | null, place: Place): MemberAccess {
    const names = person ? this.names() : [];
    const connected = names.filter((n) => this.isConnected(n, person!));
    const notConnected = names.filter((n) => !connected.includes(n));
    const changed = () =>
      names.some((n) => this.isConnected(n, person!) !== connected.includes(n));
    if (!person || connected.length === 0) {
      return { servers: [], notConnected, changed, close: () => {} };
    }
    const key = randomBytes(32).toString('hex');
    this.runs.set(key, {
      person,
      place,
      servers: new Map(connected.map((n) => [n, this.servers.get(n)!])),
    });
    return {
      servers: connected.map((name) => ({
        name,
        type: 'http',
        url: `${this.options.proxyUrl}${MEMBER_MCP_PATH}${key}/${name}`,
      })),
      notConnected,
      changed,
      close: () => void this.runs.delete(key),
    };
  }

  /** Answer a request from a container. False when it isn't for a member's connection. */
  handle(req: IncomingMessage, res: ServerResponse): boolean {
    if (!req.url?.startsWith(MEMBER_MCP_PATH)) return false;
    this.forward(req, res).catch((err) => {
      logger.warn({ err: String(err) }, 'Member connection: request failed');
      if (!res.headersSent) refuse(res, 502, 'This service can’t be reached.');
      else res.destroy();
    });
    return true;
  }

  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const [key, name, ...rest] = req
      .url!.slice(MEMBER_MCP_PATH.length)
      .split('/');
    const run = this.runs.get(key);
    const server = run?.servers.get(name);
    if (!run || !server || rest.length > 0) {
      refuse(res, 404, 'Not available in this run.');
      return;
    }
    const body = await readBody(req);
    if (!body) {
      refuse(res, 413, 'Too large.');
      return;
    }

    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const send = (token: string) =>
      this.fetch(server.url, {
        method: req.method,
        headers: {
          ...passedOn(req),
          ...this.identity(run),
          authorization: `Bearer ${token}`,
        },
        body: body.length > 0 ? new Uint8Array(body) : undefined,
        redirect: 'manual',
        signal: gone.signal,
      });

    let token = await this.token(name, run.person);
    let upstream = token ? await send(token) : null;
    if (token && upstream?.status === 401) {
      await upstream.body?.cancel();
      token = await this.token(name, run.person, token);
      upstream = token ? await send(token) : null;
    }
    // A sign-in page instead of an answer means the token isn't accepted.
    if (
      !upstream ||
      upstream.status === 401 ||
      (upstream.status >= 300 && upstream.status < 400)
    ) {
      await upstream?.body?.cancel();
      // Not a 401, because the agent's own client would then try to sign in.
      refuse(
        res,
        403,
        `${run.person.name} needs to sign in again. They can send "!connect ${name}".`,
      );
      return;
    }

    const headers: Record<string, string> = {};
    upstream.headers.forEach((value, header) => {
      if (
        ['content-type', 'cache-control', 'allow'].includes(header) ||
        header.startsWith('mcp-')
      ) {
        headers[header] = value;
      }
    });
    res.writeHead(upstream.status, headers);
    if (!upstream.body) {
      res.end();
      return;
    }
    Readable.fromWeb(upstream.body as never)
      .on('error', () => res.destroy())
      .pipe(res);
  }

  /** Who is asking, and where. Set here, so the agent can't say it's someone else. */
  private identity({ person, place }: Run): Record<string, string> {
    return {
      'x-agent-name': encodeURIComponent(this.options.agentName),
      [`x-agent-${person.platform}-id`]: encodeURIComponent(person.id),
      [`x-agent-${person.platform}-name`]: encodeURIComponent(person.name),
      'x-agent-place': place,
    };
  }

  // --- Signing in and out ---

  async signIn(name: string, person: Person): Promise<SignIn> {
    const server = this.servers.get(name);
    if (!server) throw new Error(`No server called ${name}`);
    const auth = await this.discover(server);
    const clientId =
      server.oauthClientId ?? (await this.register(server, auth));
    const started = await this.post(auth.deviceEndpoint, {
      client_id: clientId,
      resource: server.url,
    });
    const { device_code, user_code, verification_uri } = started.body;
    if (
      !started.ok ||
      typeof device_code !== 'string' ||
      typeof user_code !== 'string'
    ) {
      throw new Error(`No code: ${started.status} ${started.body.error ?? ''}`);
    }
    const link = safeUrl(verification_uri, 'sign-in page');
    const seconds = Math.min(Number(started.body.expires_in) || 600, 1800);

    const key = keyOf(name, person);
    const attempt = Symbol();
    this.signIns.set(key, attempt);
    const current = () => this.signIns.get(key) === attempt;

    const poll = async (): Promise<SignInResult | null> => {
      let interval = Number(started.body.interval) || 5;
      const until = this.now() + seconds * 1000;
      while (this.now() < until) {
        await this.wait(interval * 1000);
        if (!current()) return null;
        let answer;
        try {
          answer = await this.post(auth.tokenEndpoint, {
            grant_type: DEVICE_GRANT,
            device_code,
            client_id: clientId,
            resource: server.url,
          });
        } catch {
          // RFC 8628, 3.5: slow down after a failed connection.
          interval *= 2;
          continue;
        }
        if (!current()) return null;
        if (answer.ok && typeof answer.body.access_token === 'string') {
          this.keep(key, answer.body, {
            resource: server.url,
            clientId,
            tokenEndpoint: auth.tokenEndpoint,
          });
          return 'connected';
        }
        const { error } = answer.body;
        if (error === 'authorization_pending') continue;
        if (error === 'slow_down') interval += 5;
        else if (error === 'access_denied') return 'refused';
        else if (error === 'expired_token') return 'expired';
        else if (answer.status >= 500) interval *= 2;
        else return 'failed';
      }
      return 'expired';
    };
    const result = poll().finally(() => {
      if (current()) this.signIns.delete(key);
    });
    return { link, code: user_code, minutes: Math.floor(seconds / 60), result };
  }

  /** Stop waiting for a sign-in whose code never reached the member. */
  cancelSignIn(name: string, person: Person): void {
    this.signIns.delete(keyOf(name, person));
  }

  /** Forget a member's sign-in. False if there was none. */
  signOut(name: string, person: Person): boolean {
    const key = keyOf(name, person);
    this.cancelSignIn(name, person);
    if (!this.saved.connections[key]) return false;
    delete this.saved.connections[key];
    this.save();
    return true;
  }

  private find(name: string, person: Person): Connection | undefined {
    const found = this.saved.connections[keyOf(name, person)];
    return found && found.resource === this.servers.get(name)?.url
      ? found
      : undefined;
  }

  /** A token that works now, or null if the member has to sign in again. `refused` is one the server didn't take. */
  private async token(
    name: string,
    person: Person,
    refused?: string,
  ): Promise<string | null> {
    const connection = this.find(name, person);
    if (!connection) return null;
    if (
      connection.accessToken !== refused &&
      connection.expiresAt - RENEW_BEFORE_MS > this.now()
    ) {
      return connection.accessToken;
    }
    // A refresh token may work only once, so requests at the same time share one renewal.
    const key = keyOf(name, person);
    let renewal = this.renewals.get(key);
    if (!renewal) {
      renewal = this.renew(key, connection).finally(() =>
        this.renewals.delete(key),
      );
      this.renewals.set(key, renewal);
    }
    return renewal;
  }

  private async renew(
    key: string,
    connection: Connection,
  ): Promise<string | null> {
    const answer = connection.refreshToken
      ? await this.post(connection.tokenEndpoint, {
          grant_type: 'refresh_token',
          refresh_token: connection.refreshToken,
          client_id: connection.clientId,
          resource: connection.resource,
        })
      : null;
    // The member signed out, or in again, while this was on its way.
    if (this.saved.connections[key] !== connection) return null;
    if (answer?.ok && typeof answer.body.access_token === 'string') {
      return this.keep(key, answer.body, connection).accessToken;
    }
    if (answer && (answer.status >= 500 || answer.status === 429)) {
      throw new Error(`Renewal answered ${answer.status}`);
    }
    logger.info('Member connection: sign-in ended');
    delete this.saved.connections[key];
    this.save();
    return null;
  }

  private keep(
    key: string,
    body: Record<string, unknown>,
    from: Pick<
      Connection,
      'resource' | 'clientId' | 'tokenEndpoint' | 'refreshToken'
    >,
  ): Connection {
    const connection: Connection = {
      resource: from.resource,
      clientId: from.clientId,
      tokenEndpoint: from.tokenEndpoint,
      accessToken: body.access_token as string,
      expiresAt: this.now() + (Number(body.expires_in) || 300) * 1000,
      refreshToken:
        typeof body.refresh_token === 'string'
          ? body.refresh_token
          : from.refreshToken,
    };
    this.saved.connections[key] = connection;
    this.save();
    return connection;
  }

  // --- The authorization server ---

  /** Where to sign in. The service says so itself when it's asked without a token (RFC 9728). */
  private async discover(
    server: McpServerHttpConfig,
  ): Promise<AuthorizationServer> {
    const found = await this.details(
      wellKnown(await this.issuer(server), 'oauth-authorization-server'),
    );
    return {
      deviceEndpoint: safeUrl(
        found.device_authorization_endpoint,
        'device sign-in address',
      ),
      tokenEndpoint: safeUrl(found.token_endpoint, 'token address'),
      registrationEndpoint: found.registration_endpoint
        ? safeUrl(found.registration_endpoint, 'registration address')
        : undefined,
    };
  }

  /** The authorization server. A service that doesn't name one is its own. */
  private async issuer(server: McpServerHttpConfig): Promise<string> {
    const own = new URL(server.url).origin;
    const res = await this.fetch(server.url, {
      headers: { accept: 'application/json, text/event-stream' },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await res.body?.cancel();
    const address = /\bresource_metadata="([^"]+)"/i.exec(
      res.headers.get('www-authenticate') ?? '',
    )?.[1];
    if (!address) return own;
    if (new URL(address).origin !== own) {
      throw new Error('The sign-in details are on another domain');
    }
    const found = await this.details(address);
    // RFC 9728, 3.3: details about another address must not be used.
    if (found.resource !== server.url) {
      throw new Error('The sign-in details are about another address');
    }
    const [issuer] = Array.isArray(found.authorization_servers)
      ? found.authorization_servers
      : [];
    return safeUrl(issuer, 'authorization server');
  }

  private async details(url: string): Promise<Record<string, unknown>> {
    const res = await this.fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Sign-in details answered ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  /** Register as a public client (RFC 7591), once for each server. */
  private async register(
    server: McpServerHttpConfig,
    auth: AuthorizationServer,
  ): Promise<string> {
    const known = `${auth.tokenEndpoint} ${server.url}`;
    if (this.saved.clients[known]) return this.saved.clients[known];
    if (!auth.registrationEndpoint) {
      throw new Error('The server needs an "oauthClientId"');
    }
    const res = await this.fetch(auth.registrationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: this.options.agentName,
        grant_types: [DEVICE_GRANT, 'refresh_token', 'authorization_code'],
        // Never used, but Cloudflare Access registers clients in this shape.
        response_types: ['code'],
        redirect_uris: ['http://localhost/callback'],
        resource: server.url,
        token_endpoint_auth_method: 'none',
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as {
      client_id?: unknown;
    };
    if (!res.ok || typeof body.client_id !== 'string') {
      throw new Error(`Registration answered ${res.status}`);
    }
    this.saved.clients[known] = body.client_id;
    this.save();
    return body.client_id;
  }

  private async post(
    url: string,
    form: Record<string, string>,
  ): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
    const res = await this.fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: new URLSearchParams(form),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return { ok: res.ok, status: res.status, body };
  }

  // --- The file ---

  private load(): Saved {
    try {
      const saved = JSON.parse(
        fs.readFileSync(this.options.file, 'utf-8'),
      ) as Partial<Saved>;
      return { ...empty(), ...saved };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.error(
          { file: this.options.file },
          'Member connections can’t be read, so members have to sign in again',
        );
      }
      return empty();
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.options.file), {
      recursive: true,
      mode: 0o700,
    });
    const next = `${this.options.file}.new`;
    fs.rmSync(next, { force: true });
    fs.writeFileSync(next, JSON.stringify(this.saved, null, 2), {
      mode: 0o600,
    });
    fs.renameSync(next, this.options.file);
  }
}

const empty = (): Saved => ({ clients: {}, connections: {} });
const keyOf = (name: string, person: Person) =>
  `${name} ${person.platform} ${person.id}`;

/** RFC 8414, 3.1: the well-known part goes before the issuer's own path. */
function wellKnown(issuer: string, name: string): string {
  const { origin, pathname } = new URL(issuer);
  return `${origin}/.well-known/${name}${pathname.replace(/\/$/, '')}`;
}

/** The request headers MCP uses. Everything else the container sends is dropped. */
function passedOn(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value !== 'string') continue;
    if (
      ['accept', 'content-type', 'last-event-id'].includes(name) ||
      name.startsWith('mcp-')
    ) {
      headers[name] = value;
    }
  }
  return headers;
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function refuse(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
}
