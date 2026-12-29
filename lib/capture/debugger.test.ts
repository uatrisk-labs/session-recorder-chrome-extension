import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DebuggerManager } from './debugger';

type EventListener = (
  source: chrome.debugger.Debuggee,
  method: string,
  params?: object,
) => void;
type DetachListener = (source: chrome.debugger.Debuggee, reason: string) => void;

interface RecordedCommand {
  target: Record<string, unknown>;
  method: string;
  params?: object;
}

function installFakeChromeDebugger(
  handler?: (
    target: Record<string, unknown>,
    method: string,
    params: object | undefined,
    cb: (result?: object) => void,
  ) => void,
) {
  const eventListeners = new Set<EventListener>();
  const detachListeners = new Set<DetachListener>();
  const commands: RecordedCommand[] = [];
  const detachCalls: Record<string, unknown>[] = [];
  const runtime: { lastError?: { message: string } } = {};

  const fakeChrome = {
    runtime,
    debugger: {
      onEvent: {
        addListener: (fn: EventListener) => eventListeners.add(fn),
        removeListener: (fn: EventListener) => eventListeners.delete(fn),
      },
      onDetach: {
        addListener: (fn: DetachListener) => detachListeners.add(fn),
        removeListener: (fn: DetachListener) => detachListeners.delete(fn),
      },
      attach: vi.fn((_target: chrome.debugger.Debuggee, _ver: string, cb: () => void) => {
        runtime.lastError = undefined;
        cb();
      }),
      detach: vi.fn((target: chrome.debugger.Debuggee, cb: () => void) => {
        detachCalls.push({ ...target });
        runtime.lastError = undefined;
        cb();
      }),
      sendCommand: vi.fn(
        (
          target: chrome.debugger.Debuggee,
          method: string,
          params: object | undefined,
          cb: (result?: object) => void,
        ) => {
          const t = { ...target } as Record<string, unknown>;
          commands.push({ target: t, method, params });
          if (handler) {
            handler(t, method, params, (res) => {
              cb(res);
            });
            return;
          }
          runtime.lastError = undefined;
          cb({});
        },
      ),
    },
  };

  vi.stubGlobal('chrome', fakeChrome);

  return {
    commands,
    detachCalls,
    runtime,
    eventListeners,
    detachListeners,
    emitEvent: (source: Record<string, unknown>, method: string, params?: object) => {
      for (const fn of [...eventListeners]) {
        fn(source as chrome.debugger.Debuggee, method, params);
      }
    },
    emitDetach: (source: Record<string, unknown>, reason = 'canceled_by_user') => {
      for (const fn of [...detachListeners]) {
        fn(source as chrome.debugger.Debuggee, reason);
      }
    },
  };
}

