/**
 * Honest cross-site iframe tests without Playwright attaching to any page or
 * iframe (so Chrome never pauses new iframes with `waitForDebuggerOnStart`).
 */
import { test, expect } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SessionEvent } from '../lib/session/types';
import { launchWithWorkerOnly, type RawWorkerSession } from './raw-cdp';

const POLL_MS = 10_000;
const DELAYS = [0, 300] as const;

type FrameKind = 'new' | 'nested';

interface TestServer {
  port: number;
  received: string[];
  close: () => Promise<void>;
}

const MARKERS = {
  mainConsole: 'UNPAUSED_MAIN_CONSOLE',
  mainApi: '/api/unpaused-main-fail',
  newConsole: 'UNPAUSED_NEW_CONSOLE',
  newExc: 'UNPAUSED_NEW_EXCEPTION',
  newApi: '/api/unpaused-new-fail',
  nestedConsole: 'UNPAUSED_NESTED_CONSOLE',
  nestedExc: 'UNPAUSED_NESTED_EXCEPTION',
  nestedApi: '/api/unpaused-nested-fail',
  lateGet: '/api/unpaused-late-get',
  latePost: '/api/unpaused-late-post',
  lateDrop: '/api/unpaused-late-drop',
  doc500Path: '/frame/doc-500',
  doc500Secret: 'SECRET_HTML_DOC_500_MARKER',
  doc200Path: '/frame/doc-200',
  doc200Secret: 'SECRET_HTML_DOC_200_MARKER',
  noStoreApi: '/api/unpaused-no-store',
  sharedFailApi: '/api/unpaused-shared-fail',
  loginReadyConsole: 'UNPAUSED_LOGIN_READY',
  innerShopApi: '/api/unpaused-inner-shop-fail',
  nestedDoc500Path: '/frame/nested-doc-500',
  nestedDoc500Secret: 'SECRET_HTML_NESTED_DOC_500_MARKER',
};

const frameLoadHtml = (consoleMsg: string, excMsg: string, apiPath: string, label: string) =>
  `<!doctype html><meta charset="utf-8"><script>console.error(${JSON.stringify(consoleMsg)});fetch(${JSON.stringify(apiPath)}).catch(()=>{});</script><script>throw new Error(${JSON.stringify(excMsg)});</script><p>${label}</p>`;

const lateHtml = (label: string) =>
  `<!doctype html><meta charset="utf-8"><script>
    fetch(${JSON.stringify(MARKERS.lateGet)}).catch(()=>{});
    fetch(${JSON.stringify(MARKERS.latePost)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"card":"4242424242424242"}' }).catch(()=>{});
    fetch(${JSON.stringify(MARKERS.lateDrop)}).catch(()=>{});
  </script><p>${label}</p>`;

const slowHtml = (apiPath: string, label: string) =>
  `<!doctype html><meta charset="utf-8"><script>fetch(${JSON.stringify(apiPath)}).catch(()=>{});</script><p>${label}</p>`;

