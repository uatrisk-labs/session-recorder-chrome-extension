/**
 * Thin wrapper over `chrome.debugger` (CDP protocol `1.3`).
 *
 * Owns the debugger attachment for every session tab: attaching enables the
 * Network/Page/Runtime/Log domains, `send()` promisifies `sendCommand`, and a
 * single `onEvent`/`onDetach` pair (registered once in the constructor) fans out
 * to the capturers that register handlers. All the ugly `chrome.runtime.lastError`
 * plumbing and the human-readable error phrasing live here so the callers can
 * work in plain async/await.
 */

/** A CDP protocol event, routed to every registered handler. */
export type CdpEventHandler = (
  tabId: number,
  method: string,
  params: Record<string, unknown>,
) => void;

/** A CDP protocol event from a cross-site iframe target, routed to frame handlers. */
export type FrameCdpEventHandler = (
  tabId: number,
  sessionId: string,
  method: string,
  params: Record<string, unknown>,
) => void;

/** Fired when a cross-site iframe target attaches under a recorded tab. */
export type FrameAttachHandler = (
  tabId: number,
  sessionId: string,
  targetInfo: Record<string, unknown>,
) => void;

/** Fired when a cross-site iframe target detaches (or its parent frame/tab closes). */
export type FrameDetachHandler = (tabId: number, sessionId: string) => void;

/** Reported when a tab or cross-site frame cannot be fully observed. */
export interface FrameGapWarning {
  tabId: number;
  /** Undefined for tab-level `Target.setAutoAttach` failures. */
  sessionId?: string;
  /** `'frame'` for Network/Runtime/Log enable failures or early close; `'auto-attach'` for `Target.setAutoAttach`. */
  reason: 'frame' | 'auto-attach';
}

export type FrameGapHandler = (warning: FrameGapWarning) => void;

/** Fired when the debugger detaches from a tab (DevTools opened, tab closed, …). */
export type DetachHandler = (tabId: number, reason: string) => void;

const PROTOCOL_VERSION = '1.3';
const FRAME_ENABLE_TIMEOUT_MS = 5_000;
const REQUIRED_FRAME_COMMANDS = new Set(['Network.enable', 'Runtime.enable', 'Log.enable']);

/**
 * Auto-attach parameters for cross-site iframes. `waitForDebuggerOnStart: false`
 * ensures a frame is never paused even if the extension stalls.
 */
const AUTO_ATTACH_PARAMS = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: 'iframe', exclude: false }],
};

/**
 * Domains enabled on every freshly attached tab, in order. `Network.enable`
 * carries large buffers so bodies aren't evicted before `getResponseBody`.
 */
const ENABLE_SEQUENCE: ReadonlyArray<{ method: string; params?: object }> = [
  {
    method: 'Network.enable',
    params: {
      maxTotalBufferSize: 100_000_000,
      maxResourceBufferSize: 50_000_000,
    },
  },
  { method: 'Page.enable' },
  { method: 'Runtime.enable' },
  { method: 'Log.enable' },
];

/** Commands fired in parallel on every newly attached cross-site iframe target. */
const FRAME_ENABLE_COMMANDS: ReadonlyArray<{ method: string; params?: object }> = [
  { method: 'Network.enable', params: { maxTotalBufferSize: 0, maxResourceBufferSize: 0 } },
  { method: 'Target.setAutoAttach', params: AUTO_ATTACH_PARAMS },
  { method: 'Runtime.enable' },
  { method: 'Log.enable' },
];

interface TrackedFrame {
  parentSessionId?: string;
  pendingRequired: Set<string>;
  enableTimer?: ReturnType<typeof setTimeout>;
  autoAttachTimer?: ReturnType<typeof setTimeout>;
  gapFired: boolean;
  autoAttachGapFired: boolean;
}

function getSessionId(source: chrome.debugger.Debuggee): string | undefined {
  const sid = (source as { sessionId?: unknown }).sessionId;
  return typeof sid === 'string' && sid.length > 0 ? sid : undefined;
}

