/**
 * Per-frame capture manager for cross-site iframes (OOPIFs).
 *
 * Each attached cross-site iframe session gets its own `NetworkCapturer` and
 * `ConsoleCapturer`, so request IDs, timers, and repeated console messages from
 * different frames never collide. Frame events carry only the frame's origin
 * (`https://pay.example.com`, or `'unknown'` when opaque/unavailable) and omit
 * all request, response, and WebSocket bodies for privacy.
 */

import type { CaptureSettings, RawEvent } from '@/lib/session/types';
import { ConsoleCapturer } from './console';
import type { FrameGapWarning } from './debugger';
import { FrameRequestRecovery } from './frame-recovery';
import { NetworkCapturer } from './network';

const CONSOLE_METHODS = new Set<string>([
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Log.entryAdded',
]);

/** Delay before emitting a completed frame request still blocked on missing ExtraInfo. */
const FRAME_COMPLETED_EXTRA_INFO_TIMEOUT_MS = 5_000;
/** Hard cap on frame-observation warnings per recording. */
const MAX_GAP_WARNINGS = 10;
/** Owner key in tab maps for the main page (cannot collide with CDP frame sessionIds). */
const MAIN_SESSION_ID = '';

export const UNKNOWN_FRAME_ORIGIN = 'unknown';

export interface FrameCaptureDeps {
  emit: (raw: RawEvent) => void;
  getSettings: () => CaptureSettings;
  sessionStart: () => number;
  isPaused: () => boolean;
  /** Epoch ms floor for replayed frame console/error/log timestamps. */
  minTimestamp: () => number;
}

interface FrameSession {
  tabId: number;
  sessionId: string;
  targetId?: string;
  originState: { origin?: string };
  recovery: FrameRequestRecovery;
  network: NetworkCapturer;
  console: ConsoleCapturer;
}

function unlinkedLogKey(entry: Record<string, unknown>): string {
  const field = (v: unknown) => (v === undefined ? ['u'] : [typeof v, v]);
  return JSON.stringify([
    field(entry.timestamp),
    field(entry.source),
    field(entry.level),
    field(entry.url),
    field(entry.text),
  ]);
}