async function startServer(delayMs: number): Promise<TestServer> {
  const received: string[] = [];
  let port = 0;

  const sendJson = (res: http.ServerResponse, status: number, key: string, ms = delayMs) => {
    const write = () => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'declined' }), () => received.push(key));
    };
    if (ms > 0) setTimeout(write, ms);
    else write();
  };

  const server = http.createServer((req, res) => {
    const host = (req.headers.host ?? '').split(':')[0] ?? '';
    const pathname = new URL(req.url ?? '/', `http://${host || '127.0.0.1'}`).pathname;
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const html = (status: number, body: string, key: string, ms = 0) => {
      const write = () => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
        res.end(body, () => received.push(key));
      };
      if (ms > 0) setTimeout(write, ms);
      else write();
    };
    if (host === 'shop.test' && pathname === '/blank') {
      html(200, '<!doctype html><meta charset="utf-8"><p>ready</p>', 'shop.test/blank');
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/new') {
      html(200, frameLoadHtml(MARKERS.newConsole, MARKERS.newExc, MARKERS.newApi, 'pay-new'), 'pay.test/frame/new');
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/nested-host') {
      html(200, `<!doctype html><meta charset="utf-8"><iframe src="http://bank.test:${port}/frame/bank"></iframe>`, 'pay.test/frame/nested-host');
      return;
    }
    if (host === 'bank.test' && pathname === '/frame/bank') {
      html(200, frameLoadHtml(MARKERS.nestedConsole, MARKERS.nestedExc, MARKERS.nestedApi, 'bank-nested'), 'bank.test/frame/bank');
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/late') {
      html(200, lateHtml('pay-late'), 'pay.test/frame/late');
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/late-nested-host') {
      html(200, `<!doctype html><meta charset="utf-8"><iframe src="http://bank.test:${port}/frame/late-bank"></iframe>`, 'pay.test/frame/late-nested-host');
      return;
    }
    if (host === 'bank.test' && pathname === '/frame/late-bank') {
      html(200, lateHtml('bank-late'), 'bank.test/frame/late-bank');
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/slow') {
      html(200, slowHtml(MARKERS.newApi, 'pay-slow'), 'pay.test/frame/slow');
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/slow-nested-host') {
      html(200, `<!doctype html><meta charset="utf-8"><iframe src="http://bank.test:${port}/frame/slow-bank"></iframe>`, 'pay.test/frame/slow-nested-host');
      return;
    }
    if (host === 'bank.test' && pathname === '/frame/slow-bank') {
      html(200, slowHtml(MARKERS.nestedApi, 'bank-slow'), 'bank.test/frame/slow-bank');
      return;
    }
    if (host === 'pay.test' && pathname === MARKERS.doc500Path) {
      html(500, `<!doctype html><meta charset="utf-8"><p>${MARKERS.doc500Secret}</p>`, `pay.test${MARKERS.doc500Path}`, delayMs);
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/nested-doc-500-host') {
      html(200, `<!doctype html><meta charset="utf-8"><iframe src="http://bank.test:${port}${MARKERS.nestedDoc500Path}"></iframe>`, 'pay.test/frame/nested-doc-500-host');
      return;
    }
    if (host === 'bank.test' && pathname === MARKERS.nestedDoc500Path) {
      html(500, `<!doctype html><meta charset="utf-8"><p>${MARKERS.nestedDoc500Secret}</p>`, `bank.test${MARKERS.nestedDoc500Path}`, delayMs);
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/inner-shop-host') {
      html(200, `<!doctype html><meta charset="utf-8"><iframe src="http://shop.test:${port}/frame/inner-shop"></iframe>`, 'pay.test/frame/inner-shop-host');
      return;
    }
    if (host === 'shop.test' && pathname === '/frame/inner-shop') {
      html(200, slowHtml(MARKERS.innerShopApi, 'shop-inner'), 'shop.test/frame/inner-shop');
      return;
    }
    if (host === 'pay.test' && pathname === MARKERS.doc200Path) {
      html(200, `<!doctype html><meta charset="utf-8"><p>${MARKERS.doc200Secret}</p>`, `pay.test${MARKERS.doc200Path}`);
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/no-store-slow') {
      html(200, slowHtml(MARKERS.noStoreApi, 'pay-no-store-slow'), 'pay.test/frame/no-store-slow');
      return;
    }
    if (host === 'pay.test' && pathname === '/frame/shared-fail') {
      html(200, slowHtml(MARKERS.sharedFailApi, 'pay-shared-fail'), 'pay.test/frame/shared-fail');
      return;
    }
    if (host === 'login.pay.test' && pathname === '/frame/login') {
      html(
        200,
        `<!doctype html><meta charset="utf-8"><script>console.error(${JSON.stringify(MARKERS.loginReadyConsole)});</script><p>login-ready</p>`,
        'login.pay.test/frame/login',
      );
      return;
    }
    if (pathname === MARKERS.noStoreApi) {
      const write = () => {
        res.writeHead(500, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'declined' }), () => received.push(`${host}${pathname}`));
      };
      if (delayMs > 0) setTimeout(write, delayMs);
      else write();
      return;
    }
    if (pathname === MARKERS.lateDrop) {
      received.push(`${host}${pathname}`);
      res.socket?.destroy();
      return;
    }
    if (
      pathname === MARKERS.mainApi ||
      pathname === MARKERS.newApi ||
      pathname === MARKERS.nestedApi ||
      pathname === MARKERS.lateGet ||
      pathname === MARKERS.latePost ||
      pathname === MARKERS.sharedFailApi ||
      pathname === MARKERS.innerShopApi
    ) {
      sendJson(res, 500, `${host}${pathname}`);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    port,
    received,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function openTabAndStart(
  worker: RawWorkerSession,
  url: string,
  captureApiSpec = false,
): Promise<{ tabId: number; sessionId: string }> {
  const tabId = await worker.evaluate<number>(`(async () => {
    const tab = await chrome.tabs.create({ url: ${JSON.stringify(url)}, active: true });
    if (tab.id === undefined) throw new Error('Tab creation returned no id');
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const t = await chrome.tabs.get(tab.id);
      if (t.status === 'complete' && t.url && t.url.startsWith(${JSON.stringify(url)})) return tab.id;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('Tab did not finish loading');
  })()`);
  const started = await worker.dispatch<{ ok: boolean; session?: { id: string }; error?: string }>({
    kind: 'session/start',
    tabId,
    settings: { screenshotPolicy: 'on-demand', captureApiSpec },
  });
  expect(started.ok, started.error).toBe(true);
  const state = await worker.dispatch<{ attachedTabIds: number[]; error?: string }>({ kind: 'session/getState' });
  expect(state.attachedTabIds, state.error).toContain(tabId);
  return { tabId, sessionId: started.session!.id };
}

const addIframe = (worker: RawWorkerSession, tabId: number, src: string) =>
  worker.evaluate(`chrome.scripting.executeScript({
    target: { tabId: ${tabId} },
    func: (url) => { const f = document.createElement('iframe'); f.src = url; document.body.appendChild(f); },
    args: [${JSON.stringify(src)}],
  })`);

const getEvents = async (worker: RawWorkerSession, sessionId: string) =>
  (await worker.dispatch<{ events: SessionEvent[] }>({ kind: 'events/get', sessionId })).events;

const getAssetTexts = (worker: RawWorkerSession, sessionId: string) =>
  worker.evaluate<string[]>(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('session-recorder');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const items = await new Promise((resolve, reject) => {
        const tx = db.transaction(['assets'], 'readonly');
        const req = tx.objectStore('assets').getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const out = [];
      for (const a of items) {
        if (a.sessionId !== ${JSON.stringify(sessionId)}) continue;
        out.push(a.blob && typeof a.blob.text === 'function' ? await a.blob.text() : '');
      }
      return out;
    } finally { db.close(); }
  })()`);

/** Wrap `chrome.debugger.sendCommand` in the SW to delay or hang commands sent to frame sessions. */
const wrapFrameSendCommand = (worker: RawWorkerSession, mode: { delayMs?: number; hangNetworkEnable?: boolean }) =>
  worker.evaluate(`(() => {
    const orig = chrome.debugger.sendCommand.bind(chrome.debugger);
    globalThis.__srOrigSendCommand = orig;
    chrome.debugger.sendCommand = (target, method, params, callback) => {
      if (target && target.sessionId) {
        if (${JSON.stringify(!!mode.hangNetworkEnable)} && method === 'Network.enable') return;
        const delay = ${JSON.stringify(mode.delayMs ?? 0)};
        if (delay > 0) {
          setTimeout(() => orig(target, method, params, callback), delay);
          return;
        }
      }
      return orig(target, method, params, callback);
    };
  })()`);

const unwrapSendCommand = (worker: RawWorkerSession) =>
  worker.evaluate(`(() => {
    if (globalThis.__srOrigSendCommand) {
      chrome.debugger.sendCommand = globalThis.__srOrigSendCommand;
      delete globalThis.__srOrigSendCommand;
    }
  })()`);

async function runFrameLoadCase(
  delayMs: number,
  framePath: string,
  expectedHost: string,
  consoleMsg: string,
  excMsg: string,
  apiPath: string,
): Promise<void> {
  const server = await startServer(delayMs);
  const worker = await launchWithWorkerOnly();
  let stopped = false;
  try {
    const { tabId, sessionId } = await openTabAndStart(worker, `http://shop.test:${server.port}/blank`);
    await addIframe(worker, tabId, `http://pay.test:${server.port}${framePath}`);
    await expect.poll(() => server.received.includes(`${expectedHost}${apiPath}`), { timeout: POLL_MS }).toBe(true);

    await expect.poll(async () => {
      const evs = await getEvents(worker, sessionId);
      const hasConsole = evs.some((e) => e.type === 'console' && e.payload.level === 'error' && e.payload.text.includes(consoleMsg));
      const hasExc = evs.some((e) => e.type === 'error' && e.payload.origin === 'exception' && e.payload.message.includes(excMsg));
      const net = evs.find((e) => e.type === 'net-request' && e.payload.url.includes(apiPath));
      return hasConsole && hasExc && net?.type === 'net-request' && net.payload.status === 500;
    }, { timeout: POLL_MS }).toBe(true).catch(() => {});

    await worker.dispatch({ kind: 'session/stop' });
    stopped = true;
    const evs = await getEvents(worker, sessionId);
    const hasConsole = evs.some((e) => e.type === 'console' && e.payload.level === 'error' && e.payload.text.includes(consoleMsg));
    const hasExc = evs.some((e) => e.type === 'error' && e.payload.origin === 'exception' && e.payload.message.includes(excMsg));
    const net = evs.find((e) => e.type === 'net-request' && e.payload.url.includes(apiPath));
    expect.soft(hasConsole, `missing console error ${consoleMsg}`).toBe(true);
    expect.soft(hasExc, `missing exception ${excMsg}`).toBe(true);
    expect.soft(!!net, `missing request ${apiPath}`).toBe(true);
    expect.soft(net?.type === 'net-request' ? net.payload.status : undefined, `wrong status for ${apiPath}`).toBe(500);
  } finally {
    if (!stopped) await worker.dispatch({ kind: 'session/stop' }).catch(() => {});
    await worker.close();
    await server.close();
  }
}

