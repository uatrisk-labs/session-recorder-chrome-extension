/**
 * Raw CDP launcher for unpaused-frame tests.
 *
 * Launches Chromium directly with `child_process` and opens a single WebSocket
 * to the extension's MV3 service worker target only — never attaching to any
 * page or iframe, and never sending `Target.setAutoAttach`.
 */
import { chromium } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '.output',
  'chrome-mv3',
);

interface JsonTarget {
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface RawWorkerSession {
  evaluate: <T = unknown>(expression: string) => Promise<T>;
  dispatch: <T = unknown>(msg: Record<string, unknown>) => Promise<T>;
  close: () => Promise<void>;
}

function waitForDebugPort(proc: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chromium DevTools port. stderr:\n${stderr}`));
    }, 20_000);
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early with code ${code}. stderr:\n${stderr}`));
    });
    proc.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitForServiceWorkerWs(port: number): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = (await res.json()) as JsonTarget[];
        const sw = targets.find(
          (t) =>
            t.type === 'service_worker' &&
            t.url.startsWith('chrome-extension://') &&
            t.url.endsWith('/background.js') &&
            typeof t.webSocketDebuggerUrl === 'string',
        );
        if (sw?.webSocketDebuggerUrl) return sw.webSocketDebuggerUrl;
      }
    } catch {
      /* keep polling until browser serves /json/list */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for extension service worker target on port ${port}`);
}

export async function launchWithWorkerOnly(): Promise<RawWorkerSession> {
  const profileDir = mkdtempSync(path.join(tmpdir(), 'recorder-unpaused-e2e-'));
  const proc = spawn(
    chromium.executablePath(),
    [
      '--headless=new',
      // Ubuntu CI runners block Chromium's user-namespace sandbox under AppArmor.
      ...(process.env.CI && process.platform === 'linux' ? ['--no-sandbox'] : []),
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      `--disable-extensions-except=${EXT_PATH}`,
      `--load-extension=${EXT_PATH}`,
      '--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-domain-reliability',
      '--no-pings',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    // Own a process group so teardown can terminate Chromium's child processes too.
    { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' },
  );

  let ws: WebSocket | undefined;
  const signalBrowser = (signal: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32' && proc.pid !== undefined) {
        process.kill(-proc.pid, signal);
      } else {
        proc.kill(signal);
      }
    } catch {
      /* already exited */
    }
  };
  const closeAll = async () => {
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    if (proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          signalBrowser('SIGKILL');
        }, 5_000);
        // Wait for `close` (not `exit`) so child processes inheriting stderr
        // have finished writing to profileDir before we remove it.
        proc.once('close', () => {
          clearTimeout(killTimer);
          resolve();
        });
        signalBrowser('SIGTERM');
      });
    }
    rmSync(profileDir, { recursive: true, force: true });
  };

  try {
    const port = await waitForDebugPort(proc);
    const wsUrl = await waitForServiceWorkerWs(port);
    ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws!.addEventListener('open', () => resolve(), { once: true });
      ws!.addEventListener('error', (ev) => reject(new Error(`WS error: ${String(ev)}`)), { once: true });
    });

    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
        error?: { message?: string };
      };
      if (msg.id === undefined) return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message ?? 'CDP error'));
      } else if (msg.result?.exceptionDetails) {
        const detail = msg.result.exceptionDetails.exception?.description ?? msg.result.exceptionDetails.text ?? 'Evaluation failed';
        entry.reject(new Error(detail));
      } else {
        entry.resolve(msg.result?.result?.value);
      }
    });

    const evaluate = async <T = unknown>(expression: string): Promise<T> => {
      const id = nextId++;
      return await new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: (v) => resolve(v as T),
          reject,
        });
        ws!.send(
          JSON.stringify({
            id,
            method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      });
    };

    // Wait briefly until the background script installs `__srTest`.
    const readyDeadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < readyDeadline) {
      ready = await evaluate<boolean>('typeof globalThis.__srTest === "function"');
      if (ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!ready) {
      throw new Error(`Extension service worker ${wsUrl} never defined globalThis.__srTest`);
    }

    const dispatch = <T = unknown>(msg: Record<string, unknown>): Promise<T> =>
      evaluate<T>(`globalThis.__srTest(${JSON.stringify(msg)})`);

    return { evaluate, dispatch, close: closeAll };
  } catch (err) {
    await closeAll();
    throw err;
  }
}