/** Return the `http:` / `https:` origin of a URL, or undefined if unavailable/opaque. */
export function originOf(url: unknown): string | undefined {
  if (typeof url !== 'string' || url.length === 0 || url === 'null') return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * Timestamp floor for frame console/error/log replay after a service-worker
 * restart: 1 ms after the newest stored event, or `startedAt` if none exist.
 */
export function nextFrameMinTimestamp(
  startedAt: number,
  events: ReadonlyArray<{ t: number }>,
): number {
  let newest: number | undefined;
  for (const event of events) {
    if (!Number.isFinite(event.t)) continue;
    const epoch = startedAt + event.t;
    if (newest === undefined || epoch > newest) newest = epoch;
  }
  return newest === undefined ? startedAt : newest + 1;
}

export class FrameCaptureManager {
  private readonly sessions = new Map<string, FrameSession>();
  /** Document navigation request IDs already seen on main or parent frame sessions. */
  private readonly tabDocRequestIds = new Map<number, Set<string>>();
  /** Request ID ownership per tab (`requestId -> first sessionId`), independent of frame origin. */
  private readonly tabRequestOwners = new Map<number, Map<string, string>>();
  /** Ownership for `Log.entryAdded` entries lacking `networkRequestId`, keyed per tab by exact entry fields. */
  private readonly tabUnlinkedLogOwners = new Map<number, Map<string, string>>();
  private readonly warnedKeys = new Set<string>();
  private readonly pausedWarnings: Array<{ key: string; tabId: number; text: string }> = [];
  private warningCount = 0;
  private stopping = false;
  private skippedRequests = 0;

  constructor(private readonly deps: FrameCaptureDeps) {}

  /** Number of frame requests/sockets skipped because neither start nor URL was observed. */
  get skippedRequestCount(): number {
    return this.skippedRequests;
  }

  /** Current tracked session count (for unit tests). */
  get size(): number {
    return this.sessions.size;
  }

  /** Suppress gap warnings once session teardown starts. */
  setStopping(stopping: boolean): void {
    this.stopping = stopping;
  }

  /** Record a Document navigation requestId observed on main or a parent frame session. */
  noteDocumentRequest(tabId: number, requestId: string): void {
    let set = this.tabDocRequestIds.get(tabId);
    if (!set) {
      set = new Set<string>();
      this.tabDocRequestIds.set(tabId, set);
    }
    set.add(requestId);
  }

  /** Claim main-page request IDs and unlinked log entries so frame replays ignore them. */
  noteMainEvent(tabId: number, method: string, params: Record<string, unknown>): void {
    if (
      method === 'Network.requestWillBeSent' &&
      params.type === 'Document' &&
      typeof params.requestId === 'string'
    ) {
      this.noteDocumentRequest(tabId, params.requestId);
      return;
    }
    if (
      (method === 'Network.requestWillBeSent' ||
        method === 'Network.responseReceived' ||
        method === 'Network.webSocketCreated') &&
      params.type !== 'Document' &&
      typeof params.requestId === 'string' &&
      params.requestId.length > 0 &&
      !this.isDocumentRequest(tabId, params.requestId)
    ) {
      this.claimInMap(this.tabRequestOwners, tabId, params.requestId, MAIN_SESSION_ID);
      return;
    }
    if (method === 'Log.entryAdded') {
      const entry =
        params.entry && typeof params.entry === 'object'
          ? (params.entry as Record<string, unknown>)
          : undefined;
      if (!entry) return;
      const reqId = entry.networkRequestId;
      if (typeof reqId === 'string' && reqId.length > 0) {
        this.claimInMap(this.tabRequestOwners, tabId, reqId, MAIN_SESSION_ID);
      } else {
        this.claimInMap(this.tabUnlinkedLogOwners, tabId, unlinkedLogKey(entry), MAIN_SESSION_ID);
      }
    }
  }

  /** Register a newly attached cross-site iframe session and create its capturers. */
  attach(
    tabId: number,
    sessionId: string,
    targetInfo: Record<string, unknown>,
  ): void {
    const existing = this.sessions.get(sessionId);
    const initialOrigin = originOf(targetInfo.url);
    if (existing) {
      if (!existing.originState.origin && initialOrigin) {
        existing.originState.origin = initialOrigin;
      }
      return;
    }

    const targetId = typeof targetInfo.targetId === 'string' ? targetInfo.targetId : undefined;
    const originState: { origin?: string } = { origin: initialOrigin };

    const recovery = new FrameRequestRecovery({
      getSettings: this.deps.getSettings,
      emit: this.deps.emit,
      frame: () => originState.origin ?? UNKNOWN_FRAME_ORIGIN,
      isPaused: this.deps.isPaused,
      minTimestamp: this.deps.minTimestamp,
      isDocumentRequest: (tId, reqId) => this.isDocumentRequest(tId, reqId),
      isClaimedElsewhere: (tId, reqId) => {
        const owner = this.tabRequestOwners.get(tId)?.get(reqId);
        return owner !== undefined && owner !== sessionId;
      },
      onClaimRequest: (tId, reqId) => {
        this.claimInMap(this.tabRequestOwners, tId, reqId, sessionId);
      },
      onSkippedDelta: (delta) => {
        this.skippedRequests = Math.max(0, this.skippedRequests + delta);
      },
    });

    const network = new NetworkCapturer({
      // Frame bodies are never read or stored, even when API-spec capture is enabled.
      send: () => Promise.reject(new Error('Body capture is disabled for cross-site frames.')),
      getSettings: this.deps.getSettings,
      emit: this.deps.emit,
      storeBodyAsset: () =>
        Promise.reject(new Error('Body asset storage is disabled for cross-site frames.')),
      sessionStart: this.deps.sessionStart,
      isPaused: this.deps.isPaused,
      frame: () => originState.origin ?? UNKNOWN_FRAME_ORIGIN,
      frameForRequest: (url, resourceType, frameId) => {
        if (resourceType === 'Document' && (targetId === undefined || frameId === targetId)) {
          return originOf(url) ?? originState.origin;
        }
        return originState.origin;
      },
      omitBodies: true,
      flushCompletedAfterMs: FRAME_COMPLETED_EXTRA_INFO_TIMEOUT_MS,
      recovery,
    });

    const consoleCapturer = new ConsoleCapturer(
      this.deps.emit,
      this.deps.getSettings,
      {
        frame: () => originState.origin ?? UNKNOWN_FRAME_ORIGIN,
        minTimestamp: this.deps.minTimestamp,
        isPaused: this.deps.isPaused,
      },
    );

    this.sessions.set(sessionId, {
      tabId,
      sessionId,
      targetId,
      originState,
      recovery,
      network,
      console: consoleCapturer,
    });
  }

  /** Route a CDP event from a tracked cross-site iframe session. */
  handleEvent(
    tabId: number,
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.tabId !== tabId) return;

    if (method === 'Runtime.executionContextCreated') {
      const ctx = params.context as { origin?: unknown; auxData?: { isDefault?: unknown } } | undefined;
      if (ctx?.auxData?.isDefault === true) {
        // Navigating to an opaque origin ("null", about:blank, ...) clears any previous origin.
        session.originState.origin = originOf(ctx.origin);
      }
      return;
    }

    if (method === 'Network.requestWillBeSent' && params.type === 'Document' && typeof params.requestId === 'string') {
      this.noteDocumentRequest(tabId, params.requestId);
    } else if (
      (method === 'Network.requestWillBeSent' ||
        method === 'Network.responseReceived' ||
        method === 'Network.webSocketCreated') &&
      params.type !== 'Document' &&
      typeof params.requestId === 'string' &&
      params.requestId.length > 0 &&
      !this.isDocumentRequest(tabId, params.requestId)
    ) {
      this.claimInMap(this.tabRequestOwners, tabId, params.requestId, sessionId);
    }

    if (method.startsWith('Network.')) {
      session.network.handle(tabId, method, params);
    } else if (CONSOLE_METHODS.has(method)) {
      if (method === 'Log.entryAdded') {
        if (!this.shouldHandleLogEntry(session, params)) return;
        session.console.handle(tabId, method, params);
        session.recovery.handleLogEntry(tabId, params);
      } else {
        session.console.handle(tabId, method, params);
      }
    }
  }

  /** Record a gap warning (or queue it until resume if currently paused). */
  reportGap(gap: FrameGapWarning): void {
    if (this.stopping || this.warningCount >= MAX_GAP_WARNINGS) return;
    const origin = gap.sessionId ? this.sessions.get(gap.sessionId)?.originState.origin : undefined;
    const isTabAutoAttach = gap.reason === 'auto-attach' && !gap.sessionId;
    const key = isTabAutoAttach
      ? `${gap.tabId}|tab-auto-attach`
      : `${gap.tabId}|${origin ?? UNKNOWN_FRAME_ORIGIN}`;
    if (this.warnedKeys.has(key)) return;

    let text: string;
    if (gap.reason === 'auto-attach') {
      text = isTabAutoAttach
        ? 'Could not watch embedded cross-site frames on this tab. Errors inside them may be missing from this recording.'
        : origin
          ? `Could not watch embedded frames inside ${origin}. Errors inside them may be missing from this recording.`
          : 'Could not watch embedded frames inside an embedded frame. Errors inside them may be missing from this recording.';
    } else {
      text = origin
        ? `Could not fully observe the embedded frame ${origin}. Some of its console messages, errors or network requests may be missing from this recording.`
        : 'Could not fully observe an embedded frame. Some of its console messages, errors or network requests may be missing from this recording.';
    }

    if (this.deps.isPaused()) {
      if (this.pausedWarnings.some((w) => w.key === key)) return;
      this.pausedWarnings.push({ key, tabId: gap.tabId, text });
      return;
    }

    this.emitGapNote(key, gap.tabId, text);
  }

  /** Deliver warnings that became due while recording was paused. */
  flushPausedWarnings(): void {
    if (this.stopping || this.deps.isPaused()) return;
    const queued = this.pausedWarnings.splice(0, this.pausedWarnings.length);
    for (const item of queued) {
      if (this.warningCount >= MAX_GAP_WARNINGS) break;
      this.emitGapNote(item.key, item.tabId, item.text);
    }
  }

  /** Flush pending work for a detached frame and remove its state. */
  detach(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    this.flushSession(session, 'all');
  }

  /** Flush pending work for every frame belonging to a detached tab and remove their state. */
  flushTab(tabId: number): void {
    const matches: FrameSession[] = [];
    for (const [sid, session] of this.sessions.entries()) {
      if (session.tabId !== tabId) continue;
      matches.push(session);
      this.sessions.delete(sid);
    }
    for (const session of matches) {
      this.flushSession(session, 'all');
    }
    this.tabDocRequestIds.delete(tabId);
    this.tabRequestOwners.delete(tabId);
    this.tabUnlinkedLogOwners.delete(tabId);
  }

  /** Flush pending console messages across all frames before pause is set (they lack fromFlush). */
  flushConsole(): void {
    for (const session of Array.from(this.sessions.values())) {
      try {
        session.console.flush();
      } catch {
        /* keep flushing remaining frames */
      }
    }
  }

  /** Flush pending console messages, error responses, and recovered requests across all frames (pause calls flushConsole first). */
  flushPendingErrors(): void {
    for (const session of Array.from(this.sessions.values())) {
      this.flushSession(session, 'errors');
    }
  }

  /** Flush pending console messages, finished requests, unfinished responses, and recovered requests (stop). */
  flushAll(): void {
    for (const session of Array.from(this.sessions.values())) {
      this.flushSession(session, 'all');
    }
  }

  /** Resolve once all queued async emits across tracked frames settle. */
  async waitForEmits(): Promise<void> {
    await Promise.allSettled(
      Array.from(this.sessions.values(), (s) => s.network.waitForEmits()),
    );
  }

  /** Clear all frame sessions, timers, warnings, and per-recording counters. */
  reset(): void {
    for (const session of this.sessions.values()) {
      try {
        session.console.reset();
      } catch {
        /* continue clearing remaining sessions */
      }
      try {
        session.network.reset();
      } catch {
        /* continue clearing remaining sessions */
      }
    }
    this.sessions.clear();
    this.tabDocRequestIds.clear();
    this.tabRequestOwners.clear();
    this.tabUnlinkedLogOwners.clear();
    this.warnedKeys.clear();
    this.pausedWarnings.length = 0;
    this.warningCount = 0;
    this.stopping = false;
    this.skippedRequests = 0;
  }

  private isDocumentRequest(tabId: number, requestId: string): boolean {
    return this.tabDocRequestIds.get(tabId)?.has(requestId) ?? false;
  }

  private claimInMap(
    store: Map<number, Map<string, string>>,
    tabId: number,
    key: string,
    sessionId: string,
  ): boolean {
    let map = store.get(tabId);
    if (!map) {
      map = new Map<string, string>();
      store.set(tabId, map);
    }
    const existing = map.get(key);
    if (existing === undefined) {
      map.set(key, sessionId);
      return true;
    }
    return existing === sessionId;
  }

  private shouldHandleLogEntry(session: FrameSession, params: Record<string, unknown>): boolean {
    if (this.deps.isPaused()) return false;
    const entry =
      params.entry && typeof params.entry === 'object'
        ? (params.entry as Record<string, unknown>)
        : undefined;
    if (!entry) return false;
    const ts = entry.timestamp;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.round(ts) < this.deps.minTimestamp()) {
      return false;
    }
    const reqId = entry.networkRequestId;
    if (typeof reqId === 'string' && reqId.length > 0) {
      return this.claimInMap(this.tabRequestOwners, session.tabId, reqId, session.sessionId);
    }
    return this.claimInMap(
      this.tabUnlinkedLogOwners,
      session.tabId,
      unlinkedLogKey(entry),
      session.sessionId,
    );
  }

  private emitGapNote(key: string, tabId: number, text: string): void {
    if (this.stopping || this.warnedKeys.has(key) || this.warningCount >= MAX_GAP_WARNINGS) return;
    this.warnedKeys.add(key);
    this.warningCount += 1;
    try {
      this.deps.emit({
        type: 'session-note',
        tabId,
        payload: { kind: 'warning', text },
      });
    } catch {
      /* never let warning emission break capture or teardown */
    }
  }

  private flushSession(session: FrameSession, mode: 'all' | 'errors'): void {
    try {
      session.console.flush();
    } catch {
      /* keep flushing network and remaining frames */
    }
    try {
      if (mode === 'errors') session.network.flushPendingErrors();
      else session.network.flushOpen();
    } catch {
      /* keep flushing remaining frames */
    }
  }
}