async function runDocCase(docPath: string, expectedStatus: number, secret: string, delayMs: number): Promise<void> {
  const server = await startServer(delayMs);
  const worker = await launchWithWorkerOnly();
  let stopped = false;
  try {
    const { tabId, sessionId } = await openTabAndStart(worker, `http://shop.test:${server.port}/blank`, true);
    await addIframe(worker, tabId, `http://pay.test:${server.port}${docPath}`);
    await expect.poll(() => server.received.includes(`pay.test${docPath}`), { timeout: POLL_MS }).toBe(true);

    await expect.poll(async () => {
      const evs = await getEvents(worker, sessionId);
      return evs.some((e) => e.type === 'net-request' && e.payload.url.includes(docPath));
    }, { timeout: POLL_MS }).toBe(true).catch(() => {});

    await worker.dispatch({ kind: 'session/stop' });
    stopped = true;
    const evs = await getEvents(worker, sessionId);
    const matches = evs.filter((e) => e.type === 'net-request' && e.payload.url.includes(docPath));
    const assets = await getAssetTexts(worker, sessionId);
    expect.soft(matches.length, `expected ${docPath} recorded once`).toBe(1);
    expect.soft(matches[0]?.type === 'net-request' ? matches[0].payload.status : undefined, `expected status ${expectedStatus}`).toBe(expectedStatus);
    expect.soft(JSON.stringify(evs).includes(secret), `${docPath} HTML secret leaked into events`).toBe(false);
    expect.soft(assets.some((t) => t.includes(secret)), `${docPath} HTML secret leaked into assets`).toBe(false);
  } finally {
    if (!stopped) await worker.dispatch({ kind: 'session/stop' }).catch(() => {});
    await worker.close();
    await server.close();
  }
}

