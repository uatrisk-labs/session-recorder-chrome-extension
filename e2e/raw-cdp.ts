/**
 * Starts Chromium with the built extension and talks only to the extension's
 * service worker. Playwright would attach to every page and pause new iframes.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import { EXT_PATH } from './support';

export interface RawWorkerSession {
  evaluate: <T = unknown>(expression: string) => Promise<T>;
  dispatch: <T = unknown>(msg: Record<string, unknown>) => Promise<T>;
  close: () => Promise<void>;
}

export async function launchWithWorkerOnly(): Promise<RawWorkerSession> {
  const profile = mkdtempSync(path.join(tmpdir(), 'recorder-raw-e2e-'));
  const browser = spawn(
    chromium.executablePath(),
    [
      '--headless=new',
      // Ubuntu CI runners block Chromium's sandbox, as Playwright's own launch assumes.
      ...(process.env.CI ? ['--no-sandbox'] : []),
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      `--disable-extensions-except=${EXT_PATH}`,
      `--load-extension=${EXT_PATH}`,
      // Chrome's own extensions also have a /background.js.
      '--disable-component-extensions-with-background-pages',
      '--host-resolver-rules=MAP * 127.0.0.1',
      '--disable-background-networking',
      '--no-first-run',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const closed = once(browser, 'close');
  const close = async () => {
    browser.kill('SIGKILL');
    await closed;
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };

  try {
    let stderr = '';
    browser.stderr.on('data', (chunk) => (stderr += chunk));
    const debugPort = () => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr)?.[1];
    await expect.poll(debugPort, { timeout: 20_000 }).toBeDefined();

    let workerUrl: string | undefined;
    await expect
      .poll(async () => {
        const targets = (await (await fetch(`http://127.0.0.1:${debugPort()}/json/list`)).json()) as
          { type: string; url: string; webSocketDebuggerUrl: string }[];
        workerUrl = targets.find((t) => t.type === 'service_worker' && t.url.endsWith('/background.js'))
          ?.webSocketDebuggerUrl;
        return workerUrl;
      })
      .toBeDefined();
    const socket = new WebSocket(workerUrl!);
    await once(socket, 'open');

    let lastId = 0;
    const evaluate = <T = unknown>(expression: string) =>
      new Promise<T>((resolve, reject) => {
        const id = ++lastId;
        const onMessage = ({ data }: MessageEvent) => {
          const reply = JSON.parse(String(data));
          if (reply.id !== id) return;
          socket.removeEventListener('message', onMessage);
          const failure = reply.error ?? reply.result.exceptionDetails;
          if (failure) reject(new Error(JSON.stringify(failure)));
          else resolve(reply.result.result.value as T);
        };
        socket.addEventListener('message', onMessage);
        const params = { expression, awaitPromise: true, returnByValue: true };
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params }));
      });
    await expect.poll(() => evaluate('typeof __srTest')).toBe('function');

    return { evaluate, dispatch: (msg) => evaluate(`__srTest(${JSON.stringify(msg)})`), close };
  } catch (error) {
    await close();
    throw error;
  }
}
