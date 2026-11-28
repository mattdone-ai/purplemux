import { execFile } from 'child_process';
import { statSync } from 'fs';
import fs from 'fs/promises';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import Database from 'better-sqlite3';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainRouteLocks, resetRouteGlobals, serveLeaseRoutes, writeFixture } from '../api/leases-harness';

// The installed CLI against the real ledger routes, token checks and store.

const mockHome = vi.hoisted(() => ({ value: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('@/lib/tmux', () => ({
  hasSession: vi.fn(async () => true),
  listSessions: vi.fn(async () => []),
  workspaceSessionName: (wsId: string, paneId: string, tabId: string) => `pt-${wsId}-${paneId}-${tabId}`,
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));

const ENTRY = path.resolve('bin/purplemux.js');
const run = promisify(execFile);
const MIN = 60_000;

interface IResult { code: number; stdout: string; stderr: string }
let cliHome: string;

const cli = async (args: string[], env: Record<string, string>, input?: string): Promise<IResult> => {
  try {
    const child = run(process.execPath, [ENTRY, ...args], {
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', HOME: cliHome, NO_UPDATE_NOTIFIER: '1', ...env },
      maxBuffer: 16 * 1024 * 1024,
    });
    child.child.stdin?.end(input ?? '');
    const { stdout, stderr } = await child;
    return { code: 0, stdout, stderr };
  } catch (err) {
    const f = err as { code?: number; stdout?: string; stderr?: string };
    return { code: f.code ?? -1, stdout: f.stdout ?? '', stderr: f.stderr ?? '' };
  }
};

const event = (id: string, at: number, overrides: Record<string, unknown> = {}) => ({
  event_id: id, at, item_type: 'range', item_key: 'range:a:0123456789ab', kind: 'wait', wait_reason: 'not-armed', holder: 'lane-a',
  ...overrides,
});

const freePort = async (): Promise<number> => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
};

describe('purplemux ledger — the installed CLI against the real routes', () => {
  let server: { port: number; close: () => Promise<void> } | null = null;
  let orchA: Record<string, string>;
  let tokenFile: string;
  const spoolFile = () => path.join(cliHome, '.purplemux', 'ledger-spool', 'v2.jsonl');
  const storedEventIds = (): string[] => {
    const db = new Database(path.join(mockHome.value, '.purplemux', 'ledger.sqlite'), { readonly: true });
    try {
      return (db.prepare('SELECT event_id FROM events ORDER BY seq').all() as Array<{ event_id: string }>).map((row) => row.event_id);
    } finally {
      db.close();
    }
  };

  const serve = async () => {
    type THandler = (req: NextApiRequest, res: NextApiResponse) => unknown;
    const base = '@/pages/api/cli/workspaces/[workspaceId]/ledger';
    const handlers: Record<string, THandler> = {
      events: (await import(`${base}/events`)).default,
      items: (await import(`${base}/items`)).default,
      waits: (await import(`${base}/waits`)).default,
      experiments: (await import(`${base}/experiments/index`)).default,
      experiment: (await import(`${base}/experiments/[id]`)).default,
      extend: (await import(`${base}/experiments/[id]/extend`)).default,
      tokens: (await import(`${base}/tokens`)).default,
    };
    const route = (handler: THandler, query: Record<string, string>): THandler => (req, res) => {
      req.query = { ...req.query, ...query };
      return handler(req, res);
    };
    const routes: Record<string, THandler> = {};
    for (const ws of ['ws-a', 'ws-b']) {
      const at = `/api/cli/workspaces/${ws}/ledger`;
      routes[`${at}/events`] = route(handlers.events, { workspaceId: ws });
      routes[`${at}/items`] = route(handlers.items, { workspaceId: ws });
      routes[`${at}/waits`] = route(handlers.waits, { workspaceId: ws });
      routes[`${at}/experiments`] = route(handlers.experiments, { workspaceId: ws });
      routes[`${at}/experiments/EXP-1`] = route(handlers.experiment, { workspaceId: ws, id: 'EXP-1' });
      routes[`${at}/experiments/EXP-1/extend`] = route(handlers.extend, { workspaceId: ws, id: 'EXP-1' });
      routes[`${at}/tokens`] = route(handlers.tokens, { workspaceId: ws });
    }
    server = await serveLeaseRoutes(routes);
    return server.port;
  };

  beforeEach(async () => {
    vi.resetModules();
    resetRouteGlobals();
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-cli-ledger-srv-'));
    cliHome = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-cli-ledger-home-'));
    (await import('@/lib/ledger-store')).resetLedgerStoreForTests();
    delete (globalThis as Record<string, unknown>).__ptLedgerTokens;
    await writeFixture(mockHome.value, [
      { id: 'ws-a', name: 'alpha', tabs: [{ id: 'tab-a1', name: 'orchestrator a' }], orchestratorTabId: 'tab-a1' },
      { id: 'ws-b', name: 'beta', tabs: [{ id: 'tab-b1', name: 'orchestrator b' }], orchestratorTabId: 'tab-b1' },
    ]);
    const { ensureTabToken } = await import('@/lib/tab-token');
    const port = await serve();
    orchA = { PMUX_PORT: String(port), PMUX_TAB_TOKEN: await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-a1' }, 'pt-ws-a-pane-1-tab-a1') };
    tokenFile = path.join(cliHome, 'v2.token.json');
    const issued = await cli(['ledger', 'token', 'issue', '-w', 'ws-a', '--producer', 'v2', '--out', tokenFile], orchA);
    expect(issued.code, issued.stderr).toBe(0);
  });

  afterEach(async () => {
    await server?.close();
    server = null;
    (await import('@/lib/ledger-store')).resetLedgerStoreForTests();
    await drainRouteLocks();
    resetRouteGlobals();
    await fs.rm(mockHome.value, { recursive: true, force: true });
    await fs.rm(cliHome, { recursive: true, force: true });
  });

  it('token issue writes a 0600 file with the single scope ledger:emit on one workspace', async () => {
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await fs.readFile(tokenFile, 'utf-8'))).toMatchObject({ scope: 'ledger:emit', workspaceId: 'ws-a', producer: 'v2' });
    const defaulted = await cli(['ledger', 'token', 'issue', '-w', 'ws-a', '--producer', 'feed'], orchA);
    expect(defaulted.stdout).toContain(path.join(cliHome, '.purplemux', 'ledger-tokens', 'ws-a', 'feed.json'));
    const foreign = await cli(['ledger', 'token', 'issue', '-w', 'ws-b', '--producer', 'v2', '--out', path.join(cliHome, 'b.json')], orchA);
    expect(foreign.code).toBe(3);
    expect(foreign.stderr).toContain('forbidden');
    expect((await cli(['ledger', 'token', 'issue', '-w', 'ws-a', '--producer', '../x'], orchA)).code).toBe(2);
  });

  it('emit spools with the server stopped and exits 0; the next emit drains the spool first, in order (AC 5)', async () => {
    const now = Date.now();
    const down = { PMUX_PORT: String(await freePort()) };
    const first = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile, '--json', '@-'], down,
      JSON.stringify([event('s1', now - 30 * MIN), event('s2', now - 20 * MIN, { kind: 'clear', wait_reason: null })]));
    expect(first.code, first.stderr).toBe(0);
    expect(first.stderr).toMatch(/spooled 2 events to .*ledger-spool\/v2\.jsonl \(ECONNREFUSED\)/);
    const second = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], down,
      JSON.stringify(event('s3', now - 15 * MIN, { wait_reason: 'review-queue' })));
    expect(second.code).toBe(0);
    expect((await fs.readFile(spoolFile(), 'utf-8')).trim().split('\n').map((line) => JSON.parse(line).event_id)).toEqual(['s1', 's2', 's3']);
    expect(statSync(spoolFile()).mode & 0o777).toBe(0o600);

    const up = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA,
      `${JSON.stringify(event('n1', now - 5 * MIN, { kind: 'clear', wait_reason: null }))}\n`);
    expect(up.code, up.stderr).toBe(0);
    expect(up.stdout).toBe('ok accepted=4 duplicates=0 drained=3\n');
    expect(storedEventIds()).toEqual(['s1', 's2', 's3', 'n1']);
    await expect(fs.access(spoolFile())).rejects.toThrow();
    const replay = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA,
      JSON.stringify(event('n1', now - 5 * MIN, { kind: 'clear', wait_reason: null })));
    expect(replay.stdout).toBe('ok accepted=0 duplicates=1 drained=0\n');
    const reused = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify(event('n1', now - 5 * MIN)));
    expect(reused.code).toBe(3);
    expect(reused.stderr).toContain('ledger-event-conflict');
    expect(reused.stdout).toBe('ok accepted=0 duplicates=0 drained=0 rejected=1\n');
  });

  it('emit spools when the server gives no answer in 5 s', async () => {
    const silent = http.createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    try {
      const started = Date.now();
      const hung = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], { PMUX_PORT: String((silent.address() as AddressInfo).port) },
        JSON.stringify(event('t1', Date.now())));
      expect(hung.code).toBe(0);
      expect(hung.stderr).toContain('spooled 1 events');
      expect(hung.stderr).toContain('no answer in 5000 ms');
      expect(Date.now() - started).toBeGreaterThanOrEqual(5000);
    } finally {
      silent.closeAllConnections();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  }, 20_000);

  const rejectedFile = () => path.join(path.dirname(spoolFile()), 'v2.rejected.jsonl');
  const writeSpool = async (text: string) => {
    await fs.mkdir(path.dirname(spoolFile()), { recursive: true });
    await fs.writeFile(spoolFile(), text);
  };

  it('a refused new event is set aside alone: the rest is delivered, the event kept in rejected.jsonl, exit 2', async () => {
    const now = Date.now();
    const refused = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA,
      JSON.stringify([event('g1', now), event('r1', now, { wait_reason: 'lunch' }), event('g2', now, { kind: 'clear', wait_reason: null })]));
    expect(refused.code).toBe(2);
    expect(refused.stdout).toBe('ok accepted=2 duplicates=0 drained=0 rejected=1\n');
    expect(refused.stderr).toContain('ledger-reason-invalid');
    expect(refused.stderr).toContain('events[1].wait_reason: saw "lunch", expected one of review-queue');
    expect(storedEventIds()).toEqual(['g1', 'g2']);
    expect((await fs.readFile(rejectedFile(), 'utf-8')).trim().split('\n').map((line) => JSON.parse(line).event_id)).toEqual(['r1']);
    await expect(fs.access(spoolFile())).rejects.toThrow();
  });

  it('one refused event in a spooled batch moves alone to rejected.jsonl; the rest drains in order', async () => {
    const now = Date.now();
    await writeSpool([event('s1', now - 3000), event('sbad', now - 2000, { kind: 'nap' }), event('s2', now - 1000, { kind: 'clear', wait_reason: null })]
      .map((e) => `${JSON.stringify(e)}\n`).join(''));
    const drained = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify(event('n1', now, { wait_reason: 'owner' })));
    expect(drained.code, drained.stderr).toBe(0);
    expect(drained.stdout).toBe('ok accepted=3 duplicates=0 drained=2 rejected=1\n');
    expect(storedEventIds()).toEqual(['s1', 's2', 'n1']);
    expect((await fs.readFile(rejectedFile(), 'utf-8')).trim().split('\n').map((line) => JSON.parse(line).event_id)).toEqual(['sbad']);
    await expect(fs.access(spoolFile())).rejects.toThrow();
  });

  it('a corrupt line inside the spool stops the drain and names the line; a torn last line is dropped', async () => {
    const now = Date.now();
    await writeSpool(`${JSON.stringify(event('s1', now))}\nnot json\n${JSON.stringify(event('s2', now))}\n`);
    const stopped = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify(event('n1', now)));
    expect(stopped.code).toBe(0);
    expect(stopped.stderr).toContain('line 2 is not JSON; nothing was drained and 1 events were appended');
    expect((await fs.readFile(spoolFile(), 'utf-8')).trim().split('\n')).toHaveLength(4);
    await expect(fs.access(path.join(mockHome.value, '.purplemux', 'ledger.sqlite'))).rejects.toThrow();

    await writeSpool(`${JSON.stringify(event('t1', now))}\n{"event_id":"tor`);
    const torn = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify(event('t2', now, { kind: 'clear', wait_reason: null })));
    expect(torn.code, torn.stderr).toBe(0);
    expect(torn.stdout).toBe('ok accepted=2 duplicates=0 drained=1\n');
    expect(storedEventIds()).toEqual(['t1', 't2']);
    await expect(fs.access(spoolFile())).rejects.toThrow();
  });

  it('an emit during a slow drain appends under the file lock and loses nothing', async () => {
    const now = Date.now();
    const { default: events } = await import('@/pages/api/cli/workspaces/[workspaceId]/ledger/events');
    const slow = await serveLeaseRoutes({
      '/api/cli/workspaces/ws-a/ledger/events': async (req, res) => {
        await new Promise((resolve) => setTimeout(resolve, 4000));
        req.query = { ...req.query, workspaceId: 'ws-a' };
        return events(req, res);
      },
    });
    try {
      await writeSpool(`${JSON.stringify(event('s1', now - 4000))}\n`);
      const slowEnv = { PMUX_PORT: String(slow.port) };
      const draining = cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], slowEnv,
        JSON.stringify(event('a1', now - 3000, { kind: 'clear', wait_reason: null })));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const during = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], slowEnv,
        JSON.stringify(event('b1', now - 2000, { wait_reason: 'owner' })));
      expect(during.code).toBe(0);
      expect(during.stderr).toContain('another emit of v2 is draining');
      const first = await draining;
      expect(first.code, first.stderr).toBe(0);
      expect(first.stdout).toBe('ok accepted=2 duplicates=0 drained=1\n');
      expect((await fs.readFile(spoolFile(), 'utf-8')).trim().split('\n').map((line) => JSON.parse(line).event_id)).toEqual(['b1']);
    } finally {
      await slow.close();
    }
    const last = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA,
      JSON.stringify(event('c1', now - 1000, { kind: 'clear', wait_reason: null })));
    expect(last.stdout).toBe('ok accepted=2 duplicates=0 drained=1\n');
    expect(storedEventIds()).toEqual(['s1', 'a1', 'b1', 'c1']);
  }, 20_000);

  // The spool never drained after a good send: a producer that runs each emit under a time bound killed any drain
  // longer than it, and the drain committed only at its end, so every delivered line stayed and was sent again, and the
  // killed emit's drain lock sent the next emit down the append-only path. Each delivered batch now moves an offset at once.
  const spooled = (prefix: string, count: number, at: number) =>
    Array.from({ length: count }, (_, i) => `${JSON.stringify(event(`${prefix}${String(i).padStart(4, '0')}`, at + i, { item_key: `range:a:${String(i).padStart(12, '0')}` }))}\n`).join('');
  const spoolIds = async () => (await fs.readFile(spoolFile(), 'utf-8')).split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line).event_id);
  const offsetFile = () => path.join(path.dirname(spoolFile()), 'v2.offset.json');

  it('a delivered spooled batch leaves the spool at once: an emit killed mid-drain keeps what it sent', async () => {
    const now = Date.now() - 10 * MIN;
    await writeSpool(spooled('k', 600, now));
    const { default: events } = await import('@/pages/api/cli/workspaces/[workspaceId]/ledger/events');
    let calls = 0;
    let firstDone: () => void = () => {};
    const delivered = new Promise<void>((resolve) => { firstDone = resolve; });
    const hangs = await serveLeaseRoutes({
      '/api/cli/workspaces/ws-a/ledger/events': async (req, res) => {
        calls += 1;
        if (calls > 1) return new Promise(() => {}); // the second batch never answers: the caller's bound kills the emit
        req.query = { ...req.query, workspaceId: 'ws-a' };
        await events(req, res);
        setTimeout(firstDone, 300);
        return undefined;
      },
    });
    try {
      const child = execFile(process.execPath, [ENTRY, 'ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile],
        { env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', HOME: cliHome, NO_UPDATE_NOTIFIER: '1', PMUX_PORT: String(hangs.port) } });
      child.stdin?.end(JSON.stringify(event('f1', now + 700, { kind: 'clear', wait_reason: null })));
      await delivered;
      child.kill('SIGKILL');
      await new Promise((resolve) => child.on('exit', resolve));
    } finally {
      await hangs.close();
    }
    expect(storedEventIds()).toHaveLength(500);
    expect(JSON.parse(await fs.readFile(offsetFile(), 'utf-8')).offset).toBeGreaterThan(0);
    await fs.rm(path.join(path.dirname(spoolFile()), 'v2.drain.lock'), { recursive: true, force: true }); // the killed emit's lock, as if stale
    const next = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify(event('f2', now + 800, { kind: 'clear', wait_reason: null })));
    expect(next.code, next.stderr).toBe(0);
    expect(next.stdout).toBe('ok accepted=101 duplicates=0 drained=100\n');
    const ids = storedEventIds();
    expect(ids).toHaveLength(601);
    expect(ids.slice(0, 600)).toEqual(Array.from({ length: 600 }, (_, i) => `k${String(i).padStart(4, '0')}`));
    expect(ids[600]).toBe('f2');
    await expect(fs.access(spoolFile())).rejects.toThrow();
    await expect(fs.access(offsetFile())).rejects.toThrow();
  }, 30_000);

  it('an emit stops starting spooled batches after its budget: the sent batch leaves, the rest and the fresh events wait in order', async () => {
    const now = Date.now() - 10 * MIN;
    await writeSpool(spooled('b', 600, now));
    const budget = { ...orchA, PMUX_LEDGER_DRAIN_BUDGET_MS: '1' };
    const first = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], budget, JSON.stringify(event('f1', now + 700, { kind: 'clear', wait_reason: null })));
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toBe('ok accepted=500 duplicates=0 drained=500\n');
    expect(first.stderr).toContain('spooled 101 events');
    expect(first.stderr).toContain('drain budget of 1 ms ran out');
    const left = await spoolIds();
    expect(left).toHaveLength(101);
    expect(left[0]).toBe('b0500');
    expect(left[100]).toBe('f1');
    const second = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify(event('f2', now + 800, { kind: 'clear', wait_reason: null })));
    expect(second.stdout).toBe('ok accepted=102 duplicates=0 drained=101\n');
    expect(storedEventIds().slice(-3)).toEqual(['b0599', 'f1', 'f2']);
    await expect(fs.access(spoolFile())).rejects.toThrow();
  }, 30_000);

  it('past the cap, the tail of the spool is set aside in a dated file with a count line; nothing is dropped', async () => {
    const now = Date.now() - 10 * MIN;
    const text = spooled('c', 40, now);
    await writeSpool(text);
    const cap = String(Buffer.byteLength(text.split('\n').slice(0, 10).join('\n')) + 1); // ten lines fit, at the line's edge
    const capped = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], { ...orchA, PMUX_LEDGER_SPOOL_CAP_BYTES: cap },
      JSON.stringify(event('f1', now + 100, { kind: 'clear', wait_reason: null })));
    expect(capped.code, capped.stderr).toBe(0);
    expect(capped.stderr).toMatch(/set aside 30 spooled events \(\d+ bytes\) past the spool cap of \d+ bytes to .*v2\.set-aside-\d{8}T\d{6}Z\.jsonl/);
    expect(capped.stdout).toBe('ok accepted=11 duplicates=0 drained=10\n');
    const dir = path.dirname(spoolFile());
    const asideName = (await fs.readdir(dir)).find((name) => name.startsWith('v2.set-aside-'));
    expect(asideName).toBeDefined();
    const aside = (await fs.readFile(path.join(dir, asideName!), 'utf-8')).trim().split('\n').map((line) => JSON.parse(line).event_id);
    expect(statSync(path.join(dir, asideName!)).mode & 0o777).toBe(0o600);
    expect([...storedEventIds().slice(0, 10), ...aside]).toEqual(Array.from({ length: 40 }, (_, i) => `c${String(i).padStart(4, '0')}`));
    await expect(fs.access(spoolFile())).rejects.toThrow();
  });

  it('a spool longer than one window drains over several emits, in order; the fresh events queue after it', async () => {
    const now = Date.now() - 10 * MIN;
    const text = spooled('w', 30, now);
    await writeSpool(text);
    const window = { ...orchA, PMUX_LEDGER_SPOOL_WINDOW_BYTES: String(Math.ceil(Buffer.byteLength(text) / 3)) };
    const runs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const done = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], window,
        JSON.stringify(event(`f${i}`, now + 100 + i, { kind: 'clear', wait_reason: null })));
      expect(done.code, done.stderr).toBe(0);
      runs.push(done.stdout);
    }
    expect(runs.slice(0, 3).every((out) => /^ok accepted=\d+ duplicates=0 drained=\d+\n$/.test(out))).toBe(true);
    const drained = runs.map((out) => Number(/drained=(\d+)/.exec(out)?.[1] ?? -1));
    expect(drained[0]).toBeGreaterThan(0);
    expect(drained[0]).toBeLessThan(30); // one window, not the whole spool
    expect(drained.reduce((a, b) => a + b, 0)).toBe(33); // the 30 spooled, and f0-f2, which waited behind them in the spool
    const ids = storedEventIds();
    expect(ids.filter((id) => id.startsWith('w'))).toEqual(Array.from({ length: 30 }, (_, i) => `w${String(i).padStart(4, '0')}`));
    expect(ids.indexOf('w0029')).toBeLessThan(ids.indexOf('f0'));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.startsWith('f')).sort()).toEqual(['f0', 'f1', 'f2', 'f3']);
  }, 30_000);

  it('a bad line past a saved offset is named by its line after that offset', async () => {
    const now = Date.now() - 10 * MIN;
    const first = `${JSON.stringify(event('o1', now))}\n`;
    await writeSpool(`${first}${JSON.stringify(event('o2', now + 1))}\nnot json\n`);
    const stat = statSync(spoolFile());
    await fs.writeFile(offsetFile(), JSON.stringify({ dev: stat.dev, ino: stat.ino, offset: Buffer.byteLength(first) }));
    const stopped = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify(event('n1', now + 2)));
    expect(stopped.code).toBe(0);
    expect(stopped.stderr).toContain(`line 2 after offset ${Buffer.byteLength(first)} is not JSON; nothing was drained and 1 events were appended`);
  });

  it.skipIf(process.getuid?.() === 0)('a spool that cannot be read never loses the fresh events: they are appended, and a later emit drains both', async () => {
    const now = Date.now() - 10 * MIN;
    await writeSpool(spooled('u', 3, now));
    await fs.chmod(spoolFile(), 0o200);
    const blocked = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify(event('f1', now + 10, { kind: 'clear', wait_reason: null })));
    expect(blocked.code, blocked.stderr).toBe(0);
    expect(blocked.stderr).toContain('cannot read');
    expect(blocked.stderr).toContain('nothing was drained and 1 events were appended');
    await fs.chmod(spoolFile(), 0o600);
    const later = await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify(event('f2', now + 20, { kind: 'clear', wait_reason: null })));
    expect(later.stdout).toBe('ok accepted=5 duplicates=0 drained=4\n');
    expect(storedEventIds()).toEqual(['u0000', 'u0001', 'u0002', 'f1', 'f2']);
  });

  it('emit refuses a token file for another workspace before it sends', async () => {
    const wrong = await cli(['ledger', 'emit', '-w', 'ws-b', '--token-file', tokenFile], orchA, JSON.stringify(event('x', Date.now())));
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain('--token-file emits for ws-a, not ws-b');
  });

  it('show, waits and experiments read with --token-file alone; the host CLI credential gets the scope refusal', async () => {
    const now = Date.now();
    expect((await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify([
      event('t0', now - 20 * MIN, { kind: 'open', wait_reason: null }), event('t1', now - 20 * MIN),
    ]))).code).toBe(0);
    const port = orchA.PMUX_PORT;
    // A shell with no tab in its environment (an ssh command, a timer): only the host's own files.
    await fs.mkdir(path.join(cliHome, '.purplemux'), { recursive: true });
    await fs.writeFile(path.join(cliHome, '.purplemux', 'port'), port);
    await fs.writeFile(path.join(cliHome, '.purplemux', 'cli-token'), (await import('@/lib/cli-token')).getCliToken());
    const refusal = 'Workspace read access is out of scope. Use coordinator notes or local human controls.';
    for (const args of [['ledger', 'show', '-w', 'ws-a', '--open', '--json'], ['ledger', 'waits', '-w', 'ws-a', '--json']]) {
      const host = await cli(args, {});
      expect(host.code, args[1]).toBe(3);
      expect(host.stdout, args[1]).toBe('');
      expect(host.stderr, args[1]).toContain(refusal);
      const own = await cli([...args, '--token-file', tokenFile], {});
      expect(own.code, own.stderr).toBe(0);
      expect(JSON.parse(own.stdout).workspaceId).toBe('ws-a');
    }
    const shown = JSON.parse((await cli(['ledger', 'show', '-w', 'ws-a', '--open', '--json', '--token-file', tokenFile], {})).stdout);
    expect(shown.items.map((item: { itemKey: string }) => item.itemKey)).toEqual(['range:a:0123456789ab']);
    const waits = JSON.parse((await cli(['ledger', 'waits', '-w', 'ws-a', '--json', '--token-file', tokenFile], {})).stdout);
    expect(waits.totals.openItems).toBe(1);
    // The token file wins over a tab's own token too, so the read is the token's and nothing else.
    expect((await cli(['ledger', 'show', '-w', 'ws-a', '--json', '--token-file', tokenFile], orchA)).code).toBe(0);
    const wrong = await cli(['ledger', 'show', '-w', 'ws-b', '--token-file', tokenFile], {});
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain('--token-file reads ws-a, not ws-b');
    const experiments = await cli(['ledger', 'experiments', '-w', 'ws-a', '--json', '--token-file', tokenFile], {});
    expect(experiments.code, experiments.stderr).toBe(0);
    expect(JSON.parse(experiments.stdout)).toEqual({ workspaceId: 'ws-a', experiments: [] });
    const missing = await cli(['ledger', 'waits', '-w', 'ws-a', '--token-file', path.join(cliHome, 'absent.json')], {});
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('--token-file: cannot read');
  });

  it('a shell with no tab issues its workspace\'s own ledger token from the host files and reads with it (the deploy acceptance\'s path)', async () => {
    const port = orchA.PMUX_PORT;
    await fs.mkdir(path.join(cliHome, '.purplemux'), { recursive: true });
    await fs.writeFile(path.join(cliHome, '.purplemux', 'port'), port);
    await fs.writeFile(path.join(cliHome, '.purplemux', 'cli-token'), (await import('@/lib/cli-token')).getCliToken());
    const wsToken = (await import('@/lib/workspace-token')).getWorkspaceToken('ws-a');
    await fs.writeFile(path.join(cliHome, '.purplemux', 'workspace-tokens.json'), JSON.stringify({ 'ws-a': wsToken }));
    const reader = path.join(cliHome, 'acc-reader.json');
    const issued = await cli(['ledger', 'token', 'issue', '-w', 'ws-a', '--producer', 'acc-reader', '--out', reader], {});
    expect(issued.code, issued.stderr).toBe(0);
    expect((await cli(['ledger', 'show', '-w', 'ws-a', '--type', 'seat', '--json'], {})).code).toBe(3);
    const read = await cli(['ledger', 'show', '-w', 'ws-a', '--type', 'seat', '--json', '--token-file', reader], {});
    expect(read.code, read.stderr).toBe(0);
    expect(JSON.parse(read.stdout)).toMatchObject({ workspaceId: 'ws-a', items: [] });
  });

  it('show, waits and experiments read and write through the routes (AC 9)', async () => {
    const now = Date.now();
    await cli(['ledger', 'emit', '-w', 'ws-a', '--token-file', tokenFile], orchA, JSON.stringify([
      event('e0', now - 40 * MIN, { kind: 'open', wait_reason: null }),
      event('e1', now - 40 * MIN), event('e2', now - 10 * MIN, { kind: 'clear', wait_reason: null }),
      event('e3o', now - 5 * MIN, { item_type: 'gate', item_key: 'gate:t:1', kind: 'open', wait_reason: null, holder: 'host-1' }),
      event('e3', now - 5 * MIN, { item_type: 'gate', item_key: 'gate:t:1', wait_reason: 'gate-slot', holder: 'host-1' }),
    ]));
    const show = await cli(['ledger', 'show', '-w', 'ws-a', '--open'], orchA);
    expect(show.code, show.stderr).toBe(0);
    expect(show.stdout).toMatch(/^ledger ws-a: 2 items\nITEM\s+TYPE\s+STATE\s+WAITING ON\s+FOR\s+HOLDER\s+CLOSED\n/);
    expect(show.stdout).toMatch(/gate:t:1\s+gate\s+—\s+gate-slot\s+5m\s+host-1\s+—/);
    const json = JSON.parse((await cli(['ledger', 'show', '-w', 'ws-a', '--type', 'gate', '--json'], orchA)).stdout);
    expect(json.items.map((item: { itemKey: string }) => item.itemKey)).toEqual(['gate:t:1']);
    const waits = await cli(['ledger', 'waits', '-w', 'ws-a', '--since', String(now - 60 * MIN)], orchA);
    expect(waits.code, waits.stderr).toBe(0);
    expect(waits.stdout).toMatch(/not-armed\s+30m\s+1\s+30m\s+30m\s+0\s+0m/);
    expect(waits.stdout).toMatch(/total\s+30m\s+1/);
    expect((await cli(['ledger', 'waits', '-w', 'ws-a', '--by', 'colour'], orchA)).code).toBe(2);

    const spec = path.join(cliHome, 'exp.json');
    await fs.writeFile(spec, JSON.stringify({ hypothesis: 'one gate outside the lock', stage: 'land', metric: 'lock-hours', min_days: 3, max_days: 7 }));
    const opened = await cli(['ledger', 'experiment', 'open', '-w', 'ws-a', '--json', `@${spec}`], orchA);
    expect(opened.stdout).toBe('opened EXP-1 (stage land, metric lock-hours)\n');
    expect((await cli(['ledger', 'experiment', 'open', '-w', 'ws-a', '--json', `@${spec}`], orchA)).code).toBe(3);
    expect((await cli(['ledger', 'experiment', 'list', '-w', 'ws-a'], orchA)).stdout).toMatch(/EXP-1\s+land\s+lock-hours\s+\S+\s+active\s+one gate/);
    const extend = ['ledger', 'experiment', 'extend', '-w', 'ws-a', 'EXP-1', '--days', '3', '--evidence', 'still noisy'];
    const extended = await cli(extend, orchA);
    expect(extended.stdout, extended.stderr).toBe('extended EXP-1 by 3 days: ends by day 10\n');
    expect((await cli(['ledger', 'experiment', 'list', '-w', 'ws-a'], orchA)).stdout).toMatch(/EXP-1\s+land\s+lock-hours\s+\S+\s+active, extended \+3d\s+one gate/);
    const twice = await cli(extend, orchA);
    expect(twice.code).toBe(3);
    expect(twice.stderr).toMatch(/extended once already/);
    expect((await cli(['ledger', 'experiment', 'extend', '-w', 'ws-a', 'EXP-1', '--days', 'x', '--evidence', 'e'], orchA)).code).toBe(2);
    expect((await cli(['ledger', 'experiment', 'extend', '-w', 'ws-a', 'EXP-1', '--days', '3'], orchA)).code).toBe(2);
    const closed = await cli(['ledger', 'experiment', 'close', '-w', 'ws-a', 'EXP-1', '--verdict', 'keep', '--evidence', 'lock hours fell'], orchA);
    expect(closed.stdout).toBe('closed EXP-1: keep\n');
    const list = JSON.parse((await cli(['ledger', 'experiments', '-w', 'ws-a', '--json'], orchA)).stdout);
    expect(list.experiments).toEqual([expect.objectContaining({ id: 'EXP-1', verdict: 'keep', evidence: 'lock hours fell' })]);
  });
});
