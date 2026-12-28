import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BrowserContext, Worker } from '@playwright/test';
import type { SessionEvent } from '../lib/session/types';
import { test, expect, dispatch, tabIdForUrl } from './support';

const POLL_MS = 10_000;
const FAKE_CARD = '4242424242424242';

interface MarkerSet {
  console: string;
  exception: string;
  requestPath: string;
  secretBody: string;
  method: 'GET' | 'POST';
}

const MARKERS = {
  control: { console: 'SHOP_CONTROL_CONSOLE_ERR', exception: 'SHOP_CONTROL_EXCEPTION', requestPath: '/api/shop-control-fail', secretBody: 'SECRET_BODY_SHOP_CONTROL', method: 'GET' },
  existingPay: { console: 'PAY_EXISTING_CONSOLE_ERR', exception: 'PAY_EXISTING_EXCEPTION', requestPath: '/api/pay-existing-fail', secretBody: 'SECRET_BODY_PAY_EXISTING', method: 'POST' },
  newPay: { console: 'PAY_NEW_CONSOLE_ERR', exception: 'PAY_NEW_EXCEPTION', requestPath: '/api/pay-new-fail', secretBody: 'SECRET_BODY_PAY_NEW', method: 'GET' },
  nestedBank: { console: 'BANK_NESTED_CONSOLE_ERR', exception: 'BANK_NESTED_EXCEPTION', requestPath: '/api/bank-nested-fail', secretBody: 'SECRET_BODY_BANK_NESTED', method: 'GET' },
  removedPay: { console: 'PAY_REMOVED_CONSOLE_ERR', exception: 'PAY_REMOVED_EXCEPTION', requestPath: '/api/pay-removed-fail', secretBody: 'SECRET_BODY_PAY_REMOVED', method: 'GET' },
  survivingBank: { console: 'BANK_SURVIVING_CONSOLE_ERR', exception: 'BANK_SURVIVING_EXCEPTION', requestPath: '/api/bank-surviving-fail', secretBody: 'SECRET_BODY_BANK_SURVIVING', method: 'GET' },
} as const satisfies Record<string, MarkerSet>;

const PRIVATE_MARKERS = [
  MARKERS.existingPay.secretBody,
  MARKERS.newPay.secretBody,
  MARKERS.nestedBank.secretBody,
  MARKERS.removedPay.secretBody,
  MARKERS.survivingBank.secretBody,
  FAKE_CARD,
];

interface RecordedRequest {
  host: string;
  method: string;
  path: string;
  body: string;
}

interface CrossSiteServer {
  port: number;
  received: RecordedRequest[];
  close: () => Promise<void>;
}

const clickPage = (title: string, m: MarkerSet, postCard = false) => {
  const fetchCall = postCard
    ? `fetch(${JSON.stringify(m.requestPath)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cardNumber: ${JSON.stringify(FAKE_CARD)} }) }).catch(() => {});`
    : `fetch(${JSON.stringify(m.requestPath)}).catch(() => {});`;
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<button id="trigger" type="button">${title}</button>
<script>
  document.getElementById('trigger').addEventListener('click', () => {
    console.error(${JSON.stringify(m.console)});
    ${fetchCall}
    setTimeout(() => { throw new Error(${JSON.stringify(m.exception)}); }, 0);
  });
</script>`;
};

const loadPage = (title: string, loadedId: string, m: MarkerSet) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<script>
  console.error(${JSON.stringify(m.console)});
  fetch(${JSON.stringify(m.requestPath)}).catch(() => {});
</script>
<script>throw new Error(${JSON.stringify(m.exception)});</script>
<p id="loaded">${loadedId}</p>`;

async function startCrossSiteServer(): Promise<CrossSiteServer> {
  const received: RecordedRequest[] = [];
  let port = 0;
  const html = (res: http.ServerResponse, body: string) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  };
  const routes = (): Record<string, () => string> => ({
    'shop.test/control': () => clickPage('Trigger main errors', MARKERS.control),
    'shop.test/existing-frame': () => `<!doctype html><meta charset="utf-8"><iframe id="pay-frame" src="http://pay.test:${port}/frame/pay-existing"></iframe>`,
    'shop.test/blank': () => `<!doctype html><meta charset="utf-8"><p id="ready">shop-ready</p>`,
    'shop.test/two-frames': () => `<!doctype html><meta charset="utf-8"><iframe id="pay-frame" src="http://pay.test:${port}/frame/pay-removed"></iframe><iframe id="bank-frame" src="http://bank.test:${port}/frame/bank-surviving"></iframe>`,
    'pay.test/frame/pay-existing': () => clickPage('Pay now', MARKERS.existingPay, true),
    'pay.test/frame/pay-new': () => loadPage('Pay new', 'pay-new-loaded', MARKERS.newPay),
    'pay.test/frame/pay-nested-host': () => `<!doctype html><meta charset="utf-8"><p id="loaded">pay-nested-host-loaded</p><iframe id="bank-frame" src="http://bank.test:${port}/frame/bank-nested"></iframe>`,
    'bank.test/frame/bank-nested': () => loadPage('Bank nested', 'bank-nested-loaded', MARKERS.nestedBank),
    'pay.test/frame/pay-removed': () => clickPage('Trigger pay removed', MARKERS.removedPay),
    'bank.test/frame/bank-surviving': () => clickPage('Trigger bank surviving', MARKERS.survivingBank),
  });

  const server = http.createServer((req, res) => {
    const host = (req.headers.host ?? '').split(':')[0] ?? '';
    const pathname = new URL(req.url ?? '/', `http://${host || '127.0.0.1'}`).pathname;
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const pageFn = routes()[`${host}${pathname}`];
    if (pageFn) {
      html(res, pageFn());
      return;
    }
    const endpoint = Object.values(MARKERS).find((item) => item.requestPath === pathname);
    if (endpoint) {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'declined', marker: endpoint.secretBody }), () => {
          received.push({ host, method: req.method ?? '', path: pathname, body });
        });
      });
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

