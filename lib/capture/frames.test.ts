import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CaptureSettings,
  ConsolePayload,
  ErrorPayload,
  NetRequestPayload,
  RawEvent,
} from '@/lib/session/types';
import { makeDefaultSettings } from '@/lib/session/settings';
import { FrameCaptureManager, originOf } from './frames';

describe('FrameCaptureManager', () => {
  let emitted: RawEvent[];
  let settings: CaptureSettings;
  let paused: boolean;
  let minTs: number;
  let frames: FrameCaptureManager;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_010_000);
    emitted = [];
    settings = { ...makeDefaultSettings(), captureApiSpec: true };
    paused = false;
    minTs = 1_700_000_000_000;
    frames = new FrameCaptureManager({
      emit: (raw) => emitted.push(raw),
      getSettings: () => settings,
      sessionStart: () => minTs,
      isPaused: () => paused,
      minTimestamp: () => minTs,
    });
  });

  afterEach(() => {
    frames.reset();
    vi.useRealTimers();
  });

  it('extracts only http/https origins and never paths, queries, or opaque origins', () => {
    expect(originOf('https://pay.example.com/checkout?card=4242#step2')).toBe('https://pay.example.com');
    expect(originOf('http://bank.test:8080/auth')).toBe('http://bank.test:8080');
    expect(originOf('about:blank')).toBeUndefined();
    expect(originOf('data:text/html,hi')).toBeUndefined();
    expect(originOf('null')).toBeUndefined();
    expect(originOf('')).toBeUndefined();
  });

  it('keeps the same requestId and repeated console messages in two frames completely separate', () => {
    frames.attach(1, 's-pay', { type: 'iframe', targetId: 't-pay', url: 'https://pay.test/form' });
    frames.attach(1, 's-bank', { type: 'iframe', targetId: 't-bank', url: 'https://bank.test/3ds' });

    for (const [sid, host] of [['s-pay', 'pay.test'], ['s-bank', 'bank.test']] as const) {
      frames.handleEvent(1, sid, 'Network.requestWillBeSent', {
        requestId: 'shared-id',
        request: { method: 'GET', url: `https://${host}/api`, headers: {} },
      });
      frames.handleEvent(1, sid, 'Network.responseReceived', {
        requestId: 'shared-id',
        response: { status: 500, headers: {} },
      });
      frames.handleEvent(1, sid, 'Network.loadingFinished', { requestId: 'shared-id' });
      frames.handleEvent(1, sid, 'Runtime.consoleAPICalled', {
        type: 'error',
        timestamp: 1_700_000_005_000,
        args: [{ type: 'string', value: 'same error' }],
      });
    }

    vi.advanceTimersByTime(1_000);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    const logs = emitted.filter((e) => e.type === 'console').map((e) => e.payload as ConsolePayload);

    expect(nets).toHaveLength(2);
    expect(nets.map((n) => [n.frame, n.url])).toEqual([
      ['https://pay.test', 'https://pay.test/api'],
      ['https://bank.test', 'https://bank.test/api'],
    ]);
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => [l.frame, l.text, l.repeat])).toEqual([
      ['https://pay.test', 'same error', undefined],
      ['https://bank.test', 'same error', undefined],
    ]);
  });

  it('never records request, response, or WebSocket message bodies even with API-spec capture enabled', async () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/checkout' });

    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: 'pay-post',
      request: {
        method: 'POST',
        url: 'https://pay.test/charge?token=URL_SECRET&step=1',
        headers: { Authorization: 'Bearer HDR_SECRET', 'content-type': 'application/json' },
        postData: '{"card":"4242424242424242","note":"REQUEST_SECRET"}',
      },
      type: 'XHR',
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'pay-post',
      response: { status: 200, headers: { 'content-type': 'application/json' }, mimeType: 'application/json' },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'pay-post' });

    frames.handleEvent(1, 's-pay', 'Network.webSocketCreated', {
      requestId: 'ws-1',
      url: 'wss://pay.test/ws',
    });
    frames.handleEvent(1, 's-pay', 'Network.webSocketFrameSent', {
      requestId: 'ws-1',
      response: { opcode: 1, payloadData: 'WS_BODY_SECRET' },
    });
    frames.flushAll();
    await frames.waitForEmits();

    const serialized = JSON.stringify(emitted);
    expect(serialized).not.toContain('4242424242424242');
    expect(serialized).not.toContain('REQUEST_SECRET');
    expect(serialized).not.toContain('WS_BODY_SECRET');
    expect(serialized).not.toContain('URL_SECRET');
    expect(serialized).not.toContain('HDR_SECRET');

    const post = emitted.find((e) => (e.payload as NetRequestPayload).requestId === 'pay-post')!.payload as NetRequestPayload;
    expect(post.frame).toBe('https://pay.test');
    expect(post.requestBody).toEqual({ present: false });
    expect(post.responseBody).toEqual({ present: false });
    expect(post.url).toContain('step=1');
    expect(post.requestHeaders.find((h) => h.name.toLowerCase() === 'authorization')?.value).toBe('«redacted»');

    const ws = emitted.find((e) => (e.payload as NetRequestPayload).websocket)!.payload as NetRequestPayload;
    expect(ws.frame).toBe('https://pay.test');
    expect(ws.wsFrames).toHaveLength(1);
    expect(ws.wsFrames![0]).toMatchObject({ dir: 'sent', opcode: 1 });
    expect(ws.wsFrames![0]!.text).toBeUndefined();
    expect(ws.wsFrames![0]!.truncated).toBeUndefined();
  });

  it('drops replayed console, exception, and log entries older than minTimestamp and stamps survivors with their original at', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    const oldTs = minTs - 1;
    const newTs = minTs + 500;

    frames.handleEvent(1, 's-pay', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: oldTs,
      args: [{ type: 'string', value: 'old console' }],
    });
    frames.handleEvent(1, 's-pay', 'Runtime.exceptionThrown', {
      timestamp: oldTs,
      exceptionDetails: { exception: { description: 'Error: old exception' } },
    });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: { level: 'error', timestamp: oldTs, text: 'old log' },
    });

    frames.handleEvent(1, 's-pay', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: newTs,
      args: [{ type: 'string', value: 'new console' }],
    });
    frames.handleEvent(1, 's-pay', 'Runtime.exceptionThrown', {
      timestamp: newTs + 10,
      exceptionDetails: { exception: { description: 'Error: new exception' } },
    });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: { level: 'error', timestamp: newTs + 20, text: 'new log' },
    });
    frames.flushAll();

    expect(emitted).toHaveLength(3);
    expect(emitted.map((e) => [e.type, e.at, (e.payload as ConsolePayload | ErrorPayload).frame])).toEqual([
      ['console', newTs, 'https://pay.test'],
      ['error', newTs + 10, 'https://pay.test'],
      ['error', newTs + 20, 'https://pay.test'],
    ]);
  });

  it('resolves empty initial origin from default executionContextCreated and ignores non-default contexts', () => {
    frames.attach(1, 's-pay', { type: 'iframe', targetId: 't-pay', url: '' });
    frames.handleEvent(1, 's-pay', 'Runtime.executionContextCreated', {
      context: { origin: 'https://wrong.test', auxData: { isDefault: false } },
    });
    frames.handleEvent(1, 's-pay', 'Runtime.executionContextCreated', {
      context: { origin: 'https://pay.test', auxData: { isDefault: true } },
    });
    frames.handleEvent(1, 's-pay', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: minTs + 100,
      args: [{ type: 'string', value: 'from context' }],
    });
    // Same-site sub-iframe document request must NOT overwrite parent frame origin.
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: 'sub-doc',
      frameId: 'child-same-site',
      type: 'Document',
      request: { method: 'GET', url: 'https://other.test/embed', headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'sub-doc',
      response: { status: 200, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: minTs + 200,
      args: [{ type: 'string', value: 'still pay' }],
    });
    frames.flushAll();

    expect(emitted.filter((e) => e.type === 'console').map((e) => (e.payload as ConsolePayload).frame)).toEqual([
      'https://pay.test',
      'https://pay.test',
    ]);
    const subDoc = emitted.find((e) => (e.payload as NetRequestPayload).requestId === 'sub-doc')!.payload as NetRequestPayload;
    expect(subDoc.frame).toBe('https://pay.test');
  });

  it('skips and counts requests whose requestWillBeSent was never seen', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'mid-flight',
      response: { status: 500, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'mid-flight' });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'bare-finish' });
    frames.flushAll();

    expect(emitted).toHaveLength(0);
    expect(frames.skippedRequestCount).toBe(2);
  });

  it('flushes completed frame requests blocked on missing ExtraInfo after 5 seconds', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: 'blocked-extra',
      request: { method: 'GET', url: 'https://pay.test/api', headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'blocked-extra',
      hasExtraInfo: true,
      response: { status: 200, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'blocked-extra' });

    vi.advanceTimersByTime(4_999);
    expect(emitted).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.payload).toMatchObject({
      frame: 'https://pay.test',
      url: 'https://pay.test/api',
      status: 200,
      responseBody: { present: false },
    });
  });

  it('flushes pending console messages and requests when a frame detaches and keeps flushing other frames if one throws', () => {
    let throwOnce = true;
    const flaky = new FrameCaptureManager({
      emit: (raw) => {
        if (throwOnce && (raw.payload as ConsolePayload).frame === 'https://bad.test') {
          throwOnce = false;
          throw new Error('emit boom');
        }
        emitted.push(raw);
      },
      getSettings: () => settings,
      sessionStart: () => minTs,
      isPaused: () => paused,
      minTimestamp: () => minTs,
    });

    flaky.attach(1, 's-bad', { type: 'iframe', url: 'https://bad.test/' });
    flaky.attach(1, 's-good', { type: 'iframe', url: 'https://good.test/' });

    flaky.handleEvent(1, 's-bad', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: minTs + 100,
      args: [{ type: 'string', value: 'bad pending' }],
    });
    flaky.handleEvent(1, 's-good', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: minTs + 100,
      args: [{ type: 'string', value: 'good pending' }],
    });
    flaky.handleEvent(1, 's-good', 'Network.requestWillBeSent', {
      requestId: 'r-good',
      request: { method: 'GET', url: 'https://good.test/data', headers: {} },
    });
    flaky.handleEvent(1, 's-good', 'Network.responseReceived', {
      requestId: 'r-good',
      response: { status: 200, headers: {} },
    });

    flaky.detach('s-bad');
    flaky.detach('s-good');

    expect(flaky.size).toBe(0);
    expect(emitted.map((e) => e.type)).toEqual(['console', 'net-request']);
    expect(emitted[0]!.payload).toMatchObject({ frame: 'https://good.test', text: 'good pending' });
    expect(emitted[1]!.payload).toMatchObject({ frame: 'https://good.test', status: 200, responseBody: { present: false } });
  });

  // --- Review regression tests (items 1 to 6) ---

  it('1. skips and counts a WebSocket whose webSocketCreated was never seen', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.handleEvent(1, 's-pay', 'Network.webSocketFrameSent', {
      requestId: 'ws-orphan',
      response: { opcode: 1, payloadData: 'hi' },
    });
    frames.handleEvent(1, 's-pay', 'Network.webSocketFrameReceived', {
      requestId: 'ws-orphan',
      response: { opcode: 1, payloadData: 'hello' },
    });
    frames.handleEvent(1, 's-pay', 'Network.webSocketClosed', { requestId: 'ws-orphan' });
    frames.flushAll();

    expect(emitted).toHaveLength(0);
    expect(frames.skippedRequestCount).toBe(1);
  });

  it('2. drops frame console, exception, and log events that arrive while paused', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    paused = true;
    frames.handleEvent(1, 's-pay', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: minTs + 100,
      args: [{ type: 'string', value: 'paused console' }],
    });
    frames.handleEvent(1, 's-pay', 'Runtime.exceptionThrown', {
      timestamp: minTs + 110,
      exceptionDetails: { exception: { description: 'Error: paused exception' } },
    });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: { level: 'error', timestamp: minTs + 120, text: 'paused log' },
    });
    // Resume within the 1s console repeat window.
    vi.advanceTimersByTime(200);
    paused = false;
    vi.advanceTimersByTime(1_000);
    frames.flushAll();

    expect(emitted).toHaveLength(0);
  });

  it('3. labels events from a sandboxed iframe with opaque origin "null" as "unknown"', () => {
    frames.attach(1, 's-sandbox', { type: 'iframe', targetId: 't-sb', url: 'about:blank' });
    frames.handleEvent(1, 's-sandbox', 'Runtime.executionContextCreated', {
      context: { origin: 'null', auxData: { isDefault: true } },
    });
    frames.handleEvent(1, 's-sandbox', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: minTs + 100,
      args: [{ type: 'string', value: 'sandbox console' }],
    });
    frames.handleEvent(1, 's-sandbox', 'Network.requestWillBeSent', {
      requestId: 'sb-req',
      request: { method: 'GET', url: 'https://pay.test/api', headers: {} },
    });
    frames.handleEvent(1, 's-sandbox', 'Network.responseReceived', {
      requestId: 'sb-req',
      response: { status: 500, headers: {} },
    });
    frames.flushAll();

    const log = emitted.find((e) => e.type === 'console')!.payload as ConsolePayload;
    const net = emitted.find((e) => e.type === 'net-request')!.payload as NetRequestPayload;
    expect(log.frame).toBe('unknown');
    expect(net.frame).toBe('unknown');
  });

  it('4. does not relabel earlier requests when a Document navigation starts, and tags Document redirects by their own URL origins', () => {
    frames.attach(1, 's-pay', { type: 'iframe', targetId: 't-pay', url: 'https://pay.test/checkout' });
    // Earlier XHR stays open (waiting) when the Document navigation starts.
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: 'old-xhr',
      request: { method: 'GET', url: 'https://pay.test/status', headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'old-xhr',
      response: { status: 200, headers: {} },
    });
    // Navigation starts (before executionContextCreated for the new page) and redirects to bank.test.
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: 'doc-nav',
      frameId: 't-pay',
      type: 'Document',
      request: { method: 'GET', url: 'https://pay.test/redirect', headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: 'doc-nav',
      frameId: 't-pay',
      type: 'Document',
      request: { method: 'GET', url: 'https://bank.test/challenge', headers: {} },
      redirectResponse: { status: 302, headers: { Location: 'https://bank.test/challenge' } },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'doc-nav',
      response: { status: 200, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: minTs + 100,
      args: [{ type: 'string', value: 'still old context' }],
    });
    frames.flushAll();

    const oldXhr = emitted.find((e) => (e.payload as NetRequestPayload).requestId === 'old-xhr')!.payload as NetRequestPayload;
    const docHops = emitted
      .filter((e) => (e.payload as NetRequestPayload).requestId === 'doc-nav')
      .map((e) => e.payload as NetRequestPayload);
    const log = emitted.find((e) => e.type === 'console')!.payload as ConsolePayload;

    expect(oldXhr.frame).toBe('https://pay.test');
    expect(docHops.map((h) => [h.url, h.frame])).toEqual([
      ['https://pay.test/redirect', 'https://pay.test'],
      ['https://bank.test/challenge', 'https://bank.test'],
    ]);
    expect(log.frame).toBe('https://pay.test');
  });

  it('5. computes rehydrate frameMinTimestamp just after the newest stored event', async () => {
    const mod = (await import('./frames')) as unknown as {
      nextFrameMinTimestamp?: (startedAt: number, events: ReadonlyArray<{ t: number }>) => number;
    };
    expect(typeof mod.nextFrameMinTimestamp).toBe('function');
    expect(mod.nextFrameMinTimestamp!(1_000_000, [])).toBe(1_000_000);
    expect(
      mod.nextFrameMinTimestamp!(1_000_000, [{ t: 200 }, { t: 1_500 }, { t: 800 }]),
    ).toBe(1_001_501);
  });

  it('6. deletes httpChains entries when skipping a request with orphaned ExtraInfo and counts it once', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSentExtraInfo', {
      requestId: 'orphan-extra',
      headers: { 'X-Orphan': '1' },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'orphan-extra' });

    // Second shape: responseReceived with hasExtraInfo: false leaves queued ExtraInfo unconsumed.
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSentExtraInfo', {
      requestId: 'orphan-extra-2',
      headers: { 'X-Orphan': '2' },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'orphan-extra-2',
      hasExtraInfo: false,
      response: { status: 500, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'orphan-extra-2' });

    const sessionMap = (frames as unknown as {
      sessions: Map<string, { network: { httpChains: Map<string, unknown> } }>;
    }).sessions;
    const chains = sessionMap.get('s-pay')!.network.httpChains;
    expect(chains.size).toBe(0);
    expect(frames.skippedRequestCount).toBe(2);

    // Flushing afterwards must not double-count.
    frames.flushAll();
    expect(frames.skippedRequestCount).toBe(2);
  });

  // --- Rule 13: opaque origin navigation ---

  it('13. switches frame label to "unknown" when navigating to an opaque origin', () => {
    frames.attach(1, 's-nav', { type: 'iframe', targetId: 't-nav', url: 'https://pay.test/start' });
    frames.handleEvent(1, 's-nav', 'Runtime.executionContextCreated', {
      context: { origin: 'null', auxData: { isDefault: true } },
    });
    frames.handleEvent(1, 's-nav', 'Runtime.consoleAPICalled', {
      type: 'error',
      timestamp: minTs + 100,
      args: [{ type: 'string', value: 'after opaque nav' }],
    });
    frames.flushAll();

    const log = emitted.find((e) => e.type === 'console')!.payload as ConsolePayload;
    expect(log.frame).toBe('unknown');
  });

  // --- Recovery tests (rules 1 to 8) ---

  it('recovers a failed request from only a Log.entryAdded status entry without inventing method/timing/body', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    const ts = minTs + 200;
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/charge?token=URL_SECRET&step=2',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'log-only-1',
        timestamp: ts,
      },
    });

    // The log entry itself is still recorded as an error event immediately.
    expect(emitted.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(0);

    vi.advanceTimersByTime(4_999);
    expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(0);

    vi.advanceTimersByTime(1);
    const nets = emitted.filter((e) => e.type === 'net-request');
    expect(nets).toHaveLength(1);
    expect(nets[0]!.at).toBe(ts);
    const p = nets[0]!.payload as NetRequestPayload;
    expect(p).toMatchObject({
      requestId: 'log-only-1',
      method: 'UNKNOWN',
      partial: true,
      status: 500,
      frame: 'https://pay.test',
      responseBody: { present: false },
    });
    expect(p.url).toContain('step=2');
    expect(p.url).not.toContain('URL_SECRET');
    expect(p.timing).toBeUndefined();
    expect(p.requestBody).toBeUndefined();
  });

  it('recovers a net::ERR_ entry and does not invent status/error when text has neither', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/dropped',
        text: 'Failed to load resource: net::ERR_CONNECTION_RESET',
        networkRequestId: 'err-code-1',
        timestamp: minTs + 100,
      },
    });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/mystery',
        text: 'Failed to load resource',
        networkRequestId: 'no-code-1',
        timestamp: minTs + 110,
      },
    });

    vi.advanceTimersByTime(5_000);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(nets).toHaveLength(2);
    const dropped = nets.find((n) => n.requestId === 'err-code-1')!;
    expect(dropped).toMatchObject({
      method: 'UNKNOWN',
      partial: true,
      failed: true,
      failureReason: 'net::ERR_CONNECTION_RESET',
    });
    expect(dropped.status).toBeUndefined();

    const mystery = nets.find((n) => n.requestId === 'no-code-1')!;
    expect(mystery).toMatchObject({ method: 'UNKNOWN', partial: true });
    expect(mystery.status).toBeUndefined();
    expect(mystery.failed).toBeUndefined();
    expect(mystery.failureReason).toBeUndefined();
  });

  it('recovers from only Network events (missing requestWillBeSent) when URL is known, and skips when URL is absent', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'net-only-1',
      response: { url: 'https://pay.test/api/fail', status: 500, headers: { 'x-test': '1' } },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'net-only-1' });
    // Missing URL completely: must skip and count once.
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'no-url',
      response: { status: 500, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'no-url' });

    vi.advanceTimersByTime(5_000);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(nets).toHaveLength(1);
    expect(nets[0]).toMatchObject({
      requestId: 'net-only-1',
      method: 'UNKNOWN',
      partial: true,
      url: 'https://pay.test/api/fail',
      status: 500,
      responseBody: { present: false },
    });
    expect(nets[0]!.timing).toBeUndefined();
    expect(nets[0]!.requestBody).toBeUndefined();
    expect(frames.skippedRequestCount).toBe(1);
  });

  it('merges log before Network and Network before log into exactly one record, never overwriting a full POST with GET/UNKNOWN', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    // Order 1: log before partial Network events (responseReceived + loadingFailed).
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/order1',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'order-1',
        timestamp: minTs + 100,
      },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'order-1',
      response: { url: 'https://pay.test/order1', status: 500, headers: { 'content-type': 'application/json' }, mimeType: 'application/json' },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'order-1' });

    // Order 2: log before full requestWillBeSent for a POST.
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/post',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'order-2',
        timestamp: minTs + 110,
      },
    });
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: 'order-2',
      request: { method: 'POST', url: 'https://pay.test/post', headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'order-2',
      response: { url: 'https://pay.test/post', status: 500, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'order-2' });

    // Order 3: full request emitted BEFORE live Log.entryAdded arrives.
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: 'order-3',
      request: { method: 'POST', url: 'https://pay.test/post3', headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'order-3',
      response: { url: 'https://pay.test/post3', status: 500, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'order-3' });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/post3',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'order-3',
        timestamp: minTs + 120,
      },
    });

    // Two distinct failed requests to the SAME URL with different IDs stay separate.
    for (const rid of ['dup-a', 'dup-b']) {
      frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
        entry: {
          source: 'network',
          level: 'error',
          url: 'https://pay.test/same-url',
          text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
          networkRequestId: rid,
          timestamp: minTs + 130,
        },
      });
    }

    vi.advanceTimersByTime(5_000);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(nets.map((n) => n.requestId).sort()).toEqual(['dup-a', 'dup-b', 'order-1', 'order-2', 'order-3']);

    const o1 = nets.find((n) => n.requestId === 'order-1')!;
    expect(o1).toMatchObject({ partial: true, method: 'UNKNOWN', status: 500, mime: 'application/json' });
    const o2 = nets.find((n) => n.requestId === 'order-2')!;
    expect(o2.method).toBe('POST');
    expect(o2.partial).toBeUndefined();
    const o3 = nets.find((n) => n.requestId === 'order-3')!;
    expect(o3.method).toBe('POST');
    expect(o3.partial).toBeUndefined();
  });

  it('ignores log recovery entries older than minTimestamp, arriving while paused, or belonging to a parent Document request', () => {
    const api = frames as unknown as { noteDocumentRequest?: (tabId: number, requestId: string) => void };
    expect(typeof api.noteDocumentRequest).toBe('function');
    api.noteDocumentRequest!(1, 'PARENT_DOC_ID');

    frames.attach(1, 's-pay', { type: 'iframe', targetId: 't-pay', url: 'https://pay.test/' });
    // Old replayed entry
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: { source: 'network', level: 'error', url: 'https://pay.test/old', text: 'Failed to load resource: the server responded with a status of 500', networkRequestId: 'old-id', timestamp: minTs - 1 },
    });
    // Parent document navigation replayed in frame session
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: { source: 'network', level: 'error', url: 'https://pay.test/doc500', text: 'Failed to load resource: the server responded with a status of 500', networkRequestId: 'PARENT_DOC_ID', timestamp: minTs + 100 },
    });
    // Arriving while paused
    paused = true;
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: { source: 'network', level: 'error', url: 'https://pay.test/paused', text: 'Failed to load resource: the server responded with a status of 500', networkRequestId: 'paused-id', timestamp: minTs + 200 },
    });
    paused = false;

    vi.advanceTimersByTime(5_000);
    expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(0);
  });

  it('flushes pending recovered requests on frame close and stop before the 5s timer without duplicating', () => {
    frames.attach(1, 's-a', { type: 'iframe', url: 'https://pay.test/' });
    frames.attach(1, 's-b', { type: 'iframe', url: 'https://bank.test/' });
    frames.handleEvent(1, 's-a', 'Log.entryAdded', {
      entry: { source: 'network', level: 'error', url: 'https://pay.test/a', text: 'Failed to load resource: the server responded with a status of 500', networkRequestId: 'rec-a', timestamp: minTs + 100 },
    });
    frames.handleEvent(1, 's-b', 'Log.entryAdded', {
      entry: { source: 'network', level: 'error', url: 'https://bank.test/b', text: 'Failed to load resource: the server responded with a status of 502', networkRequestId: 'rec-b', timestamp: minTs + 100 },
    });

    frames.detach('s-a');
    frames.flushAll();
    vi.advanceTimersByTime(5_000);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(nets.map((n) => [n.requestId, n.status])).toEqual([
      ['rec-a', 500],
      ['rec-b', 502],
    ]);
  });

  it('emits at most one gap warning per tab and origin, caps at 10, suppresses while stopping, and delivers paused warnings on resume', () => {
    const api = frames as unknown as {
      reportGap?: (gap: { tabId: number; sessionId?: string; reason: 'frame' | 'auto-attach' }) => void;
      setStopping?: (stopping: boolean) => void;
      flushPausedWarnings?: () => void;
    };
    expect(typeof api.reportGap).toBe('function');

    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    // Duplicate for same tab+origin emits only once.
    api.reportGap!({ tabId: 1, sessionId: 's-pay', reason: 'frame' });
    api.reportGap!({ tabId: 1, sessionId: 's-pay', reason: 'frame' });
    expect(emitted.filter((e) => e.type === 'session-note')).toHaveLength(1);
    expect((emitted[0]!.payload as { text: string }).text).toContain('https://pay.test');

    // Warning during pause is delivered once on resume.
    paused = true;
    frames.attach(1, 's-paused', { type: 'iframe', url: 'https://paused.test/' });
    api.reportGap!({ tabId: 1, sessionId: 's-paused', reason: 'frame' });
    expect(emitted.filter((e) => e.type === 'session-note')).toHaveLength(1);
    paused = false;
    api.flushPausedWarnings!();
    expect(emitted.filter((e) => e.type === 'session-note')).toHaveLength(2);

    // Cap at 10 total across the recording.
    for (let i = 0; i < 15; i++) {
      frames.attach(1, `s-${i}`, { type: 'iframe', url: `https://f${i}.test/` });
      api.reportGap!({ tabId: 1, sessionId: `s-${i}`, reason: 'frame' });
    }
    expect(emitted.filter((e) => e.type === 'session-note')).toHaveLength(10);

    // Stopping suppresses warnings.
    frames.reset();
    emitted.length = 0;
    api.setStopping!(true);
    frames.attach(1, 's-stop', { type: 'iframe', url: 'https://stop.test/' });
    api.reportGap!({ tabId: 1, sessionId: 's-stop', reason: 'frame' });
    expect(emitted.filter((e) => e.type === 'session-note')).toHaveLength(0);
  });

  it('recovers from Log.entryAdded even when bare loadingFinished or loadingFailed arrives first or after', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    // Bare loadingFinished before Log.entryAdded
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'fin-before-log' });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/fin-before-log',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'fin-before-log',
        timestamp: minTs + 100,
      },
    });
    // Bare loadingFailed before Log.entryAdded
    frames.handleEvent(1, 's-pay', 'Network.loadingFailed', { requestId: 'fail-before-log', errorText: 'net::ERR_EMPTY_RESPONSE' });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/fail-before-log',
        text: 'Failed to load resource: net::ERR_EMPTY_RESPONSE',
        networkRequestId: 'fail-before-log',
        timestamp: minTs + 120,
      },
    });
    // Log.entryAdded before bare loadingFinished
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/log-before-fin',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'log-before-fin',
        timestamp: minTs + 140,
      },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'log-before-fin' });

    frames.flushAll();
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(nets.map((n) => [n.requestId, n.method, n.partial, n.status ?? n.failureReason])).toEqual([
      ['fin-before-log', 'UNKNOWN', true, 500],
      ['fail-before-log', 'UNKNOWN', true, 'net::ERR_EMPTY_RESPONSE'],
      ['log-before-fin', 'UNKNOWN', true, 500],
    ]);
    expect(frames.skippedRequestCount).toBe(0);
  });

  // --- Review problem 1: lost recovered requests (12 tests: a/b x log/no-log x timer/stop/detach) ---

  const recoveryCases = [
    { name: 'a. unread 500 response without loadingFinished', hasExtraInfo: false, sendFinish: false },
    { name: 'b. 500 response with hasExtraInfo and loadingFinished but missing ExtraInfo', hasExtraInfo: true, sendFinish: true },
  ] as const;
  const logModes = [
    { name: 'without log entry', withLog: false },
    { name: 'with log entry', withLog: true },
  ] as const;
  const endings = ['timer', 'stop', 'detach'] as const;

  for (const rc of recoveryCases) {
    for (const lm of logModes) {
      for (const ending of endings) {
        it(`1. recovers ${rc.name} ${lm.name} ended by ${ending} in one timer interval`, () => {
          const reqId = `lost-${rc.hasExtraInfo ? 'b' : 'a'}-${lm.withLog ? 'log' : 'nolog'}-${ending}`;
          frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
          frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
            requestId: reqId,
            hasExtraInfo: rc.hasExtraInfo,
            response: {
              url: `https://pay.test/api/${reqId}`,
              status: 500,
              headers: { 'cache-control': 'no-store' },
            },
          });
          if (rc.sendFinish) {
            frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: reqId });
          }
          if (lm.withLog) {
            frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
              entry: {
                source: 'network',
                level: 'error',
                url: `https://pay.test/api/${reqId}`,
                text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
                networkRequestId: reqId,
                timestamp: minTs + 500,
              },
            });
          }

          if (ending === 'timer') {
            vi.advanceTimersByTime(5_000);
          } else if (ending === 'stop') {
            frames.flushAll();
          } else {
            frames.detach('s-pay');
          }

          // Must emit once immediately on that single ending (no second 5s timer), and never duplicate later.
          const first = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
          expect(first).toHaveLength(1);
          expect(first[0]).toMatchObject({
            requestId: reqId,
            method: 'UNKNOWN',
            url: `https://pay.test/api/${reqId}`,
            status: 500,
            partial: true,
            frame: 'https://pay.test',
            responseBody: { present: false },
          });

          vi.advanceTimersByTime(10_000);
          frames.flushAll();
          expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(1);
        });
      }
    }
  }

  // --- Review problems 2 & 3: cross-frame log entry ownership keyed by tab + requestId ---

  it('2. records a replayed log entry and its request only once across same-site different origins (pay.test and login.pay.test)', () => {
    const ts = minTs + 300;
    const entry = {
      source: 'network',
      level: 'error',
      url: 'https://pay.test/charge',
      text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
      networkRequestId: 'shared-tab-req-1',
      timestamp: ts,
    };

    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', { entry });

    frames.attach(1, 's-login', { type: 'iframe', url: 'https://login.pay.test/' });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', { entry });

    vi.advanceTimersByTime(5_000);
    const errors = emitted.filter((e) => e.type === 'error').map((e) => e.payload as ErrorPayload);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.frame).toBe('https://pay.test');
    expect(nets).toHaveLength(1);
    expect(nets[0]).toMatchObject({
      requestId: 'shared-tab-req-1',
      status: 500,
      partial: true,
      frame: 'https://pay.test',
    });
  });

  it('2. deduplicates replayed log entries by tab and requestId even when frame origins are "unknown"', () => {
    const entry = {
      source: 'network',
      level: 'error',
      url: 'https://pay.test/opaque',
      text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
      networkRequestId: 'opaque-req-1',
      timestamp: minTs + 350,
    };

    frames.attach(1, 's-u1', { type: 'iframe', url: 'about:blank' });
    frames.attach(1, 's-u2', { type: 'iframe', url: 'about:blank' });
    frames.handleEvent(1, 's-u1', 'Log.entryAdded', { entry });
    frames.handleEvent(1, 's-u2', 'Log.entryAdded', { entry });

    vi.advanceTimersByTime(5_000);
    const errors = emitted.filter((e) => e.type === 'error').map((e) => e.payload as ErrorPayload);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.frame).toBe('unknown');
    expect(nets).toHaveLength(1);
    expect(nets[0]!.frame).toBe('unknown');
  });

  it('3. ignores a log entry completely in a second session when its networkRequestId is already known from start or response', () => {
    const ts = minTs + 400;
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.attach(1, 's-login', { type: 'iframe', url: 'https://login.pay.test/' });

    // Owned via start (requestWillBeSent).
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: 'owned-start',
      request: { method: 'POST', url: 'https://pay.test/start', headers: {} },
    });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/start',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'owned-start',
        timestamp: ts,
      },
    });

    // Owned via response (responseReceived without start).
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: 'owned-resp',
      response: { url: 'https://pay.test/resp', status: 500, headers: {} },
    });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/resp',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'owned-resp',
        timestamp: ts + 10,
      },
    });

    vi.advanceTimersByTime(5_000);
    frames.flushAll();
    expect(emitted.filter((e) => e.type === 'error')).toHaveLength(0);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(nets.map((n) => [n.requestId, n.frame, n.partial])).toEqual([
      ['owned-resp', 'https://pay.test', true],
    ]);
  });

  it('3. deduplicates log entries without networkRequestId by exact timestamp, source, level, url, and text across sessions', () => {
    const base = {
      source: 'security',
      level: 'error',
      url: 'https://pay.test/page',
      text: 'Blocked mixed content',
      timestamp: minTs + 400.25,
    };

    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.attach(1, 's-login', { type: 'iframe', url: 'https://login.pay.test/' });

    // Same entry in second frame is ignored.
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', { entry: base });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', { entry: { ...base } });
    // Any field difference is treated as a distinct entry.
    frames.handleEvent(1, 's-login', 'Log.entryAdded', { entry: { ...base, timestamp: base.timestamp + 0.25 } });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', { entry: { ...base, source: 'network' } });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', { entry: { ...base, level: 'warning' } });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', { entry: { ...base, url: 'https://pay.test/other' } });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', { entry: { ...base, text: 'Other message' } });

    frames.flushAll();
    const errors = emitted.filter((e) => e.type === 'error').map((e) => e.payload as ErrorPayload);
    const consoles = emitted.filter((e) => e.type === 'console').map((e) => e.payload as ConsolePayload);
    expect(errors).toHaveLength(5);
    expect(errors.filter((e) => e.frame === 'https://pay.test')).toHaveLength(1);
    expect(errors.filter((e) => e.frame === 'https://login.pay.test')).toHaveLength(4);
    expect(consoles).toHaveLength(1);
    expect(consoles[0]!.frame).toBe('https://login.pay.test');
  });

  it('3. handles the same log entry twice in the same session and keeps two different requests to the same URL', () => {
    const ts = minTs + 450;
    const unlinked = {
      source: 'security',
      level: 'error',
      url: 'https://pay.test/page',
      text: 'Repeated in same session',
      timestamp: ts,
    };

    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    // Same unlinked entry twice in the same session.
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', { entry: unlinked });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', { entry: { ...unlinked } });

    // Same requestId log entry twice in the same session.
    const linked = {
      source: 'network',
      level: 'error',
      url: 'https://pay.test/same',
      text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
      networkRequestId: 'same-sess-1',
      timestamp: ts + 10,
    };
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', { entry: linked });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', { entry: { ...linked } });

    // Distinct requestId to the same URL in another frame stays a second record.
    frames.attach(1, 's-login', { type: 'iframe', url: 'https://login.pay.test/' });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', {
      entry: { ...linked, networkRequestId: 'same-sess-2' },
    });

    vi.advanceTimersByTime(5_000);
    const errors = emitted.filter((e) => e.type === 'error').map((e) => e.payload as ErrorPayload);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(errors).toHaveLength(5);
    expect(nets.map((n) => [n.requestId, n.frame])).toEqual([
      ['same-sess-1', 'https://pay.test'],
      ['same-sess-2', 'https://login.pay.test'],
    ]);
  });

  it('3. clears tab log and request ownership on tab detach and reset (not on single-frame detach)', () => {
    const linked = {
      source: 'network',
      level: 'error',
      url: 'https://pay.test/clear',
      text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
      networkRequestId: 'clear-req',
      timestamp: minTs + 500,
    };
    const unlinked = {
      source: 'security',
      level: 'error',
      url: 'https://pay.test/clear',
      text: 'CSP violation',
      timestamp: minTs + 500,
    };

    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', { entry: linked });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', { entry: unlinked });

    // Closing one frame must NOT clear ownership for other frames in the same tab.
    frames.detach('s-pay');
    frames.attach(1, 's-login', { type: 'iframe', url: 'https://login.pay.test/' });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', { entry: linked });
    frames.handleEvent(1, 's-login', 'Log.entryAdded', { entry: unlinked });
    vi.advanceTimersByTime(5_000);
    expect(emitted.filter((e) => e.type === 'error')).toHaveLength(2);
    expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(1);

    // Tab detach clears ownership for that tab.
    frames.flushTab(1);
    emitted.length = 0;
    frames.attach(1, 's-after-tab', { type: 'iframe', url: 'https://login.pay.test/' });
    frames.handleEvent(1, 's-after-tab', 'Log.entryAdded', { entry: linked });
    frames.handleEvent(1, 's-after-tab', 'Log.entryAdded', { entry: unlinked });
    vi.advanceTimersByTime(5_000);
    expect(emitted.filter((e) => e.type === 'error')).toHaveLength(2);
    expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(1);

    // Reset clears ownership across all tabs.
    frames.reset();
    emitted.length = 0;
    frames.attach(1, 's-after-reset', { type: 'iframe', url: 'https://bank.test/' });
    frames.handleEvent(1, 's-after-reset', 'Log.entryAdded', { entry: linked });
    frames.handleEvent(1, 's-after-reset', 'Log.entryAdded', { entry: unlinked });
    vi.advanceTimersByTime(5_000);
    expect(emitted.filter((e) => e.type === 'error')).toHaveLength(2);
    expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(1);
  });

  // --- Bug 1, Bug 2, and loadingFinished hardening ---

  it('drops a main-page failed request log entry replayed by an inner frame, also after 10s and stop', () => {
    const reqId = 'main-req-1';
    const entry = {
      source: 'network',
      level: 'error',
      url: 'https://a.test/api/main-fail',
      text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
      networkRequestId: reqId,
      timestamp: minTs + 200,
    };

    frames.noteMainEvent(1, 'Network.requestWillBeSent', {
      requestId: reqId,
      type: 'Fetch',
      request: { method: 'GET', url: entry.url, headers: {} },
    });
    frames.noteMainEvent(1, 'Network.responseReceived', {
      requestId: reqId,
      type: 'Fetch',
      response: { url: entry.url, status: 500, headers: {} },
    });
    frames.noteMainEvent(1, 'Log.entryAdded', { entry });

    frames.attach(1, 's-inner-a', { type: 'iframe', url: 'https://a.test/inner' });
    frames.handleEvent(1, 's-inner-a', 'Log.entryAdded', { entry });

    vi.advanceTimersByTime(10_000);
    frames.flushAll();
    expect(emitted.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(0);
  });

  it('drops a main-page log entry without a request ID replayed by an inner frame, also after 10s and stop', () => {
    const entry = {
      source: 'security',
      level: 'error',
      url: 'https://a.test/page',
      text: 'Blocked mixed content on main page',
      timestamp: minTs + 250,
    };

    frames.noteMainEvent(1, 'Log.entryAdded', { entry });
    frames.attach(1, 's-inner-a', { type: 'iframe', url: 'https://a.test/inner' });
    frames.handleEvent(1, 's-inner-a', 'Log.entryAdded', { entry: { ...entry } });

    vi.advanceTimersByTime(10_000);
    frames.flushAll();
    expect(emitted.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(0);
  });

  it('still records a later, different failure in the inner frame once as a request and once as an error', () => {
    frames.noteMainEvent(1, 'Network.requestWillBeSent', {
      requestId: 'main-fail-1',
      type: 'Fetch',
      request: { method: 'GET', url: 'https://a.test/api/main-fail', headers: {} },
    });
    frames.noteMainEvent(1, 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://a.test/api/main-fail',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'main-fail-1',
        timestamp: minTs + 200,
      },
    });

    frames.attach(1, 's-inner-a', { type: 'iframe', url: 'https://a.test/inner' });
    frames.handleEvent(1, 's-inner-a', 'Network.requestWillBeSent', {
      requestId: 'inner-fail-1',
      type: 'Fetch',
      request: { method: 'GET', url: 'https://a.test/api/inner-fail', headers: {} },
    });
    frames.handleEvent(1, 's-inner-a', 'Network.responseReceived', {
      requestId: 'inner-fail-1',
      type: 'Fetch',
      response: { url: 'https://a.test/api/inner-fail', status: 500, headers: {} },
    });
    frames.handleEvent(1, 's-inner-a', 'Network.loadingFinished', { requestId: 'inner-fail-1' });
    frames.handleEvent(1, 's-inner-a', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://a.test/api/inner-fail',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: 'inner-fail-1',
        timestamp: minTs + 300,
      },
    });

    vi.advanceTimersByTime(10_000);
    frames.flushAll();
    const errors = emitted.filter((e) => e.type === 'error').map((e) => e.payload as ErrorPayload);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.frame).toBe('https://a.test');
    expect(nets).toHaveLength(1);
    expect(nets[0]).toMatchObject({
      requestId: 'inner-fail-1',
      url: 'https://a.test/api/inner-fail',
      status: 500,
      frame: 'https://a.test',
    });
  });

  it('keeps the same request ID isolated between two tabs', () => {
    const reqId = 'same-req-id';
    frames.noteMainEvent(1, 'Network.requestWillBeSent', {
      requestId: reqId,
      type: 'Fetch',
      request: { method: 'GET', url: 'https://a.test/api/tab1', headers: {} },
    });
    frames.noteMainEvent(1, 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://a.test/api/tab1',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: reqId,
        timestamp: minTs + 200,
      },
    });

    frames.attach(2, 's-tab2', { type: 'iframe', url: 'https://b.test/' });
    frames.handleEvent(2, 's-tab2', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://b.test/api/tab2',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: reqId,
        timestamp: minTs + 210,
      },
    });

    vi.advanceTimersByTime(5_000);
    const errors = emitted.filter((e) => e.type === 'error').map((e) => e.payload as ErrorPayload);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.frame).toBe('https://b.test');
    expect(nets).toHaveLength(1);
    expect(nets[0]).toMatchObject({ requestId: reqId, frame: 'https://b.test', status: 500 });
  });

  it('records one error entry labelled with the failed frame origin and no partial request for first-level and nested document 500s', () => {
    const firstDocId = 'doc-500-level-1';
    const nestedDocId = 'doc-500-level-2';

    // First-level iframe document 500: request seen on main page, log entry in pay.test.
    frames.noteMainEvent(1, 'Network.requestWillBeSent', {
      requestId: firstDocId,
      type: 'Document',
      request: { method: 'GET', url: 'https://pay.test/doc500', headers: {} },
    });
    frames.noteMainEvent(1, 'Network.responseReceived', {
      requestId: firstDocId,
      type: 'Document',
      response: { url: 'https://pay.test/doc500', status: 500, headers: {} },
    });
    frames.attach(1, 's-pay', { type: 'iframe', targetId: 't-pay', url: 'https://pay.test/doc500' });
    frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://pay.test/doc500',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: firstDocId,
        timestamp: minTs + 200,
      },
    });

    // Nested iframe document 500: full request completes in parent (pay.test, exercising noteStart/noteEmitted), log entry in bank.test.
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: nestedDocId,
      frameId: 'child-bank',
      type: 'Document',
      request: { method: 'GET', url: 'https://bank.test/doc500', headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: nestedDocId,
      frameId: 'child-bank',
      type: 'Document',
      response: { url: 'https://bank.test/doc500', status: 500, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: nestedDocId });
    frames.attach(1, 's-bank', { type: 'iframe', targetId: 't-bank', url: 'https://bank.test/doc500' });
    frames.handleEvent(1, 's-bank', 'Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        url: 'https://bank.test/doc500',
        text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
        networkRequestId: nestedDocId,
        timestamp: minTs + 250,
      },
    });

    vi.advanceTimersByTime(10_000);
    frames.flushAll();

    const errors = emitted.filter((e) => e.type === 'error').map((e) => e.payload as ErrorPayload);
    expect(errors.map((e) => e.frame)).toEqual(['https://pay.test', 'https://bank.test']);

    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(nets.filter((n) => n.partial)).toHaveLength(0);
    expect(nets.map((n) => [n.requestId, n.status])).toEqual([[nestedDocId, 500]]);
  });

  it('drops a same-site sibling replay of a nested document 500 error entry', () => {
    const nestedDocId = 'doc-500-nested-sibling';
    const entry = {
      source: 'network',
      level: 'error',
      url: 'https://bank.test/doc500',
      text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
      networkRequestId: nestedDocId,
      timestamp: minTs + 300,
    };

    frames.attach(1, 's-pay', { type: 'iframe', targetId: 't-pay', url: 'https://pay.test/' });
    frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
      requestId: nestedDocId,
      frameId: 'child-bank',
      type: 'Document',
      request: { method: 'GET', url: entry.url, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
      requestId: nestedDocId,
      frameId: 'child-bank',
      type: 'Document',
      response: { url: entry.url, status: 500, headers: {} },
    });
    frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: nestedDocId });

    frames.attach(1, 's-bank', { type: 'iframe', targetId: 't-bank', url: entry.url });
    frames.attach(1, 's-bank-sib', { type: 'iframe', targetId: 't-bank-sib', url: 'https://bank.test/sibling' });
    frames.handleEvent(1, 's-bank', 'Log.entryAdded', { entry });
    frames.handleEvent(1, 's-bank-sib', 'Log.entryAdded', { entry });

    vi.advanceTimersByTime(10_000);
    frames.flushAll();
    const errors = emitted.filter((e) => e.type === 'error').map((e) => e.payload as ErrorPayload);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.frame).toBe('https://bank.test');
    expect(emitted.filter((e) => e.type === 'net-request' && (e.payload as NetRequestPayload).partial)).toHaveLength(0);
  });

  it('does not erase a finished hop waiting for ExtraInfo on a second loadingFinished or loadingFailed', () => {
    frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
    for (const [reqId, secondMethod] of [
      ['dup-fin', 'Network.loadingFinished'],
      ['dup-fail', 'Network.loadingFailed'],
    ] as const) {
      frames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
        requestId: reqId,
        request: { method: 'GET', url: `https://pay.test/${reqId}`, headers: {} },
      });
      frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
        requestId: reqId,
        hasExtraInfo: true,
        response: { url: `https://pay.test/${reqId}`, status: 200, headers: {} },
      });
      frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: reqId });
      frames.handleEvent(1, 's-pay', secondMethod, { requestId: reqId });
    }

    vi.advanceTimersByTime(5_000);
    const nets = emitted.filter((e) => e.type === 'net-request').map((e) => e.payload as NetRequestPayload);
    expect(nets.map((n) => [n.requestId, n.status, n.frame])).toEqual([
      ['dup-fin', 200, 'https://pay.test'],
      ['dup-fail', 200, 'https://pay.test'],
    ]);
    expect(frames.skippedRequestCount).toBe(0);
  });

  // --- Pause handling with recordEvent-like emit filter ---

  describe('pause filtering matching recordEvent (drop net-request while paused unless fromFlush)', () => {
    let filteredEmitted: RawEvent[];
    let filteredPaused: boolean;
    let filteredFrames: FrameCaptureManager;

    beforeEach(() => {
      filteredEmitted = [];
      filteredPaused = false;
      filteredFrames = new FrameCaptureManager({
        emit: (raw) => {
          if (filteredPaused && raw.type === 'net-request' && raw.fromFlush !== true) return;
          filteredEmitted.push(raw);
        },
        getSettings: () => settings,
        sessionStart: () => minTs,
        isPaused: () => filteredPaused,
        minTimestamp: () => minTs,
      });
    });

    afterEach(() => {
      filteredFrames.reset();
    });

    const knownStarts = [true, false] as const;
    const statuses = [200, 500] as const;
    const missingExtras = [false, true] as const;
    const timings = ['inside', 'before'] as const;
    const pauseEndings = ['long pause', 'short pause', 'stop during pause'] as const;

    for (const knownStart of knownStarts) {
      for (const status of statuses) {
        for (const missingExtraInfo of missingExtras) {
          for (const timing of timings) {
            for (const ending of pauseEndings) {
              const label = `${knownStart ? 'known start' : 'no start'}, ${status}, ${missingExtraInfo ? 'missing ExtraInfo' : 'no ExtraInfo'}, ${timing} pause, ended by ${ending}`;
              it(`${timing === 'inside' ? 'drops' : 'saves once'}: ${label}`, () => {
                const reqId = `pause-${knownStart}-${status}-${missingExtraInfo}-${timing}-${ending}`;
                const url = `https://pay.test/api/${encodeURIComponent(reqId)}`;
                filteredFrames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });

                if (timing === 'inside') filteredPaused = true;
                if (knownStart) {
                  filteredFrames.handleEvent(1, 's-pay', 'Network.requestWillBeSent', {
                    requestId: reqId,
                    request: { method: 'GET', url, headers: {} },
                  });
                }
                filteredFrames.handleEvent(1, 's-pay', 'Network.responseReceived', {
                  requestId: reqId,
                  hasExtraInfo: missingExtraInfo,
                  response: { url, status, headers: {} },
                });
                filteredFrames.handleEvent(1, 's-pay', 'Network.loadingFinished', {
                  requestId: reqId,
                });

                if (timing === 'before') filteredPaused = true;

                if (ending === 'long pause') {
                  vi.advanceTimersByTime(10_000);
                  if (timing === 'before') {
                    expect(filteredEmitted.filter((e) => e.type === 'net-request')).toHaveLength(1);
                  }
                  filteredPaused = false;
                  vi.advanceTimersByTime(10_000);
                  filteredFrames.flushAll();
                } else if (ending === 'short pause') {
                  vi.advanceTimersByTime(1_000);
                  filteredPaused = false;
                  vi.advanceTimersByTime(10_000);
                  filteredFrames.flushAll();
                } else {
                  filteredFrames.flushAll();
                  if (timing === 'before') {
                    expect(filteredEmitted.filter((e) => e.type === 'net-request')).toHaveLength(1);
                  }
                  vi.advanceTimersByTime(10_000);
                }

                const nets = filteredEmitted
                  .filter((e) => e.type === 'net-request')
                  .map((e) => e.payload as NetRequestPayload);
                if (timing === 'inside') {
                  expect(nets).toHaveLength(0);
                } else {
                  expect(nets).toHaveLength(1);
                  expect(nets[0]).toMatchObject({
                    requestId: reqId,
                    url,
                    status,
                    frame: 'https://pay.test',
                  });
                }
              });
            }
          }
        }
      }
    }
  });

  describe('seenWhilePaused for requests without a known start', () => {
    it('saves nothing when response arrives in a pause, then resume, loadingFinished, and stop', () => {
      frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
      paused = true;
      frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
        requestId: 'resp-in-pause',
        hasExtraInfo: false,
        response: { url: 'https://pay.test/api/resp-in-pause', status: 500, headers: {} },
      });
      paused = false;
      frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'resp-in-pause' });
      vi.advanceTimersByTime(10_000);
      frames.flushAll();

      expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(0);
    });

    it('saves nothing when response arrives before pause and loadingFinished arrives in pause, then stop', () => {
      frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
      frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
        requestId: 'fin-in-pause',
        hasExtraInfo: false,
        response: { url: 'https://pay.test/api/fin-in-pause', status: 200, headers: {} },
      });
      paused = true;
      frames.handleEvent(1, 's-pay', 'Network.loadingFinished', { requestId: 'fin-in-pause' });
      vi.advanceTimersByTime(10_000);
      frames.flushAll();

      expect(emitted.filter((e) => e.type === 'net-request')).toHaveLength(0);
    });

    it('keeps pre-pause log entry data and drops a paused response when log arrives before pause', () => {
      frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
      frames.handleEvent(1, 's-pay', 'Log.entryAdded', {
        entry: {
          source: 'network',
          level: 'error',
          url: 'https://pay.test/api/log-then-pause',
          text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
          networkRequestId: 'log-then-pause',
          timestamp: minTs + 200,
        },
      });
      paused = true;
      frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
        requestId: 'log-then-pause',
        hasExtraInfo: false,
        response: {
          url: 'https://pay.test/api/log-then-pause',
          status: 502,
          headers: { 'x-paused-marker': 'PAUSED_RESP_SECRET' },
        },
      });
      paused = false;
      frames.flushAll();

      const nets = emitted
        .filter((e) => e.type === 'net-request')
        .map((e) => e.payload as NetRequestPayload);
      expect(nets).toHaveLength(1);
      expect(nets[0]).toMatchObject({
        requestId: 'log-then-pause',
        method: 'UNKNOWN',
        partial: true,
        status: 500,
        url: 'https://pay.test/api/log-then-pause',
        frame: 'https://pay.test',
      });
      expect(nets[0]!.responseHeaders).toEqual([]);
      expect(JSON.stringify(nets[0])).not.toContain('PAUSED_RESP_SECRET');
    });

    it('saves once on stop when response arrives before pause and nothing else arrives', () => {
      frames.attach(1, 's-pay', { type: 'iframe', url: 'https://pay.test/' });
      frames.handleEvent(1, 's-pay', 'Network.responseReceived', {
        requestId: 'only-resp-pre-pause',
        hasExtraInfo: false,
        response: { url: 'https://pay.test/api/only-resp', status: 200, headers: {} },
      });
      paused = true;
      frames.flushAll();

      const nets = emitted
        .filter((e) => e.type === 'net-request')
        .map((e) => e.payload as NetRequestPayload);
      expect(nets).toHaveLength(1);
      expect(nets[0]).toMatchObject({
        requestId: 'only-resp-pre-pause',
        method: 'UNKNOWN',
        partial: true,
        status: 200,
        url: 'https://pay.test/api/only-resp',
        frame: 'https://pay.test',
      });
    });
  });
});
