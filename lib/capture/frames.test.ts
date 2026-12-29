import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureSettings, RawEvent } from '@/lib/session/types';
import { DebuggerManager } from './debugger';
import { FrameCapture } from './frames';

const T0 = 1_700_000_000_000;
const settings = {
  redactionEnabled: true,
  customRedaction: { headerNames: [], bodyKeyPatterns: [], urlParamPatterns: [] },
  inlineBodyCapBytes: 65_536,
  captureApiSpec: true,
} as unknown as CaptureSettings;

let events: RawEvent[];
let frames: FrameCapture;
let since: number;
let paused: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  events = [];
  since = T0;
  paused = false;
  frames = new FrameCapture({
    emit: (raw) => events.push(raw),
    getSettings: () => settings,
    sessionStart: () => T0,
    paused: () => paused,
    since: () => since,
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const net = (session: string, name: string, params: object) =>
  frames.handle(1, session, `Network.${name}`, { ...params });
const logEntry = (id: string, url: string, timestamp = T0) => ({
  entry: {
    source: 'network',
    level: 'error',
    text: 'Failed to load resource: the server responded with a status of 500 ()',
    url,
    networkRequestId: id,
    timestamp,
  },
});
async function request(session: string, id: string, url: string): Promise<void> {
  net(session, 'requestWillBeSent', {
    requestId: id,
    type: 'Fetch',
    request: { url, method: 'POST', headers: {}, postData: 'card=SECRET' },
  });
  net(session, 'responseReceived', { requestId: id, hasExtraInfo: false, response: { url, status: 500, headers: {} } });
  net(session, 'loadingFinished', { requestId: id });
  await vi.advanceTimersByTimeAsync(0);
}
const requests = () => events.filter((e): e is RawEvent<'net-request'> => e.type === 'net-request');
const errors = () => events.filter((e): e is RawEvent<'error'> => e.type === 'error').map((e) => e.payload.message);

describe('FrameCapture', () => {
  it('keeps two iframes that use the same request ID apart, and never records a body', async () => {
    await request('A', '7.1', 'https://pay.test/a');
    await request('B', '7.1', 'https://bank.test/b');
    expect(requests().map((e) => [e.payload.method, e.payload.url, e.payload.status])).toEqual([
      ['POST', 'https://pay.test/a', 500],
      ['POST', 'https://bank.test/b', 500],
    ]);
    expect(JSON.stringify(events)).not.toContain('SECRET');
    expect(requests()[0]!.payload.responseBody).toEqual({ present: false });
  });

  it('records console errors and exceptions, but not the ones from before the recording or a pause', () => {
    const send = (text: string, timestamp: number) => {
      frames.handle(1, 'A', 'Runtime.exceptionThrown', { timestamp, exceptionDetails: { text } });
      frames.handle(1, 'A', 'Log.entryAdded', { entry: { source: 'other', level: 'error', text: `log ${text}`, timestamp } });
    };
    send('old', T0 - 1);
    send('new', T0);
    since = T0 + 1000;
    send('paused', T0 + 999);
    expect(errors()).toEqual(['new', 'log new']);
  });

  it('names the URL of a request that failed before the iframe was joined', () => {
    // No start was seen, so there is no request record with an invented method.
    net('A', 'responseReceived', { requestId: '9', hasExtraInfo: false, response: { url: 'https://pay.test/early', status: 500, headers: {} } });
    net('A', 'loadingFinished', { requestId: '9' });
    frames.handle(1, 'A', 'Log.entryAdded', logEntry('9', "https://pay.test/early/O'Brien?%74oken=SECRET"));
    expect(requests()).toEqual([]);
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toContain('status of 500 () https://pay.test/early');
    expect(errors()[0]).not.toContain('SECRET');
  });

  it.each([true, false])('never records the fragment of a log entry URL (redaction: %s)', (redactionEnabled) => {
    settings.redactionEnabled = redactionEnabled;
    const url = "https://pay.test/O'Brien?a=1#%74oken=SECRET";
    frames.handle(1, 'A', 'Log.entryAdded', logEntry('9', url));
    // A message about the document itself: here the URL becomes the source.
    frames.handle(1, 'A', 'Log.entryAdded', {
      entry: { source: 'recommendation', level: 'warning', text: 'hint', url, lineNumber: 3, timestamp: T0 },
    });
    frames.flushOpen();
    settings.redactionEnabled = true;
    expect(errors()).toEqual([expect.stringMatching(/ https:\/\/pay\.test\/O'Brien\?a=1$/)]);
    expect(events[1]!.payload).toMatchObject({ text: 'hint', source: "https://pay.test/O'Brien?a=1:3" });
    expect(JSON.stringify(events)).not.toContain('SECRET');
  });

  it.each([true, false])('never records a URL fragment from any field of an event (redaction: %s)', (redactionEnabled) => {
    settings.redactionEnabled = redactionEnabled;
    const url = "https://pay.test/a#code=SECRET':12:345678";
    const stackTrace = { callFrames: [{ functionName: 'pay', url, lineNumber: 3, columnNumber: 5 }] };
    const stack = `Error: at ${url}\n    at pay (${url}:3:5)`;
    frames.handle(1, 'A', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: T0,
      args: [{ type: 'object', description: stack }, { type: 'object', value: { nested: [url] } }],
      stackTrace,
    });
    const thrown = { exception: { type: 'object', description: stack } };
    frames.handle(1, 'A', 'Runtime.exceptionThrown', { timestamp: T0, exceptionDetails: { ...thrown, stackTrace } });
    frames.handle(1, 'A', 'Runtime.exceptionThrown', { timestamp: T0, exceptionDetails: thrown });
    frames.handle(1, 'A', 'Log.entryAdded', {
      entry: { source: 'javascript', level: 'error', text: `Access to '${url}' was blocked`, args: [{ value: url }], stackTrace, timestamp: T0 },
    });
    net('A', 'webSocketCreated', { requestId: 'ws', url });
    net('A', 'requestWillBeSent', { requestId: 'r', request: { url, method: 'GET', headers: {} }, documentURL: url });
    net('A', 'loadingFailed', { requestId: 'r', errorText: `net::ERR_FAILED ${url}` });
    frames.flushOpen();
    settings.redactionEnabled = true;
    expect(events).toHaveLength(6);
    expect(JSON.stringify(events)).not.toMatch(/SECRET|345678/);
    expect(events[0]!.payload).toMatchObject({ source: 'https://pay.test/a:3' });
    // The line and column stay, both from call frames and from a stack in a text.
    for (const event of events.slice(1, 3)) expect(event.payload).toMatchObject({ stack: '    at pay (https://pay.test/a:3:5)' });
  });

  it('records an entry once when Chrome replays it to several iframes or after the main page', () => {
    frames.handle(1, 'A', 'Log.entryAdded', logEntry('1', 'https://pay.test/x'));
    frames.handle(1, 'B', 'Log.entryAdded', logEntry('1', 'https://pay.test/x'));
    frames.noteLog(1, logEntry('2', 'https://shop.test/main'));
    frames.handle(1, 'B', 'Log.entryAdded', logEntry('2', 'https://shop.test/main'));
    expect(errors()).toHaveLength(1);
  });

  it('saves an open socket without its messages when the iframe goes away', () => {
    net('A', 'webSocketCreated', { requestId: 'ws', url: 'wss://pay.test/live' });
    net('A', 'webSocketFrameReceived', { requestId: 'ws', response: { opcode: 1, payloadData: 'SECRET' } });
    frames.detach('A');
    frames.flushOpen();
    expect(requests()).toHaveLength(1);
    expect(requests()[0]!.payload).toMatchObject({ url: 'wss://pay.test/live', wsFrames: [] });
  });

  it('drops a request or socket seen during a pause, also when it ends later', async () => {
    const start = (id: string) =>
      net('A', 'requestWillBeSent', { requestId: id, request: { url: `https://pay.test/${id}`, method: 'GET', headers: {} } });
    start('before');
    paused = true;
    start('during');
    net('A', 'webSocketCreated', { requestId: 'ws', url: 'wss://pay.test/live' });
    net('A', 'dataReceived', { requestId: 'before' });
    paused = false;
    for (const id of ['before', 'during']) net('A', 'loadingFailed', { requestId: id, errorText: 'net::ERR_FAILED' });
    frames.flushOpen();
    expect(requests().map((e) => e.payload.url)).toEqual(['https://pay.test/before']);
  });

  it('never gives a redirect the status or headers of a hop from a pause', () => {
    const headers = (hop: string) => ({ requestId: 'r', statusCode: 302, headers: { hop } });
    const start = (url: string, redirect?: object) =>
      net('A', 'requestWillBeSent', { requestId: 'r', request: { url, method: 'GET', headers: {} }, ...redirect });
    paused = true;
    start('https://pay.test/b');
    paused = false;
    net('A', 'requestWillBeSentExtraInfo', headers('b'));
    net('A', 'responseReceivedExtraInfo', headers('b'));
    start('https://pay.test/c', { redirectResponse: { status: 302, headers: {} }, redirectHasExtraInfo: true });
    net('A', 'loadingFailed', { requestId: 'r', errorText: 'net::ERR_FAILED' });
    expect(requests()).toEqual([]);
  });

  it('never records a header, also not from a redirect', async () => {
    const headers = { Location: '/cb?token=SECRET#SECRET', Refresh: '0;url=/?token=SECRET', Referer: 'https://pay.test/?token=SECRET' };
    const start = (path: string, redirect?: object) =>
      net('A', 'requestWillBeSent', { requestId: 'r', request: { url: `https://pay.test/${path}`, method: 'GET', headers }, ...redirect });
    net('A', 'requestWillBeSentExtraInfo', { requestId: 'r', headers });
    start('a');
    net('A', 'responseReceivedExtraInfo', { requestId: 'r', statusCode: 302, headers });
    start('b', { redirectResponse: { status: 302, headers }, redirectHasExtraInfo: true });
    net('A', 'responseReceived', { requestId: 'r', hasExtraInfo: true, response: { status: 200, headers } });
    net('A', 'loadingFinished', { requestId: 'r' });
    await vi.advanceTimersByTimeAsync(0);
    net('A', 'responseReceivedExtraInfo', { requestId: 'r', statusCode: 200, headers });
    expect(requests().map((e) => [e.payload.url, e.payload.status])).toEqual([['https://pay.test/a', 302], ['https://pay.test/b', 200]]);
    expect(JSON.stringify(events)).not.toContain('SECRET');
  });

  it('keeps the status of an error response that CORS hides from the page', () => {
    net('A', 'requestWillBeSent', { requestId: 'r', request: { url: 'https://api.test/', method: 'GET', headers: {} } });
    net('A', 'responseReceivedExtraInfo', { requestId: 'r', statusCode: 500, headers: {} });
    net('A', 'loadingFailed', { requestId: 'r', errorText: 'net::ERR_FAILED' });
    expect(requests()[0]!.payload).toMatchObject({ status: 500, failed: true });
  });

  it('holds no data of ended or paused requests in a long recording', async () => {
    for (let i = 0; i < 6000; i++) {
      paused = i % 3 === 0;
      net('A', 'requestWillBeSentExtraInfo', { requestId: `${i}`, headers: {} });
      net('A', 'requestWillBeSent', { requestId: `${i}`, request: { url: `https://pay.test/${i}`, method: 'GET', headers: {} } });
      net('A', 'webSocketCreated', { requestId: `ws${i}`, url: 'wss://pay.test/' });
      if (i % 3 === 1) paused = true;
      net('A', 'responseReceived', { requestId: `${i}`, hasExtraInfo: true, response: { status: 200, headers: {} } });
      paused = false;
      net('A', i % 2 ? 'loadingFinished' : 'loadingFailed', { requestId: `${i}` });
      net('A', 'webSocketClosed', { requestId: `ws${i}` });
      net('A', 'responseReceivedExtraInfo', { requestId: `${i}`, statusCode: 500, headers: {} });
      frames.handle(1, 'A', 'Log.entryAdded', logEntry(`${i}`, 'https://pay.test/'));
    }
    await vi.advanceTimersByTimeAsync(0);
    const { frames: map, seenLogs } = frames as unknown as { frames: Map<string, any>; seenLogs: Set<string> };
    const { running, network } = map.get('A');
    expect([running.size, network.pending.size, network.httpChains.size]).toEqual([0, 0, 0]);
    expect(seenLogs.size).toBe(5000);
    expect(requests().filter((e) => !e.payload.websocket)).toHaveLength(2000);
  });

  it('drops a socket that closes or fails during a pause, but keeps one that only gets messages', () => {
    for (const id of ['closed', 'failed', 'open']) net('A', 'webSocketCreated', { requestId: id, url: `wss://pay.test/${id}` });
    paused = true;
    net('A', 'webSocketClosed', { requestId: 'closed' });
    net('A', 'webSocketFrameError', { requestId: 'failed', errorMessage: 'bad frame' });
    net('A', 'webSocketFrameReceived', { requestId: 'open', response: { opcode: 1, payloadData: 'SECRET' } });
    paused = false;
    frames.flushOpen();
    expect(requests().map((e) => e.payload.url)).toEqual(['wss://pay.test/open']);
  });

  it.each([
    ['the iframe goes away', () => frames.detach('A')],
    ['the iframe around it goes away', () => frames.detach('outer')],
    ['the debugger leaves the tab', () => frames.detach(1)],
    ['the recording stops', () => frames.flushOpen()],
  ])('saves a held console message when %s, and not in a later recording', (_when, end) => {
    frames.attach('outer', 1);
    frames.attach('A', 'outer');
    frames.attach('other', 2);
    frames.handle(1, 'A', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: T0,
      args: [{ type: 'string', value: 'card declined' }],
    });
    end();
    expect(events).toMatchObject([{ type: 'console', payload: { text: 'card declined' } }]);
    expect((frames as unknown as { frames: Map<string, unknown> }).frames.has('other')).toBe(true);
    frames.reset();
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(1);
  });
});

describe('DebuggerManager iframes', () => {
  function setup(answer: (method: string) => 'ok' | 'fail' | 'hang') {
    const sent: { sessionId?: string; method: string; params?: Record<string, unknown> }[] = [];
    let fire!: (source: object, method: string, params?: object) => void;
    const runtime: { lastError?: { message: string } } = {};
    vi.stubGlobal('chrome', {
      runtime,
      debugger: {
        onEvent: { addListener: (fn: typeof fire) => (fire = fn) },
        onDetach: { addListener: () => {} },
        attach: (_t: object, _v: string, cb: () => void) => cb(),
        sendCommand: (target: { sessionId?: string }, method: string, params: never, cb: (r?: object) => void) => {
          sent.push({ sessionId: target.sessionId, method, params });
          const result = answer(method);
          if (result === 'hang') return;
          if (result === 'fail') runtime.lastError = { message: 'nope' };
          cb({});
          delete runtime.lastError;
        },
      },
    });
    return { dbg: new DebuggerManager(), sent, fire: (...a: Parameters<typeof fire>) => fire(...a) };
  }

  it.each(['fail', 'hang'] as const)('still records the page when joining iframes %ss', async (result) => {
    const { dbg, sent } = setup((method) => (method === 'Target.setAutoAttach' ? result : 'ok'));
    await dbg.attach(1);
    expect(dbg.isAttached(1)).toBe(true);
    expect(sent.at(-1)).toMatchObject({ method: 'Target.setAutoAttach', params: { waitForDebuggerOnStart: false } });
  });

  it('sets up a nested iframe without waiting for any answer, and tags its events', async () => {
    const { dbg, sent, fire } = setup(() => 'ok');
    await dbg.attach(1);
    const seen: unknown[] = [];
    dbg.onEvent((tabId, method, _params, sessionId) => seen.push([tabId, method, sessionId]));
    sent.length = 0;
    fire({ tabId: 1, sessionId: 'outer' }, 'Target.attachedToTarget', { sessionId: 'inner', targetInfo: { type: 'iframe' } });
    expect(sent.map((c) => [c.sessionId, c.method])).toEqual([
      ['inner', 'Network.enable'],
      ['inner', 'Target.setAutoAttach'],
      ['inner', 'Runtime.enable'],
      ['inner', 'Log.enable'],
    ]);
    fire({ tabId: 1, sessionId: 'inner' }, 'Runtime.exceptionThrown', {});
    fire({ tabId: 1 }, 'Runtime.exceptionThrown', {});
    expect(seen).toEqual([
      [1, 'Target.attachedToTarget', 'outer'],
      [1, 'Runtime.exceptionThrown', 'inner'],
      [1, 'Runtime.exceptionThrown', undefined],
    ]);
  });
});
