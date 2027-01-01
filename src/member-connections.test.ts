/**
 * Against a made-up service with its own sign-in, over real HTTP, through the
 * credential proxy as a container would reach it.
 */
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { _clearChatCommands, dispatchChatCommand } from './chat-commands.js';
import { startCredentialProxy } from './credential-proxy.js';
import { registerMemberConnectionCommands } from './member-connection-commands.js';
import { MemberConnections, Person } from './member-connections.js';
import type { McpServerHttpConfig } from './mcp-servers.js';

const ANN: Person = { platform: 'discord', id: '1', name: 'Ann Ö' };
const BO: Person = { platform: 'discord', id: '2', name: 'Bo' };

const listen = (server: http.Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ),
  );

describe('member connections', () => {
  let service: http.Server;
  let proxy: http.Server;
  let origin: string;
  let proxyUrl: string;
  let file: string;
  let now: number;
  let connections: MemberConnections;
  let server: McpServerHttpConfig;
  /** What the token endpoint says next. Empty means "signed in". */
  let answers: { status: number; error: string }[];
  let tokens: Set<string>;
  let forms: Record<string, string>[];
  let seen: http.IncomingMessage[];
  let waits: number[];
  let made: number;
  let refreshWorks: boolean;

  const connect = () =>
    new MemberConnections({
      servers: [server],
      file,
      agentName: 'Aide é',
      proxyUrl,
      now: () => now,
      wait: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    });
  const signIn = async (who: Person) =>
    (await connections.signIn('our-app', who)).result;
  const call = (url: string, headers = {}) =>
    fetch(url, {
      method: 'POST',
      body: '{"hello":1}',
      headers: { 'content-type': 'application/json', ...headers },
    });
  const urlOf = (access: { servers: unknown[] }) =>
    (access.servers[0] as McpServerHttpConfig).url;

  beforeEach(async () => {
    now = 1_000_000;
    answers = [];
    tokens = new Set();
    forms = [];
    seen = [];
    waits = [];
    made = 0;
    refreshWorks = true;
    service = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const json = (status: number, value: object) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.url === '/.well-known/oauth-authorization-server') {
        return json(200, {
          device_authorization_endpoint: `${origin}/device`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
        });
      }
      if (req.url === '/register') return json(201, { client_id: 'client' });
      const form = Object.fromEntries(new URLSearchParams(body));
      if (req.url === '/device') {
        forms.push(form);
        return json(200, {
          device_code: 'secret-device-code',
          user_code: 'ABCD',
          verification_uri: `${origin}/sign-in`,
          expires_in: 600,
          interval: 5,
        });
      }
      if (req.url === '/token') {
        forms.push(form);
        const next = answers.shift();
        if (next) return json(next.status, { error: next.error });
        if (form.grant_type === 'refresh_token' && !refreshWorks) {
          return json(400, { error: 'invalid_grant' });
        }
        made += 1;
        tokens = new Set([`access-${made}`]);
        return json(200, {
          access_token: `access-${made}`,
          refresh_token: `refresh-${made}`,
          expires_in: 900,
        });
      }
      // Looking for the place to sign in is a GET without a token.
      if (req.method !== 'GET') seen.push(req);
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token || !tokens.has(token)) return json(401, {});
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'mcp-session-id': 's1',
        'set-cookie': 'private=1',
      });
      res.end(`data: ${body}\n\n`);
    });
    origin = await listen(service);
    file = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'members-')),
      'config',
      'connections.json',
    );
    proxy = await startCredentialProxy(0, '127.0.0.1', {
      intercept: (req, res) => connections.handle(req, res),
    });
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    server = {
      name: 'our-app',
      type: 'http',
      url: `${origin}/api/mcp`,
      signIn: 'member',
    };
    connections = connect();
  });
  afterEach(() => {
    service.close();
    proxy.close();
    _clearChatCommands();
  });

  it('signs a member in with a link and a code', async () => {
    answers = [
      { status: 400, error: 'authorization_pending' },
      { status: 400, error: 'slow_down' },
    ];
    const started = await connections.signIn('our-app', ANN);
    expect(started).toMatchObject({
      link: `${origin}/sign-in`,
      code: 'ABCD',
      minutes: 10,
    });
    expect(await started.result).toBe('connected');
    expect(waits).toEqual([5000, 5000, 10000]);
    expect(forms[0]).toEqual({
      client_id: 'client',
      resource: `${origin}/api/mcp`,
    });
    expect(forms[1]).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: 'secret-device-code',
      resource: `${origin}/api/mcp`,
    });
    expect(connections.isConnected('our-app', ANN)).toBe(true);
    expect(connections.isConnected('our-app', BO)).toBe(false);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // A restart keeps it.
    expect(connect().isConnected('our-app', ANN)).toBe(true);
  });

  describe('when the service names another place to sign in', () => {
    // As Cloudflare Access does: the service's own domain has no sign-in details.
    let details: Record<string, unknown>;
    let at: string;
    let asked: string[];
    const elsewhere = 'https://sign-in.example';
    const signInThere = () =>
      new MemberConnections({
        servers: [server],
        file,
        agentName: 'Helper',
        proxyUrl,
        now: () => now,
        wait: async () => {},
        fetch: async (input, init) => {
          const url = String(input);
          asked.push(url);
          if (url === server.url) {
            return new Response(null, {
              status: 401,
              headers: {
                'www-authenticate': `Bearer realm="OAuth", error="invalid_token", resource_metadata="${at}"`,
              },
            });
          }
          if (url === at) return Response.json(details);
          if (url.startsWith(elsewhere)) {
            return fetch(url.replace(elsewhere, origin), init);
          }
          if (url === `${origin}/.well-known/oauth-authorization-server`) {
            throw new Error('This service has no sign-in details of its own');
          }
          return fetch(url, init);
        },
      }).signIn('our-app', ANN);

    beforeEach(() => {
      asked = [];
      at = `${origin}/.well-known/details/api/mcp`;
      details = { resource: server.url, authorization_servers: [elsewhere] };
    });

    it('signs in there', async () => {
      expect((await signInThere()).code).toBe('ABCD');
      expect(asked.slice(0, 3)).toEqual([
        server.url,
        at,
        `${elsewhere}/.well-known/oauth-authorization-server`,
      ]);
    });

    it('doesn’t trust details about another address, or from another domain', async () => {
      details.resource = `${origin}/other`;
      await expect(signInThere()).rejects.toThrow('about another address');
      at = 'https://evil.example/details';
      await expect(signInThere()).rejects.toThrow('on another domain');
      expect(asked).not.toContain(at);
    });

    it('needs that place to be https', async () => {
      details.authorization_servers = ['http://sign-in.example'];
      await expect(signInThere()).rejects.toThrow('not https');
    });
  });

  it.each([
    ['access_denied', 'refused'],
    ['expired_token', 'expired'],
    ['invalid_grant', 'failed'],
  ])('ends on %s', async (error, result) => {
    answers = [{ status: 400, error }];
    expect(await signIn(ANN)).toBe(result);
    expect(connections.isConnected('our-app', ANN)).toBe(false);
  });

  it('stops asking when the code has ended', async () => {
    answers = Array.from({ length: 500 }, () => ({
      status: 400,
      error: 'authorization_pending',
    }));
    expect(await signIn(ANN)).toBe('expired');
    expect(waits).toHaveLength(120);
  });

  it('lets a run reach the service as its person, and nobody else', async () => {
    await signIn(ANN);
    const access = connections.open(ANN, 'shared');
    expect(access.notConnected).toEqual([]);
    expect(JSON.stringify(access.servers)).not.toContain('access-');

    const res = await call(urlOf(access), {
      authorization: 'Bearer mine',
      cookie: 'a=b',
      'x-agent-discord-id': '2',
      'mcp-protocol-version': '1',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('data: {"hello":1}\n\n');
    expect(res.headers.get('mcp-session-id')).toBe('s1');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(seen[0].url).toBe('/api/mcp');
    expect(seen[0].headers).toMatchObject({
      authorization: 'Bearer access-1',
      'x-agent-name': 'Aide%20%C3%A9',
      'x-agent-discord-id': '1',
      'x-agent-discord-name': 'Ann%20%C3%96',
      'x-agent-place': 'shared',
      'mcp-protocol-version': '1',
    });
    expect(seen[0].headers.cookie).toBeUndefined();

    expect((await call(`${urlOf(access)}/../other`)).status).toBe(404);
    access.close();
    expect((await call(urlOf(access))).status).toBe(404);
    expect(seen).toHaveLength(1);
  });

  it('gives nothing to runs for others, or for nobody', async () => {
    await signIn(ANN);
    expect(connections.open(BO, 'shared')).toMatchObject({
      servers: [],
      notConnected: ['our-app'],
    });
    expect(connections.open(null, 'shared')).toMatchObject({
      servers: [],
      notConnected: [],
    });
    const slack = { ...ANN, platform: 'slack' };
    expect(connections.open(slack, 'direct').servers).toEqual([]);
  });

  it('renews a token once for requests at the same time', async () => {
    await signIn(ANN);
    const access = connections.open(ANN, 'direct');
    now += 850_000;
    const all = await Promise.all([1, 2, 3].map(() => call(urlOf(access))));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    const renewals = forms.filter((f) => f.grant_type === 'refresh_token');
    expect(renewals).toHaveLength(1);
    expect(renewals[0].refresh_token).toBe('refresh-1');
  });

  it('renews a token the service stopped accepting', async () => {
    await signIn(ANN);
    tokens.clear();
    const res = await call(urlOf(connections.open(ANN, 'direct')));
    expect(res.status).toBe(200);
    expect(seen[1].headers.authorization).toBe('Bearer access-2');
  });

  it('forgets a sign-in that was ended elsewhere, but not on a hiccup', async () => {
    await signIn(ANN);
    const access = connections.open(ANN, 'direct');
    now += 900_000;
    answers = [{ status: 503, error: 'busy' }];
    expect((await call(urlOf(access))).status).toBe(502);
    expect(connections.isConnected('our-app', ANN)).toBe(true);

    refreshWorks = false;
    const res = await call(urlOf(access));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('!connect our-app');
    expect(connections.isConnected('our-app', ANN)).toBe(false);
    expect(access.changed()).toBe(true);
  });

  it('needs a new sign-in when the service moves', async () => {
    await signIn(ANN);
    server = { ...server, url: `${origin}/elsewhere` };
    connections = connect();
    expect(connections.isConnected('our-app', ANN)).toBe(false);
    expect(connections.open(ANN, 'direct').servers).toEqual([]);
  });

  describe('commands', () => {
    const say = async (content: string, isGroup: boolean) => {
      const replies: string[] = [];
      const privately: string[] = [];
      _clearChatCommands();
      registerMemberConnectionCommands({
        connections,
        personOf: () => ANN,
        sendPrivately: (who) => {
          if (who.platform !== 'discord') return null;
          return async (text) => void privately.push(text);
        },
      });
      const claimed = dispatchChatCommand({
        chatJid: 'dc:1',
        msg: { content, sender: '1' } as never,
        isGroup,
        reply: async (text) => void replies.push(text),
      });
      // In a shared chat: the link, the note about it, and the result.
      await vi.waitFor(() =>
        expect(replies.length + privately.length).toBe(isGroup ? 3 : 1),
      );
      return { claimed, replies, privately };
    };

    it('keeps the code out of a shared chat', async () => {
      const { claimed, replies, privately } = await say('!connect', true);
      expect(claimed).toBe(true);
      expect(replies).toEqual(['I’ve sent you the link in private.']);
      expect(privately[0]).toContain('ABCD');
      expect(privately[1]).toContain('You’re signed in to our-app');
    });

    it('signs out', async () => {
      await signIn(ANN);
      const { replies } = await say('!disconnect our-app', false);
      expect(replies).toEqual(['I’m signed out of our-app for you.']);
      expect(connections.isConnected('our-app', ANN)).toBe(false);
    });

    it('asks which one it doesn’t know', async () => {
      const { replies } = await say('!connect something', false);
      expect(replies[0]).toBe('Which one? "!connect our-app"');
    });
  });
});