/**
 * Translate a raw `chrome.runtime.lastError` message into an `Error` with a
 * message a human can act on. Falls back to the raw text when we don't recognize
 * the failure.
 */
function toReadableError(rawMessage: string | undefined, tabId: number): Error {
  const raw = rawMessage ?? 'unknown error';
  const lower = raw.toLowerCase();

  if (lower.includes('cannot attach to this target')) {
    return new Error(
      `Cannot record this tab (${tabId}): the page can't be inspected ` +
        `(e.g. a chrome:// page, the Web Store, or another restricted URL).`,
    );
  }
  if (lower.includes('another debugger') || lower.includes('already attached')) {
    return new Error(
      `Cannot record tab ${tabId}: another debugger is already attached. ` +
        `Close DevTools (or any other extension using the debugger) for this tab and try again.`,
    );
  }
  if (lower.includes('devtools')) {
    return new Error(
      `Cannot record tab ${tabId}: DevTools is open on this tab. ` +
        `Close DevTools and try again.`,
    );
  }
  return new Error(`Debugger error on tab ${tabId}: ${raw}`);
}

export class DebuggerManager {
  private readonly attached = new Set<number>();
  private readonly frames = new Map<number, Map<string, TrackedFrame>>();
  private readonly tabAutoAttachTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly tabAutoAttachGapFired = new Set<number>();
  private readonly eventHandlers: CdpEventHandler[] = [];
  private readonly frameEventHandlers: FrameCdpEventHandler[] = [];
  private readonly frameAttachHandlers: FrameAttachHandler[] = [];
  private readonly frameDetachHandlers: FrameDetachHandler[] = [];
  private readonly frameGapHandlers: FrameGapHandler[] = [];
  private readonly detachHandlers: DetachHandler[] = [];
  private disposed = false;

  /** Bound listeners, kept so they can be removed in `dispose()`. */
  private readonly onEventListener = (
    source: chrome.debugger.Debuggee,
    method: string,
    params?: object,
  ): void => {
    if (source.tabId === undefined) return;
    const tabId = source.tabId;
    const sessionId = getSessionId(source);
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === 'Target.attachedToTarget') {
      this.onAttachedToTarget(tabId, sessionId, p);
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      const childSessionId = typeof p.sessionId === 'string' ? p.sessionId : undefined;
      if (childSessionId) this.detachFrameTree(tabId, childSessionId);
      return;
    }

    if (sessionId !== undefined) {
      // Frame events never flow to main-page handlers; drop unknown/closed sessions.
      if (!this.frames.get(tabId)?.has(sessionId)) return;
      for (const h of this.frameEventHandlers) {
        h(tabId, sessionId, method, p);
      }
      return;
    }