describe('DebuggerManager cross-site frame capture', () => {
  let dbg: DebuggerManager | undefined;

  beforeEach(() => {
    dbg = undefined;
  });

  afterEach(() => {
    dbg?.dispose();
    vi.unstubAllGlobals();
  });

  it('runs the normal main-page attach sequence first, then fires Target.setAutoAttach with iframe filter and no pause', async () => {
    const order: string[] = [];
    const fake = installFakeChromeDebugger((target, method, _params, cb) => {
      order.push(`${target.sessionId ?? 'main'}:${method}`);
      fake.runtime.lastError = undefined;
      cb({});
    });
    dbg = new DebuggerManager();

    await dbg.attach(7);

    expect(order).toEqual([
      'main:Network.enable',
      'main:Page.enable',
      'main:Runtime.enable',
      'main:Log.enable',
      'main:Target.setAutoAttach',
    ]);
    expect(fake.commands[4]).toEqual({
      target: { tabId: 7 },
      method: 'Target.setAutoAttach',
      params: {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: 'iframe', exclude: false }],
      },
    });
    expect(dbg.attachedTabs()).toEqual([7]);
  });

  it('does not fail, roll back, or detach the main page when Target.setAutoAttach fails', async () => {
    const fake = installFakeChromeDebugger((_target, method, _params, cb) => {
      if (method === 'Target.setAutoAttach') {
        fake.runtime.lastError = { message: 'Method not found' };
        cb(undefined);
        fake.runtime.lastError = undefined;
        return;
      }
      fake.runtime.lastError = undefined;
      cb({});
    });
    dbg = new DebuggerManager();

    await expect(dbg.attach(1)).resolves.toBeUndefined();
    expect(dbg.isAttached(1)).toBe(true);
    expect(fake.detachCalls).toHaveLength(0);
  });

  it('does not delay attach() when Target.setAutoAttach never answers', async () => {
    const fake = installFakeChromeDebugger((_target, method, _params, cb) => {
      if (method === 'Target.setAutoAttach') return; // intentionally never answers
      fake.runtime.lastError = undefined;
      cb({});
    });
    dbg = new DebuggerManager();

    await expect(dbg.attach(2)).resolves.toBeUndefined();
    expect(dbg.isAttached(2)).toBe(true);
  });

  it('fires all four frame commands at once even when one never answers, and isolates errors and sync throws', async () => {
    const fake = installFakeChromeDebugger((target, method, _params, cb) => {
      if (target.sessionId === 'frame-1') {
        if (method === 'Network.enable') return; // never answers
        if (method === 'Runtime.enable') {
          throw new Error('sessionId not supported');
        }
        if (method === 'Log.enable') {
          fake.runtime.lastError = { message: 'log failed' };
          cb(undefined);
          fake.runtime.lastError = undefined;
          return;
        }
      }
      fake.runtime.lastError = undefined;
      cb({});
    });
    dbg = new DebuggerManager();
    const attachedFrames: string[] = [];
    dbg.onFrameAttach((_tabId, sid) => attachedFrames.push(sid));

    await dbg.attach(5);
    fake.emitEvent({ tabId: 5 }, 'Target.attachedToTarget', {
      sessionId: 'frame-1',
      targetInfo: { type: 'iframe', targetId: 't-1', url: 'https://pay.test/' },
    });

    expect(attachedFrames).toEqual(['frame-1']);
    const frameCmds = fake.commands.filter((c) => c.target.sessionId === 'frame-1');
    expect(frameCmds.map((c) => c.method)).toEqual([
      'Network.enable',
      'Target.setAutoAttach',
      'Runtime.enable',
      'Log.enable',
    ]);
    expect(frameCmds[0]!.params).toEqual({
      maxTotalBufferSize: 0,
      maxResourceBufferSize: 0,
    });
    expect(frameCmds[1]!.params).toEqual({
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: 'iframe', exclude: false }],
    });
  });

  it('ignores non-iframe targets such as workers', async () => {
    const fake = installFakeChromeDebugger();
    dbg = new DebuggerManager();
    const attachedFrames: string[] = [];
    dbg.onFrameAttach((_tabId, sid) => attachedFrames.push(sid));

    await dbg.attach(3);
    fake.emitEvent({ tabId: 3 }, 'Target.attachedToTarget', {
      sessionId: 'worker-1',
      targetInfo: { type: 'worker', url: 'https://shop.test/sw.js' },
    });

    expect(attachedFrames).toEqual([]);
    expect(fake.commands.filter((c) => c.target.sessionId === 'worker-1')).toHaveLength(0);
  });

  it('ignores events from unknown or closed sessions and never routes frame events to main handlers', async () => {
    const fake = installFakeChromeDebugger();
    dbg = new DebuggerManager();
    const mainEvents: string[] = [];
    const frameEvents: string[] = [];
    dbg.onEvent((_tabId, method) => mainEvents.push(method));
    dbg.onFrameEvent((_tabId, sid, method) => frameEvents.push(`${sid}:${method}`));

    await dbg.attach(4);
    fake.emitEvent({ tabId: 4, sessionId: 'unknown' }, 'Runtime.consoleAPICalled', {});
    fake.emitEvent({ tabId: 4 }, 'Target.attachedToTarget', {
      sessionId: 'frame-a',
      targetInfo: { type: 'iframe', url: 'https://pay.test/' },
    });
    fake.emitEvent({ tabId: 4, sessionId: 'frame-a' }, 'Runtime.consoleAPICalled', {});
    fake.emitEvent({ tabId: 4 }, 'Target.detachedFromTarget', { sessionId: 'frame-a' });
    fake.emitEvent({ tabId: 4, sessionId: 'frame-a' }, 'Network.requestWillBeSent', {});
    fake.emitEvent({ tabId: 4 }, 'Log.entryAdded', {});

    expect(frameEvents).toEqual(['frame-a:Runtime.consoleAPICalled']);
    expect(mainEvents).toEqual(['Log.entryAdded']);
  });

  it('tracks nested frames and removes children when their parent frame detaches', async () => {
    const fake = installFakeChromeDebugger();
    dbg = new DebuggerManager();
    const detached: string[] = [];
    const tabDetached: number[] = [];
    const frameEvents: string[] = [];
    dbg.onFrameDetach((_tabId, sid) => detached.push(sid));
    dbg.onDetach((tabId) => tabDetached.push(tabId));
    dbg.onFrameEvent((_tabId, sid, method) => frameEvents.push(`${sid}:${method}`));

    await dbg.attach(9);
    fake.emitEvent({ tabId: 9 }, 'Target.attachedToTarget', {
      sessionId: 'pay',
      targetInfo: { type: 'iframe', url: 'https://pay.test/' },
    });
    fake.emitEvent({ tabId: 9, sessionId: 'pay' }, 'Target.attachedToTarget', {
      sessionId: 'bank',
      targetInfo: { type: 'iframe', url: 'https://bank.test/' },
    });

    // Closing the parent removes both child and parent without detaching the tab.
    fake.emitEvent({ tabId: 9 }, 'Target.detachedFromTarget', { sessionId: 'pay' });
    expect(detached).toEqual(['bank', 'pay']);
    expect(tabDetached).toEqual([]);
    expect(dbg.isAttached(9)).toBe(true);

    fake.emitEvent({ tabId: 9, sessionId: 'bank' }, 'Runtime.consoleAPICalled', {});
    fake.emitEvent({ tabId: 9, sessionId: 'pay' }, 'Runtime.consoleAPICalled', {});
    expect(frameEvents).toEqual([]);
  });

  it('treats onDetach with a sessionId as a frame detach, not a tab detach', async () => {
    const fake = installFakeChromeDebugger();
    dbg = new DebuggerManager();
    const tabDetached: number[] = [];
    const frameDetached: string[] = [];
    dbg.onDetach((tabId) => tabDetached.push(tabId));
    dbg.onFrameDetach((_tabId, sid) => frameDetached.push(sid));

    await dbg.attach(10);
    fake.emitEvent({ tabId: 10 }, 'Target.attachedToTarget', {
      sessionId: 'f1',
      targetInfo: { type: 'iframe', url: 'https://pay.test/' },
    });
    fake.emitDetach({ tabId: 10, sessionId: 'f1' }, 'target_closed');

    expect(tabDetached).toEqual([]);
    expect(frameDetached).toEqual(['f1']);
    expect(dbg.isAttached(10)).toBe(true);
  });

  it('clears frame state on detach() and dispose()', async () => {
    const fake = installFakeChromeDebugger();
    dbg = new DebuggerManager();
    const frameDetached: string[] = [];
    dbg.onFrameDetach((_tabId, sid) => frameDetached.push(sid));

    await dbg.attach(11);
    fake.emitEvent({ tabId: 11 }, 'Target.attachedToTarget', {
      sessionId: 'f1',
      targetInfo: { type: 'iframe', url: 'https://pay.test/' },
    });
    await dbg.detach(11);
    expect(frameDetached).toEqual(['f1']);
    expect(dbg.attachedTabs()).toEqual([]);

    await dbg.attach(12);
    fake.emitEvent({ tabId: 12 }, 'Target.attachedToTarget', {
      sessionId: 'f2',
      targetInfo: { type: 'iframe', url: 'https://bank.test/' },
    });
    dbg.dispose();
    expect(fake.eventListeners.size).toBe(0);
    expect(fake.detachListeners.size).toBe(0);
  });

  it('reports gap warnings for failed/timed-out enable commands, early frame close, and setAutoAttach, while suppressing warnings on tab close', async () => {
    vi.useFakeTimers();
    try {
      const gaps: Array<{ tabId: number; sessionId?: string; reason: string }> = [];
      let lateCallback: (() => void) | undefined;
      const fake = installFakeChromeDebugger((target, method, _params, cb) => {
        if (target.tabId === 20 && !target.sessionId && method === 'Target.setAutoAttach') {
          return; // main-tab auto-attach hangs
        }
        if (target.sessionId === 'hang-net' && method === 'Network.enable') {
          lateCallback = () => {
            fake.runtime.lastError = undefined;
            cb({});
          };
          return;
        }
        if (target.sessionId === 'parent-aa' && method === 'Target.setAutoAttach') {
          fake.runtime.lastError = { message: 'denied' };
          cb(undefined);
          fake.runtime.lastError = undefined;
          return;
        }
        if (target.sessionId === 'early-close' && method === 'Log.enable') {
          return; // frame closes before Log.enable answers
        }
        if (target.sessionId === 'tab-close' && method === 'Network.enable') {
          return; // tab closes before Network.enable answers
        }
        fake.runtime.lastError = undefined;
        cb({});
      });
      dbg = new DebuggerManager();
      const api = dbg as unknown as {
        onFrameGap?: (h: (gap: { tabId: number; sessionId?: string; reason: string }) => void) => void;
      };
      expect(typeof api.onFrameGap).toBe('function');
      api.onFrameGap!((gap) => gaps.push(gap));

      await dbg.attach(20);
      vi.advanceTimersByTime(5_000);
      expect(gaps).toContainEqual({ tabId: 20, reason: 'auto-attach' });

      await dbg.attach(21);
      fake.emitEvent({ tabId: 21 }, 'Target.attachedToTarget', {
        sessionId: 'parent-aa',
        targetInfo: { type: 'iframe', url: 'https://pay.test/' },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(gaps).toContainEqual({ tabId: 21, sessionId: 'parent-aa', reason: 'auto-attach' });

      fake.emitEvent({ tabId: 21 }, 'Target.attachedToTarget', {
        sessionId: 'early-close',
        targetInfo: { type: 'iframe', url: 'https://early.test/' },
      });
      fake.emitEvent({ tabId: 21 }, 'Target.detachedFromTarget', { sessionId: 'early-close' });
      expect(gaps).toContainEqual({ tabId: 21, sessionId: 'early-close', reason: 'frame' });

      fake.emitEvent({ tabId: 21 }, 'Target.attachedToTarget', {
        sessionId: 'hang-net',
        targetInfo: { type: 'iframe', url: 'https://hang.test/' },
      });
      vi.advanceTimersByTime(5_000);
      expect(gaps).toContainEqual({ tabId: 21, sessionId: 'hang-net', reason: 'frame' });
      // Late answer must not throw or emit again.
      const beforeLate = gaps.length;
      lateCallback?.();
      expect(gaps.length).toBe(beforeLate);

      await dbg.attach(22);
      fake.emitEvent({ tabId: 22 }, 'Target.attachedToTarget', {
        sessionId: 'tab-close',
        targetInfo: { type: 'iframe', url: 'https://closing.test/' },
      });
      const beforeTabClose = gaps.length;
      fake.emitDetach({ tabId: 22 }, 'target_closed');
      vi.advanceTimersByTime(10_000);
      expect(gaps.length).toBe(beforeTabClose);
    } finally {
      vi.useRealTimers();
    }
  });
});