const getEvents = async (background: Worker, sessionId: string) =>
  (await dispatch<{ events: SessionEvent[] }>(background, { kind: 'events/get', sessionId })).events;

async function startRecording(background: Worker, tabUrlPrefix: string): Promise<string> {
  const tabId = await tabIdForUrl(background, tabUrlPrefix);
  const started = await dispatch<{ ok: boolean; session?: { id: string }; error?: string }>(background, {
    kind: 'session/start',
    tabId,
    settings: { screenshotPolicy: 'on-demand' },
  });
  expect(started.ok, started.error).toBe(true);
  const state = await dispatch<{ attachedTabIds: number[]; error?: string }>(background, { kind: 'session/getState' });
  expect(state.attachedTabIds, state.error).toContain(tabId);
  return started.session!.id;
}

async function withRecording(
  context: BrowserContext,
  background: Worker,
  url: string,
  prepare: (page: import('@playwright/test').Page) => Promise<void>,
  run: (page: import('@playwright/test').Page, sessionId: string) => Promise<void>,
  checkPrivate = true,
): Promise<void> {
  const page = await context.newPage();
  await page.goto(url);
  await prepare(page);
  const sessionId = await startRecording(background, url);
  let stopped = false;
  try {
    await run(page, sessionId);
    await dispatch(background, { kind: 'session/stop' });
    stopped = true;
    if (checkPrivate) {
      const serialized = JSON.stringify(await getEvents(background, sessionId));
      for (const marker of PRIVATE_MARKERS) {
        expect.soft(serialized, `Private marker ${marker} must not appear`).not.toContain(marker);
      }
    }
  } finally {
    if (!stopped) await dispatch(background, { kind: 'session/stop' }).catch(() => {});
  }
}

async function waitServerHit(host: string, m: MarkerSet, bodyContains?: string): Promise<void> {
  await expect.poll(
    () => server.received.some((r) =>
      r.host === host && r.method === m.method && r.path === m.requestPath && (!bodyContains || r.body.includes(bodyContains)),
    ),
    { timeout: POLL_MS, message: `Server did not receive ${m.method} ${host}${m.requestPath}` },
  ).toBe(true);
}

async function expectAllThree(
  background: Worker,
  sessionId: string,
  expected: MarkerSet,
  expectedFrame?: string,
): Promise<void> {
  await expect.soft.poll(async () => {
    const match = (await getEvents(background, sessionId)).find(
      (e) => e.type === 'console' && e.payload.level === 'error' && e.payload.text.includes(expected.console),
    );
    return match?.type === 'console' ? { found: true, frame: match.payload.frame } : undefined;
  }, { timeout: POLL_MS, message: `Expected console error ${expected.console}` }).toEqual({ found: true, frame: expectedFrame });

  await expect.soft.poll(async () => {
    const match = (await getEvents(background, sessionId)).find(
      (e) => e.type === 'error' && e.payload.origin === 'exception' && e.payload.message.includes(expected.exception),
    );
    return match?.type === 'error' ? { found: true, frame: match.payload.frame } : undefined;
  }, { timeout: POLL_MS, message: `Expected uncaught exception ${expected.exception}` }).toEqual({ found: true, frame: expectedFrame });

  await expect.soft.poll(async () => {
    const match = (await getEvents(background, sessionId)).find(
      (e) => e.type === 'net-request' && e.payload.method === expected.method && e.payload.url.includes(expected.requestPath),
    );
    return match?.type === 'net-request' ? { status: match.payload.status, frame: match.payload.frame } : undefined;
  }, { timeout: POLL_MS, message: `Expected ${expected.method} ${expected.requestPath} status 500` }).toEqual({ status: 500, frame: expectedFrame });
}