    for (const h of this.eventHandlers) {
      h(tabId, method, p);
    }
  };

  private readonly onDetachListener = (
    source: chrome.debugger.Debuggee,
    reason: string,
  ): void => {
    if (source.tabId === undefined) return;
    const tabId = source.tabId;
    const sessionId = getSessionId(source);
    if (sessionId !== undefined) {
      // Closing a single frame must never count as detaching the tab.
      this.detachFrameTree(tabId, sessionId);
      return;
    }
    this.attached.delete(tabId);
    this.clearTabAutoAttach(tabId);
    this.clearTabFrames(tabId);
    for (const h of this.detachHandlers) {
      h(tabId, reason);
    }
  };

  constructor() {
    chrome.debugger.onEvent.addListener(this.onEventListener);
    chrome.debugger.onDetach.addListener(this.onDetachListener);
  }

  /**
   * Attach the debugger to a tab and enable the capture domains. Idempotent: a
   * no-op (resolves immediately) if the tab is already attached. Throws an
   * `Error` with a human-readable `.message` on failure.
   */
  async attach(tabId: number): Promise<void> {
    if (this.attached.has(tabId)) return;

    await new Promise<void>((resolve, reject) => {
      chrome.debugger.attach({ tabId }, PROTOCOL_VERSION, () => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(toReadableError(err.message, tabId));
          return;
        }
        resolve();
      });
    });

    // Mark attached before enabling domains so a mid-sequence detach event can
    // clean up correctly and so `send()` won't reject on "not attached".
    this.attached.add(tabId);

    try {
      for (const { method, params } of ENABLE_SEQUENCE) {
        await this.send(tabId, method, params);
      }
    } catch (e) {
      // Enabling failed after a successful attach — roll back so the tab isn't
      // left half-initialized, then surface the error.
      await this.detach(tabId);
      throw e instanceof Error ? e : new Error(String(e));
    }

    // Join cross-site iframes without awaiting: any delay or failure here must
    // never delay, fail, or roll back recording of the main page.
    this.startTabAutoAttach(tabId);
  }

  /**
   * Detach from a tab. Swallows the "not attached" error so callers can detach
   * unconditionally during teardown.
   */
  async detach(tabId: number): Promise<void> {
    this.attached.delete(tabId);
    this.clearTabAutoAttach(tabId);
    this.clearTabFrames(tabId);
    await new Promise<void>((resolve) => {
      chrome.debugger.detach({ tabId }, () => {
        // Read lastError to consume it; "not attached" is expected and ignored.
        void chrome.runtime.lastError;
        resolve();
      });
    });
  }

  isAttached(tabId: number): boolean {
    return this.attached.has(tabId);
  }

  attachedTabs(): number[] {
    return [...this.attached];
  }

  /**
   * Send a CDP command to a tab and resolve with its result. Rejects with a
   * readable `Error` on `chrome.runtime.lastError` or synchronous throws.
   */
  send<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    params?: object,
  ): Promise<T> {
    return this.sendToTarget<T>(tabId, { tabId }, method, params);
  }

  private sendToTarget<T = Record<string, unknown>>(
    tabId: number,
    target: chrome.debugger.Debuggee,
    method: string,
    params?: object,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      try {
        chrome.debugger.sendCommand(target, method, params, (result) => {
          const err = chrome.runtime.lastError;
          if (err) {
            reject(toReadableError(err.message, tabId));
            return;
          }
          resolve((result ?? {}) as T);
        });
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private onAttachedToTarget(
    tabId: number,
    parentSessionId: string | undefined,
    params: Record<string, unknown>,
  ): void {
    if (!this.attached.has(tabId)) return;
    if (parentSessionId !== undefined && !this.frames.get(tabId)?.has(parentSessionId)) {
      return;
    }
    const childSessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
    if (!childSessionId) return;
    const targetInfo =
      params.targetInfo && typeof params.targetInfo === 'object'
        ? (params.targetInfo as Record<string, unknown>)
        : {};
    // Only record iframe targets (never workers, even if a browser ignores filter).
    if (targetInfo.type !== 'iframe') return;

    let tabFrames = this.frames.get(tabId);
    if (!tabFrames) {
      tabFrames = new Map<string, TrackedFrame>();
      this.frames.set(tabId, tabFrames);
    }
    if (tabFrames.has(childSessionId)) return;
    const tracked: TrackedFrame = {
      parentSessionId,
      pendingRequired: new Set(REQUIRED_FRAME_COMMANDS),
      gapFired: false,
      autoAttachGapFired: false,
    };
    tabFrames.set(childSessionId, tracked);

    for (const h of this.frameAttachHandlers) {
      h(tabId, childSessionId, targetInfo);
    }

    tracked.enableTimer = setTimeout(() => {
      tracked.enableTimer = undefined;
      if (this.disposed || this.frames.get(tabId)?.get(childSessionId) !== tracked) return;
      if (tracked.pendingRequired.size > 0) {
        this.emitFrameGap(tabId, tracked, childSessionId, 'frame');
      }
    }, FRAME_ENABLE_TIMEOUT_MS);

    tracked.autoAttachTimer = setTimeout(() => {
      tracked.autoAttachTimer = undefined;
      if (this.disposed || this.frames.get(tabId)?.get(childSessionId) !== tracked) return;
      this.emitFrameGap(tabId, tracked, childSessionId, 'auto-attach');
    }, FRAME_ENABLE_TIMEOUT_MS);

    const target = { tabId, sessionId: childSessionId } as chrome.debugger.Debuggee;
    for (const { method, params: cmdParams } of FRAME_ENABLE_COMMANDS) {
      this.sendToTarget(tabId, target, method, cmdParams).then(
        () => {
          if (this.disposed || this.frames.get(tabId)?.get(childSessionId) !== tracked) return;
          if (REQUIRED_FRAME_COMMANDS.has(method)) {
            tracked.pendingRequired.delete(method);
            if (tracked.pendingRequired.size === 0 && tracked.enableTimer !== undefined) {
              clearTimeout(tracked.enableTimer);
              tracked.enableTimer = undefined;
            }
          } else if (method === 'Target.setAutoAttach' && tracked.autoAttachTimer !== undefined) {
            clearTimeout(tracked.autoAttachTimer);
            tracked.autoAttachTimer = undefined;
          }
        },
        () => {
          if (this.disposed || this.frames.get(tabId)?.get(childSessionId) !== tracked) return;
          if (REQUIRED_FRAME_COMMANDS.has(method)) {
            this.emitFrameGap(tabId, tracked, childSessionId, 'frame');
          } else if (method === 'Target.setAutoAttach') {
            this.emitFrameGap(tabId, tracked, childSessionId, 'auto-attach');
          }
        },
      );
    }
  }

  private startTabAutoAttach(tabId: number): void {
    this.clearTabAutoAttach(tabId);
    const timer = setTimeout(() => {
      this.tabAutoAttachTimers.delete(tabId);
      if (this.disposed || !this.attached.has(tabId)) return;
      this.emitTabAutoAttachGap(tabId);
    }, FRAME_ENABLE_TIMEOUT_MS);
    this.tabAutoAttachTimers.set(tabId, timer);

    this.send(tabId, 'Target.setAutoAttach', AUTO_ATTACH_PARAMS).then(
      () => {
        if (this.tabAutoAttachTimers.get(tabId) === timer) {
          clearTimeout(timer);
          this.tabAutoAttachTimers.delete(tabId);
        }
      },
      () => {
        if (this.disposed || !this.attached.has(tabId)) return;
        if (this.tabAutoAttachTimers.get(tabId) === timer) {
          clearTimeout(timer);
          this.tabAutoAttachTimers.delete(tabId);
        }
        this.emitTabAutoAttachGap(tabId);
      },
    );
  }

  private clearTabAutoAttach(tabId: number): void {
    const timer = this.tabAutoAttachTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.tabAutoAttachTimers.delete(tabId);
    }
    this.tabAutoAttachGapFired.delete(tabId);
  }

  private emitTabAutoAttachGap(tabId: number): void {
    if (this.tabAutoAttachGapFired.has(tabId)) return;
    this.tabAutoAttachGapFired.add(tabId);
    for (const h of this.frameGapHandlers) {
      h({ tabId, reason: 'auto-attach' });
    }
  }

  private emitFrameGap(
    tabId: number,
    tracked: TrackedFrame,
    sessionId: string,
    reason: 'frame' | 'auto-attach',
  ): void {
    if (reason === 'frame') {
      if (tracked.enableTimer !== undefined) {
        clearTimeout(tracked.enableTimer);
        tracked.enableTimer = undefined;
      }
      if (tracked.gapFired) return;
      tracked.gapFired = true;
    } else {
      if (tracked.autoAttachTimer !== undefined) {
        clearTimeout(tracked.autoAttachTimer);
        tracked.autoAttachTimer = undefined;
      }
      if (tracked.autoAttachGapFired) return;
      tracked.autoAttachGapFired = true;
    }
    for (const h of this.frameGapHandlers) {
      h({ tabId, sessionId, reason });
    }
  }

  private clearFrameTimers(tracked: TrackedFrame): void {
    if (tracked.enableTimer !== undefined) {
      clearTimeout(tracked.enableTimer);
      tracked.enableTimer = undefined;
    }
    if (tracked.autoAttachTimer !== undefined) {
      clearTimeout(tracked.autoAttachTimer);
      tracked.autoAttachTimer = undefined;
    }
  }

  private detachFrameTree(tabId: number, rootSessionId: string): void {
    const tabFrames = this.frames.get(tabId);
    if (!tabFrames || !tabFrames.has(rootSessionId)) return;

    // Collect descendants before deleting so nested frames never leak when their parent closes.
    const toRemove: Array<[string, TrackedFrame]> = [];
    const queue = [rootSessionId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const info = tabFrames.get(current);
      if (!info) continue;
      toRemove.push([current, info]);
      for (const [sid, child] of tabFrames.entries()) {
        if (child.parentSessionId === current) queue.push(sid);
      }
    }
    // Report early closes before removing sessions (so FrameCaptureManager still knows their origin).
    for (const [sid, info] of toRemove) {
      if (info.pendingRequired.size > 0) {
        this.emitFrameGap(tabId, info, sid, 'frame');
      }
      this.clearFrameTimers(info);
    }
    // Notify children before their parent.
    toRemove.reverse();
    for (const [sid] of toRemove) {
      tabFrames.delete(sid);
    }
    if (tabFrames.size === 0) this.frames.delete(tabId);

    for (const [sid] of toRemove) {
      for (const h of this.frameDetachHandlers) {
        h(tabId, sid);
      }
    }
  }

  private clearTabFrames(tabId: number): void {
    const tabFrames = this.frames.get(tabId);
    if (!tabFrames) return;
    for (const info of tabFrames.values()) {
      this.clearFrameTimers(info);
    }
    const removed = [...tabFrames.keys()];
    this.frames.delete(tabId);
    for (const sid of removed) {
      for (const h of this.frameDetachHandlers) {
        h(tabId, sid);
      }
    }
  }

  /** Register a handler for all main-page CDP events (shares one underlying listener). */
  onEvent(h: CdpEventHandler): void {
    this.eventHandlers.push(h);
  }

  /** Register a handler for cross-site iframe CDP events. */
  onFrameEvent(h: FrameCdpEventHandler): void {
    this.frameEventHandlers.push(h);
  }

  /** Register a handler notified when a cross-site iframe attaches. */
  onFrameAttach(h: FrameAttachHandler): void {
    this.frameAttachHandlers.push(h);
  }

  /** Register a handler notified when a cross-site iframe detaches. */
  onFrameDetach(h: FrameDetachHandler): void {
    this.frameDetachHandlers.push(h);
  }

  /** Register a handler notified when a frame or auto-attach cannot be fully observed. */
  onFrameGap(h: FrameGapHandler): void {
    this.frameGapHandlers.push(h);
  }

  /** Register a handler for debugger detach (shares one underlying listener). */
  onDetach(h: DetachHandler): void {
    this.detachHandlers.push(h);
  }

  /** Capture a JPEG screenshot of the tab. `data` is base64 (no `data:` prefix). */
  async captureScreenshot(
    tabId: number,
    quality: number,
  ): Promise<{ data: string }> {
    const result = await this.send<{ data: string }>(
      tabId,
      'Page.captureScreenshot',
      { format: 'jpeg', quality },
    );
    return { data: result.data };
  }

  /** Remove the shared listeners and detach from every attached tab. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    chrome.debugger.onEvent.removeListener(this.onEventListener);
    chrome.debugger.onDetach.removeListener(this.onDetachListener);

    const tabs = [...this.attached];
    for (const timer of this.tabAutoAttachTimers.values()) clearTimeout(timer);
    this.tabAutoAttachTimers.clear();
    this.tabAutoAttachGapFired.clear();
    for (const tabFrames of this.frames.values()) {
      for (const info of tabFrames.values()) this.clearFrameTimers(info);
    }
    this.attached.clear();
    this.frames.clear();
    this.eventHandlers.length = 0;
    this.frameEventHandlers.length = 0;
    this.frameAttachHandlers.length = 0;
    this.frameDetachHandlers.length = 0;
    this.frameGapHandlers.length = 0;
    this.detachHandlers.length = 0;

    for (const tabId of tabs) {
      chrome.debugger.detach({ tabId }, () => {
        void chrome.runtime.lastError;
      });
    }
  }
}
