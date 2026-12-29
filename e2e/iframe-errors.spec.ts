/**
 * Playwright pauses new iframes, which hides the race between an iframe's first
 * requests and the recorder. So these tests drive Chromium only through the
 * extension's service worker, and nothing else is attached to the page.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import type { SessionEvent } from '../lib/session/types';
import { launchWithWorkerOnly, type RawWorkerSession } from './raw-cdp';

const SECRET = 'SECRET_IN_A_BODY';

/** A page that logs, throws and sends a failing request while it loads. */
const failing = (name: string) => `<!doctype html><script>
  console.error('${name} console');
  fetch('/api/${name}', { method: 'POST', body: '${SECRET}' });
  setTimeout(() => { throw new Error('${name} exception'); });
</script>`;

let server: http.Server;
let port: number;
let worker: RawWorkerSession;

test.beforeEach(async () => {
  server = http.createServer((req, res) => {
    const api = req.url!.startsWith('/api/');
    const pages: Record<string, string> = {
      '/outer': failing('outer') + `<iframe src="http://bank.test:${port}/nested"></iframe>`,
      '/nested': failing('nested'),
    };
    res.writeHead(api ? 500 : 200, { 'content-type': 'text/html' });
    res.end(api ? SECRET : (pages[req.url!] ?? '<!doctype html>'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  worker = await launchWithWorkerOnly();
});

test.afterEach(async () => {
  await worker.close();
  server.closeAllConnections();
  server.close();
});

/** Records a page, adds a pay.test iframe with a bank.test iframe inside, and returns the events. */
async function record(beforeIframe: string, done: (events: string) => boolean): Promise<SessionEvent[]> {
  const url = `http://shop.test:${port}/`;
  const tabId = await worker.evaluate<number>(`(async () => {
    const { id } = await chrome.tabs.create({ url: ${JSON.stringify(url)} });
    while ((await chrome.tabs.get(id)).status !== 'complete') await new Promise((r) => setTimeout(r, 50));
    return id;
  })()`);
  const started = await worker.dispatch<{ ok: boolean; session: { id: string }; error?: string }>({
    kind: 'session/start',
    tabId,
    settings: { screenshotPolicy: 'on-demand', captureApiSpec: true },
  });
  expect(started.ok, started.error).toBe(true);
  await worker.evaluate(beforeIframe);
  await worker.evaluate(`chrome.scripting.executeScript({
    target: { tabId: ${tabId} },
    world: 'MAIN',
    func: (src) => {
      document.body.append(Object.assign(document.createElement('iframe'), { src }));
      setTimeout(() => console.error('main page still recorded'), 1500);
    },
    args: ['http://pay.test:${port}/outer'],
  })`);
  const read = async () =>
    (await worker.dispatch<{ events: SessionEvent[] }>({ kind: 'events/get', sessionId: started.session.id })).events;
  await expect.poll(async () => done(JSON.stringify(await read()))).toBe(true);
  await worker.dispatch({ kind: 'session/stop' });
  return read();
}

/** Makes every debugger command to an iframe run through `body`, with the real call as `run`. */
const intercept = (body: string) => `(() => {
  const real = chrome.debugger.sendCommand.bind(chrome.debugger);
  chrome.debugger.sendCommand = (target, ...rest) => {
    const run = () => real(target, ...rest);
    if (!target.sessionId) return run();
    ${body}
  };
})()`;

const everything = (text: string) =>
  ['outer', 'nested'].every((name) =>
    [`${name} console`, `${name} exception`, `/api/${name}`].every((part) => text.includes(part)),
  );

/** The failed request is in the timeline: as a request, or as Chrome's error with its URL. */
function expectFailedRequest(events: SessionEvent[], name: string): void {
  const requests = events.filter((e) => e.type === 'net-request' && e.payload.url.endsWith(`/api/${name}`));
  const logs = events.filter((e) => e.type === 'error' && e.payload.message.includes(`/api/${name}`));
  expect(requests.length, `${name}: at most one request`).toBeLessThanOrEqual(1);
  for (const e of requests) expect(e.payload).toMatchObject({ method: 'POST', status: 500 });
  expect(logs.length, `${name}: one browser error`).toBe(1);
  expect(logs[0]!.type === 'error' && logs[0]!.payload.message).toContain('500');
}

test('records the errors of an iframe and of an iframe inside it', async () => {
  const events = await record('0', everything);
  expectFailedRequest(events, 'outer');
  expectFailedRequest(events, 'nested');
  expect(JSON.stringify(events)).not.toContain(SECRET);
});

test('still records errors from before the recorder joined the iframe', async () => {
  const events = await record(intercept('setTimeout(run, 700);'), everything);
  expectFailedRequest(events, 'outer');
  expectFailedRequest(events, 'nested');
});

test('keeps recording the page when an iframe never answers', async () => {
  await record(intercept(''), (text) => text.includes('main page still recorded'));
});