for (const delayMs of DELAYS) {
  test(`a. new frame (delay=${delayMs}ms): console error, uncaught exception, failed GET`, async () => {
    await runFrameLoadCase(delayMs, '/frame/new', 'pay.test', MARKERS.newConsole, MARKERS.newExc, MARKERS.newApi);
  });

  test(`b. nested frame (delay=${delayMs}ms): console error, uncaught exception, failed GET`, async () => {
    await runFrameLoadCase(delayMs, '/frame/nested-host', 'bank.test', MARKERS.nestedConsole, MARKERS.nestedExc, MARKERS.nestedApi);
  });

  test(`c. frame document 500 (delay=${delayMs}ms): recorded once and HTML secret kept private`, async () => {
    await runDocCase(MARKERS.doc500Path, 500, MARKERS.doc500Secret, delayMs);
  });
}

test('d. frame document 200 (delay=0ms): recorded once and HTML secret kept private with API-spec capture on', async () => {
  await runDocCase(MARKERS.doc200Path, 200, MARKERS.doc200Secret, 0);
});

for (const kind of ['new', 'nested'] as const satisfies readonly FrameKind[]) {
  const host = kind === 'new' ? 'pay.test' : 'bank.test';
  const latePath = kind === 'new' ? '/frame/late' : '/frame/late-nested-host';
  const slowPath = kind === 'new' ? '/frame/slow' : '/frame/slow-nested-host';
  const slowApi = kind === 'new' ? MARKERS.newApi : MARKERS.nestedApi;
  const gapPath = kind === 'new' ? '/frame/new' : '/frame/nested-host';
  const gapOrigin = (port: number) => `http://${host}:${port}`;

  test(`e. ${kind} frame (commands 700ms late, immediate server): recovers failed GET, POST and dropped request once as partial`, async () => {
    const server = await startServer(0);
    const worker = await launchWithWorkerOnly();
    let stopped = false;
    try {
      const { tabId, sessionId } = await openTabAndStart(worker, `http://shop.test:${server.port}/blank`);
      await wrapFrameSendCommand(worker, { delayMs: 700 });
      await addIframe(worker, tabId, `http://pay.test:${server.port}${latePath}`);
      await expect.poll(
        () =>
          server.received.includes(`${host}${MARKERS.lateGet}`) &&
          server.received.includes(`${host}${MARKERS.latePost}`) &&
          server.received.includes(`${host}${MARKERS.lateDrop}`),
        { timeout: POLL_MS },
      ).toBe(true);

      await expect.poll(async () => {
        const evs = await getEvents(worker, sessionId);
        return (
          evs.some((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.lateGet)) &&
          evs.some((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.latePost)) &&
          evs.some((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.lateDrop))
        );
      }, { timeout: POLL_MS }).toBe(true).catch(() => {});

      await worker.dispatch({ kind: 'session/stop' });
      stopped = true;
      const evs = await getEvents(worker, sessionId);
      const check = (path: string, expectStatus?: number) => {
        const matches = evs.filter((e) => e.type === 'net-request' && e.payload.url.includes(path));
        expect.soft(matches.length, `e(${kind}) ${path}: expected exactly once`).toBe(1);
        const rec = matches[0]?.type === 'net-request' ? matches[0].payload : undefined;
        expect.soft(rec?.partial, `e(${kind}) ${path}: expected partial: true`).toBe(true);
        expect.soft(rec?.method, `e(${kind}) ${path}: expected UNKNOWN method`).toBe('UNKNOWN');
        expect.soft(rec?.responseBody, `e(${kind}) ${path}: expected responseBody.present false`).toEqual({ present: false });
        if (expectStatus !== undefined) {
          expect.soft(rec?.status, `e(${kind}) ${path}: expected status ${expectStatus}`).toBe(expectStatus);
        } else {
          expect.soft(rec?.failed, `e(${kind}) ${path}: expected failed: true`).toBe(true);
          expect.soft(rec?.failureReason, `e(${kind}) ${path}: expected net::ERR_ failureReason`).toMatch(/^net::ERR_/);
        }
      };
      check(MARKERS.lateGet, 500);
      check(MARKERS.latePost, 500);
      check(MARKERS.lateDrop);
    } finally {
      await unwrapSendCommand(worker).catch(() => {});
      if (!stopped) await worker.dispatch({ kind: 'session/stop' }).catch(() => {});
      await worker.close();
      await server.close();
    }
  });

  test(`f. ${kind} frame (commands 700ms late, server 1500ms): records failed GET once with status 500`, async () => {
    const server = await startServer(1500);
    const worker = await launchWithWorkerOnly();
    let stopped = false;
    try {
      const { tabId, sessionId } = await openTabAndStart(worker, `http://shop.test:${server.port}/blank`);
      await wrapFrameSendCommand(worker, { delayMs: 700 });
      await addIframe(worker, tabId, `http://pay.test:${server.port}${slowPath}`);
      await expect.poll(() => server.received.includes(`${host}${slowApi}`), { timeout: POLL_MS }).toBe(true);

      await expect.poll(async () => {
        const evs = await getEvents(worker, sessionId);
        return evs.some((e) => e.type === 'net-request' && e.payload.url.includes(slowApi));
      }, { timeout: POLL_MS }).toBe(true).catch(() => {});

      await worker.dispatch({ kind: 'session/stop' });
      stopped = true;
      const matches = (await getEvents(worker, sessionId)).filter(
        (e) => e.type === 'net-request' && e.payload.url.includes(slowApi),
      );
      expect.soft(matches.length, `f(${kind}): expected exactly once`).toBe(1);
      expect.soft(matches[0]?.type === 'net-request' ? matches[0].payload.status : undefined, `f(${kind}): expected status 500`).toBe(500);
    } finally {
      await unwrapSendCommand(worker).catch(() => {});
      if (!stopped) await worker.dispatch({ kind: 'session/stop' }).catch(() => {});
      await worker.close();
      await server.close();
    }
  });

  test(`g. ${kind} frame (Network.enable hangs): records one gap warning and keeps capturing main page`, async () => {
    const server = await startServer(0);
    const worker = await launchWithWorkerOnly();
    let stopped = false;
    try {
      const { tabId, sessionId } = await openTabAndStart(worker, `http://shop.test:${server.port}/blank`);
      await wrapFrameSendCommand(worker, { hangNetworkEnable: true });
      await addIframe(worker, tabId, `http://pay.test:${server.port}${gapPath}`);
      await expect.poll(() => server.received.includes(`pay.test${gapPath}`), { timeout: POLL_MS }).toBe(true);

      await worker.evaluate(`chrome.scripting.executeScript({
        target: { tabId: ${tabId} },
        func: (msg, path) => { console.error(msg); fetch(path).catch(() => {}); },
        args: [${JSON.stringify(MARKERS.mainConsole)}, ${JSON.stringify(MARKERS.mainApi)}],
      })`);
      await expect.poll(() => server.received.includes(`shop.test${MARKERS.mainApi}`), { timeout: POLL_MS }).toBe(true);

      await expect.poll(async () => {
        const evs = await getEvents(worker, sessionId);
        return evs.some((e) => e.type === 'session-note' && e.payload.kind === 'warning' && e.payload.text.includes('Could not fully observe'));
      }, { timeout: POLL_MS }).toBe(true).catch(() => {});

      await worker.dispatch({ kind: 'session/stop' });
      stopped = true;
      const evs = await getEvents(worker, sessionId);
      const warnings = evs.filter(
        (e) =>
          e.type === 'session-note' &&
          e.payload.kind === 'warning' &&
          e.payload.text.includes('Could not fully observe') &&
          e.payload.text.includes(gapOrigin(server.port)),
      );
      const mainConsole = evs.some(
        (e) => e.type === 'console' && e.payload.level === 'error' && e.payload.text.includes(MARKERS.mainConsole) && e.payload.frame === undefined,
      );
      const mainNet = evs.find(
        (e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.mainApi) && e.payload.frame === undefined,
      );
      expect.soft(warnings.length, `g(${kind}): expected exactly one warning for ${gapOrigin(server.port)}`).toBe(1);
      expect.soft(mainConsole, `g(${kind}): main page console error missing`).toBe(true);
      expect.soft(mainNet?.type === 'net-request' ? mainNet.payload.status : undefined, `g(${kind}): main page failed request missing`).toBe(500);
    } finally {
      await unwrapSendCommand(worker).catch(() => {});
      if (!stopped) await worker.dispatch({ kind: 'session/stop' }).catch(() => {});
      await worker.close();
      await server.close();
    }
  });
}