const appendIframe = (page: import('@playwright/test').Page, id: string, src: string) =>
  page.evaluate(({ frameId, frameSrc }) => {
    const iframe = document.createElement('iframe');
    iframe.id = frameId;
    iframe.src = frameSrc;
    document.body.appendChild(iframe);
  }, { frameId: id, frameSrc: src });

let server: CrossSiteServer;
test.beforeEach(async () => { server = await startCrossSiteServer(); });
test.afterEach(async () => { await server.close(); });

test('1. control: records console error, uncaught exception and failed request on shop.test', async ({ context, background }) => {
  await withRecording(context, background, `http://shop.test:${server.port}/control`, async () => {}, async (page, sessionId) => {
    await page.locator('#trigger').click();
    await waitServerHit('shop.test', MARKERS.control);
    await expectAllThree(background, sessionId, MARKERS.control);
  }, false);
});

test('2. existing frame: records errors and failed POST from a pay.test iframe loaded before recording', async ({ context, background }) => {
  await withRecording(
    context,
    background,
    `http://shop.test:${server.port}/existing-frame`,
    async (page) => {
      await expect(page.frameLocator('#pay-frame').locator('#trigger')).toBeVisible();
      await expect.poll(() => page.frames().some((f) => f.url().startsWith(`http://pay.test:${server.port}/frame/pay-existing`))).toBe(true);
    },
    async (page, sessionId) => {
      await page.frameLocator('#pay-frame').locator('#trigger').click();
      await waitServerHit('pay.test', MARKERS.existingPay, FAKE_CARD);
      await expectAllThree(background, sessionId, MARKERS.existingPay, `http://pay.test:${server.port}`);
    },
  );
});

test('3. new frame: records errors and failed GET from a pay.test iframe added after recording starts', async ({ context, background }) => {
  await withRecording(
    context,
    background,
    `http://shop.test:${server.port}/blank`,
    async (page) => { await expect(page.locator('#ready')).toHaveText('shop-ready'); },
    async (page, sessionId) => {
      await appendIframe(page, 'pay-frame', `http://pay.test:${server.port}/frame/pay-new`);
      await expect(page.frameLocator('#pay-frame').locator('#loaded')).toHaveText('pay-new-loaded');
      await expect.poll(() => page.frames().some((f) => f.url().startsWith(`http://pay.test:${server.port}/frame/pay-new`))).toBe(true);
      await waitServerHit('pay.test', MARKERS.newPay);
      await expectAllThree(background, sessionId, MARKERS.newPay, `http://pay.test:${server.port}`);
    },
  );
});

test('4. nested frame: records errors and failed GET from a bank.test iframe inside a pay.test iframe', async ({ context, background }) => {
  await withRecording(
    context,
    background,
    `http://shop.test:${server.port}/blank`,
    async (page) => { await expect(page.locator('#ready')).toHaveText('shop-ready'); },
    async (page, sessionId) => {
      await appendIframe(page, 'pay-frame', `http://pay.test:${server.port}/frame/pay-nested-host`);
      const pay = page.frameLocator('#pay-frame');
      await expect(pay.locator('#loaded')).toHaveText('pay-nested-host-loaded');
      await expect(pay.frameLocator('#bank-frame').locator('#loaded')).toHaveText('bank-nested-loaded');
      await expect.poll(() => page.frames().some((f) => f.url().startsWith(`http://pay.test:${server.port}/frame/pay-nested-host`))).toBe(true);
      await expect.poll(() => page.frames().some((f) => f.url().startsWith(`http://bank.test:${server.port}/frame/bank-nested`))).toBe(true);
      await waitServerHit('bank.test', MARKERS.nestedBank);
      await expectAllThree(background, sessionId, MARKERS.nestedBank, `http://bank.test:${server.port}`);
    },
  );
});

test('5. removed frame: removing one cross-site iframe does not stop recording errors from another', async ({ context, background }) => {
  await withRecording(
    context,
    background,
    `http://shop.test:${server.port}/two-frames`,
    async (page) => {
      await expect(page.frameLocator('#pay-frame').locator('#trigger')).toBeVisible();
      await expect(page.frameLocator('#bank-frame').locator('#trigger')).toBeVisible();
    },
    async (page, sessionId) => {
      await page.frameLocator('#pay-frame').locator('#trigger').click();
      await waitServerHit('pay.test', MARKERS.removedPay);
      await expectAllThree(background, sessionId, MARKERS.removedPay, `http://pay.test:${server.port}`);
      await page.evaluate(() => document.getElementById('pay-frame')?.remove());
      await expect.poll(() => !page.frames().some((f) => f.url().startsWith(`http://pay.test:${server.port}/frame/pay-removed`))).toBe(true);
      await page.frameLocator('#bank-frame').locator('#trigger').click();
      await waitServerHit('bank.test', MARKERS.survivingBank);
      await expectAllThree(background, sessionId, MARKERS.survivingBank, `http://bank.test:${server.port}`);
    },
  );
});