for (const ending of ['timer', 'stop'] as const) {
  test(`h. unread no-store 500 (commands 700ms late, server 1500ms, ended by ${ending}): records once with status 500 and partial`, async () => {
    const server = await startServer(1500);
    const worker = await launchWithWorkerOnly();
    let stopped = false;
    try {
      const { tabId, sessionId } = await openTabAndStart(worker, `http://shop.test:${server.port}/blank`);
      await wrapFrameSendCommand(worker, { delayMs: 700 });
      await addIframe(worker, tabId, `http://pay.test:${server.port}/frame/no-store-slow`);
      await expect.poll(() => server.received.includes(`pay.test${MARKERS.noStoreApi}`), { timeout: POLL_MS }).toBe(true);

      if (ending === 'timer') {
        await expect.poll(async () => {
          const evs = await getEvents(worker, sessionId);
          return evs.some((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.noStoreApi));
        }, { timeout: POLL_MS }).toBe(true).catch(() => {});
        const beforeStop = (await getEvents(worker, sessionId)).filter(
          (e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.noStoreApi),
        );
        expect.soft(beforeStop.length, 'h(timer): expected record from timer before stop').toBe(1);
      } else {
        await new Promise((r) => setTimeout(r, 1_000));
      }

      await worker.dispatch({ kind: 'session/stop' });
      stopped = true;
      const matches = (await getEvents(worker, sessionId)).filter(
        (e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.noStoreApi),
      );
      expect.soft(matches.length, `h(${ending}): expected exactly once`).toBe(1);
      const rec = matches[0]?.type === 'net-request' ? matches[0].payload : undefined;
      expect.soft(rec?.status, `h(${ending}): expected status 500`).toBe(500);
      expect.soft(rec?.partial, `h(${ending}): expected partial: true`).toBe(true);
    } finally {
      await unwrapSendCommand(worker).catch(() => {});
      if (!stopped) await worker.dispatch({ kind: 'session/stop' }).catch(() => {});
      await worker.close();
      await server.close();
    }
  });
}

test('i. same-site login.pay.test frame added after pay.test failed request: request and log error recorded once with pay.test frame', async () => {
  const server = await startServer(0);
  const worker = await launchWithWorkerOnly();
  let stopped = false;
  try {
    const payOrigin = `http://pay.test:${server.port}`;
    const loginOrigin = `http://login.pay.test:${server.port}`;
    const { tabId, sessionId } = await openTabAndStart(worker, `http://shop.test:${server.port}/blank`);
    await addIframe(worker, tabId, `${payOrigin}/frame/shared-fail`);
    await expect.poll(() => server.received.includes(`pay.test${MARKERS.sharedFailApi}`), { timeout: POLL_MS }).toBe(true);

    await expect.poll(async () => {
      const evs = await getEvents(worker, sessionId);
      const hasReq = evs.some((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.sharedFailApi));
      const hasLog = evs.some((e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.message.includes('500'));
      return hasReq && hasLog;
    }, { timeout: POLL_MS }).toBe(true);

    await addIframe(worker, tabId, `${loginOrigin}/frame/login`);
    await expect.poll(() => server.received.includes('login.pay.test/frame/login'), { timeout: POLL_MS }).toBe(true);
    await expect.poll(async () => {
      const evs = await getEvents(worker, sessionId);
      return evs.some(
        (e) =>
          e.type === 'console' &&
          e.payload.text.includes(MARKERS.loginReadyConsole) &&
          e.payload.frame === loginOrigin,
      );
    }, { timeout: POLL_MS }).toBe(true);
    // Allow parallel Log.enable on login.pay.test to finish replaying shared-process entries.
    await new Promise((r) => setTimeout(r, 500));

    await worker.dispatch({ kind: 'session/stop' });
    stopped = true;
    const evs = await getEvents(worker, sessionId);
    const reqs = evs.filter((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.sharedFailApi));
    const logErrors = evs.filter(
      (e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.message.includes('500'),
    );
    expect.soft(reqs.length, 'i: expected failed request recorded exactly once').toBe(1);
    expect.soft(reqs[0]?.type === 'net-request' ? reqs[0].payload.frame : undefined, 'i: expected request frame to be pay.test').toBe(payOrigin);
    expect.soft(logErrors.length, 'i: expected log error recorded exactly once').toBe(1);
    expect.soft(logErrors[0]?.type === 'error' ? logErrors[0].payload.frame : undefined, 'i: expected log error frame to be pay.test').toBe(payOrigin);
  } finally {
    if (!stopped) await worker.dispatch({ kind: 'session/stop' }).catch(() => {});
    await worker.close();
    await server.close();
  }
});

test('j. main page failed GET before iframe b -> inner iframe a: main error not duplicated and inner failed GET recorded once', async () => {
  const server = await startServer(0);
  const worker = await launchWithWorkerOnly();
  let stopped = false;
  try {
    const shopOrigin = `http://shop.test:${server.port}`;
    const { tabId, sessionId } = await openTabAndStart(worker, `${shopOrigin}/blank`);

    await worker.evaluate(`chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      func: (path) => { fetch(path).catch(() => {}); },
      args: [${JSON.stringify(MARKERS.mainApi)}],
    })`);
    await expect.poll(() => server.received.includes(`shop.test${MARKERS.mainApi}`), { timeout: POLL_MS }).toBe(true);
    await expect.poll(async () => {
      const evs = await getEvents(worker, sessionId);
      const hasReq = evs.some((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.mainApi));
      const hasLog = evs.some((e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.frame === undefined && e.payload.message.includes('500'));
      return hasReq && hasLog;
    }, { timeout: POLL_MS }).toBe(true);

    await addIframe(worker, tabId, `http://pay.test:${server.port}/frame/inner-shop-host`);
    await expect.poll(() => server.received.includes(`shop.test${MARKERS.innerShopApi}`), { timeout: POLL_MS }).toBe(true);
    await expect.poll(async () => {
      const evs = await getEvents(worker, sessionId);
      const hasReq = evs.some((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.innerShopApi));
      const hasLog = evs.some((e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.frame === shopOrigin && e.payload.message.includes('500'));
      return hasReq && hasLog;
    }, { timeout: POLL_MS }).toBe(true);
    await new Promise((r) => setTimeout(r, 500));

    await worker.dispatch({ kind: 'session/stop' });
    stopped = true;
    const evs = await getEvents(worker, sessionId);
    const mainReqs = evs.filter((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.mainApi));
    const mainErrors = evs.filter((e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.frame === undefined && e.payload.message.includes('500'));
    const innerReqs = evs.filter((e) => e.type === 'net-request' && e.payload.url.includes(MARKERS.innerShopApi));
    const innerErrors = evs.filter((e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.frame === shopOrigin && e.payload.message.includes('500'));
    expect.soft(mainReqs.length, 'j: expected main failed GET recorded once').toBe(1);
    expect.soft(mainReqs[0]?.type === 'net-request' ? mainReqs[0].payload.frame : undefined, 'j: expected main request without frame label').toBeUndefined();
    expect.soft(mainErrors.length, 'j: expected main log error recorded once without frame label').toBe(1);
    expect.soft(innerReqs.length, 'j: expected inner failed GET recorded once').toBe(1);
    expect.soft(innerReqs[0]?.type === 'net-request' ? innerReqs[0].payload.frame : undefined, 'j: expected inner request labelled with shop origin').toBe(shopOrigin);
    expect.soft(innerErrors.length, 'j: expected inner log error recorded once with shop origin').toBe(1);
  } finally {
    if (!stopped) await worker.dispatch({ kind: 'session/stop' }).catch(() => {});
    await worker.close();
    await server.close();
  }
});

test('k. first-level and nested iframes whose documents return 500: one request and one error entry each', async () => {
  const server = await startServer(0);
  const worker = await launchWithWorkerOnly();
  let stopped = false;
  try {
    const payOrigin = `http://pay.test:${server.port}`;
    const bankOrigin = `http://bank.test:${server.port}`;
    const { tabId, sessionId } = await openTabAndStart(worker, `http://shop.test:${server.port}/blank`);

    const firstDocUrl = `${payOrigin}${MARKERS.doc500Path}`;
    const nestedDocUrl = `${bankOrigin}${MARKERS.nestedDoc500Path}`;
    await addIframe(worker, tabId, firstDocUrl);
    await addIframe(worker, tabId, `${payOrigin}/frame/nested-doc-500-host`);
    await expect.poll(
      () =>
        server.received.includes(`pay.test${MARKERS.doc500Path}`) &&
        server.received.includes(`bank.test${MARKERS.nestedDoc500Path}`),
      { timeout: POLL_MS },
    ).toBe(true);

    await expect.poll(async () => {
      const evs = await getEvents(worker, sessionId);
      const hasFirstReq = evs.some((e) => e.type === 'net-request' && e.payload.url === firstDocUrl);
      const hasNestedReq = evs.some((e) => e.type === 'net-request' && e.payload.url === nestedDocUrl);
      const hasFirstErr = evs.some((e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.frame === payOrigin && e.payload.message.includes('500'));
      const hasNestedErr = evs.some((e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.frame === bankOrigin && e.payload.message.includes('500'));
      return hasFirstReq && hasNestedReq && hasFirstErr && hasNestedErr;
    }, { timeout: POLL_MS }).toBe(true).catch(() => {});

    await worker.dispatch({ kind: 'session/stop' });
    stopped = true;
    const evs = await getEvents(worker, sessionId);
    const firstReqs = evs.filter((e) => e.type === 'net-request' && e.payload.url === firstDocUrl);
    const nestedReqs = evs.filter((e) => e.type === 'net-request' && e.payload.url === nestedDocUrl);
    const firstErrors = evs.filter((e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.frame === payOrigin && e.payload.message.includes('500'));
    const nestedErrors = evs.filter((e) => e.type === 'error' && e.payload.origin === 'log' && e.payload.frame === bankOrigin && e.payload.message.includes('500'));
    expect.soft(firstReqs.length, 'k: expected first-level doc 500 request once').toBe(1);
    expect.soft(firstReqs[0]?.type === 'net-request' ? firstReqs[0].payload.partial : undefined, 'k: first-level doc 500 should not be partial').toBeUndefined();
    expect.soft(nestedReqs.length, 'k: expected nested doc 500 request once').toBe(1);
    expect.soft(nestedReqs[0]?.type === 'net-request' ? nestedReqs[0].payload.partial : undefined, 'k: nested doc 500 should not be partial').toBeUndefined();
    expect.soft(firstErrors.length, 'k: expected first-level doc 500 error entry once').toBe(1);
    expect.soft(nestedErrors.length, 'k: expected nested doc 500 error entry once').toBe(1);
  } finally {
    if (!stopped) await worker.dispatch({ kind: 'session/stop' }).catch(() => {});
    await worker.close();
    await server.close();
  }
});
