/**
 * Partial request recovery for cross-site iframes joined mid-flight.
 *
 * When a frame sends a request before `Network.enable` completes, Chrome may
 * still deliver `responseReceived` (without `requestWillBeSent`) and/or replay
 * a `Log.entryAdded` network error entry with `networkRequestId === requestId`.
 * Each request ID has one state here so Network and Log events merge cleanly
 * into at most one `partial: true` record with `method: 'UNKNOWN'` and no
 * bodies, request headers, or timing.
 *
 * Endings for a frame request without `requestWillBeSent`:
 * | Ending                                    | URL known                                          | No URL known                         |
 * | ----------------------------------------- | -------------------------------------------------- | ------------------------------------ |
 * | Normal finish (`loadingFinished`)         | Merge into `partial`, wait up to 5s, emit 1 record | Skip as `skipped-no-url`, emit none* |
 * | Failure (`loadingFailed`)                 | Merge into `partial`, wait up to 5s, emit 1 record | Skip as `skipped-no-url`, emit none* |
 * | 5s timer (partial, error, or ExtraInfo)   | Emit 1 record immediately (no second 5s timer)     | Skip as `skipped-no-url`, emit none* |
 * | Pause (`flushPendingErrors`)              | Emit 1 record if unfinished error or partial (ExtraInfo-blocked completed hops wait for their 5s timer); keep 200 pending | Emit none |
 * | Stop (`flushAll` / `flushOpen`)           | Emit 1 record immediately                          | Skip as `skipped-no-url`, emit none  |
 * | Frame close (`detach`)                    | Emit 1 record immediately                          | Skip as `skipped-no-url`, emit none  |
 * | Tab detach (`flushTab`)                   | Emit 1 record immediately                          | Skip as `skipped-no-url`, emit none  |
 * (*A late `Log.entryAdded` with a URL can still recover `skipped-no-url`.)
 */

import type {
  CaptureSettings,
  NetHeader,
  NetRequestPayload,
  RawEvent,
} from '@/lib/session/types';
import { redactHeaders, redactUrl } from './redaction';

const PARTIAL_TIMEOUT_MS = 5_000;
const LOG_STATUS_RE = /the server responded with a status of (\d{3})\b/i;
const LOG_NET_ERR_RE = /(net::ERR_[A-Z0-9_.-]+)/;

/** Network metadata passed from `NetworkCapturer` for a missing-start HTTP hop. */
export interface RecoveryHttpSnapshot {
  tabId: number;
  requestId: string;
  url?: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mime?: string;
  respHeaders: Record<string, string>;
  loaderId?: string;
  failed?: boolean;
  failureReason?: string;
  frame?: string;
  at?: number;
  receivedWhilePaused?: boolean;
}

export interface FrameRecoveryDeps {
  getSettings: () => CaptureSettings;
  emit: (raw: RawEvent<'net-request'>) => void;
  frame: () => string | undefined;
  isPaused: () => boolean;
  minTimestamp: () => number;
  isDocumentRequest: (tabId: number, requestId: string) => boolean;
  isClaimedElsewhere: (tabId: number, requestId: string) => boolean;
  onClaimRequest: (tabId: number, requestId: string) => void;
  /** Adjust the frame manager's skipped-request counter (+1 when skipped, -1 if recovered). */
  onSkippedDelta: (delta: number) => void;
}

interface PendingPartial {
  tabId: number;
  requestId: string;
  url?: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mime?: string;
  respHeaders: Record<string, string>;
  failed?: boolean;
  failureReason?: string;
  frame?: string;
  at?: number;
  hasNetworkData?: boolean;
}

type RequestState =
  | { kind: 'started' }
  | { kind: 'emitted' }
  | { kind: 'skipped' }
  | { kind: 'skipped-no-url' }
  | {
      kind: 'partial';
      data: PendingPartial;
      timer?: ReturnType<typeof setTimeout>;
      wasSkippedNoUrl: boolean;
    };

export type HttpRecoveryResult = 'partial' | 'skipped-no-url' | 'settled';

interface ParsedNetworkLogEntry {
  requestId: string;
  url: string;
  status?: number;
  failed?: boolean;
  failureReason?: string;
  at?: number;
}

export class FrameRequestRecovery {
  private readonly states = new Map<string, RequestState>();
  private takePendingHttp?: (requestId: string) => RecoveryHttpSnapshot | undefined;

  constructor(private readonly deps: FrameRecoveryDeps) {}

  /**
   * Register a pull callback so the 5s partial timer (or pause flush) can merge
   * an HTTP response that is still waiting inside `NetworkCapturer`.
   */
  bindPendingHttp(fn: (requestId: string) => RecoveryHttpSnapshot | undefined): void {
    this.takePendingHttp = fn;
  }

  /** Record that `requestWillBeSent` or `webSocketCreated` arrived in this frame. */
  noteStart(tabId: number, requestId: string): void {
    this.clearTimer(requestId);
    this.states.set(requestId, { kind: 'started' });
    if (!this.deps.isDocumentRequest(tabId, requestId)) {
      this.deps.onClaimRequest(tabId, requestId);
    }
  }

  /** Record that a normal request or WebSocket emitted from this frame. */
  noteEmitted(tabId: number, requestId: string): void {
    this.clearTimer(requestId);
    this.states.set(requestId, { kind: 'emitted' });
    if (!this.deps.isDocumentRequest(tabId, requestId)) {
      this.deps.onClaimRequest(tabId, requestId);
    }
  }

  /** Skip a WebSocket event whose `webSocketCreated` was never observed. */
  skipSocket(requestId: string): void {
    const prev = this.states.get(requestId);
    if (prev && prev.kind !== 'skipped-no-url') return;
    this.states.set(requestId, { kind: 'skipped' });
    if (!prev) this.deps.onSkippedDelta(1);
  }

  /**
   * Handle `loadingFinished` / `loadingFailed` when `NetworkCapturer` has no
   * pending record for `requestId`. Leaves the ID recoverable by a late log entry.
   */
  onOrphanHttpTermination(requestId: string): void {
    if (this.states.has(requestId)) return;
    this.states.set(requestId, { kind: 'skipped-no-url' });
    this.deps.onSkippedDelta(1);
  }

  /**
   * Recover a failed frame request from a `Log.entryAdded` network error entry.
   */
  handleLogEntry(tabId: number, params: Record<string, unknown>): void {
    if (this.deps.isPaused()) return;
    const entry = asRecord(params.entry);
    if (!entry) return;
    const parsed = parseNetworkLogEntry(entry);
    if (!parsed) return;
    if (parsed.at === undefined || parsed.at < this.deps.minTimestamp()) return;

    const { requestId } = parsed;
    const prev = this.states.get(requestId);
    if (prev && prev.kind !== 'partial' && prev.kind !== 'skipped-no-url') return;
    if (
      this.deps.isDocumentRequest(tabId, requestId) ||
      this.deps.isClaimedElsewhere(tabId, requestId)
    ) {
      return;
    }

    const state = this.ensurePartialState(tabId, requestId, prev);
    const rec = state.data;
    rec.url ??= parsed.url;
    if (rec.status === undefined && parsed.status !== undefined) rec.status = parsed.status;
    if (rec.failed === undefined && parsed.failed) rec.failed = true;
    if (rec.failureReason === undefined && parsed.failureReason !== undefined) {
      rec.failureReason = parsed.failureReason;
    }
    if (rec.at === undefined && parsed.at !== undefined) rec.at = parsed.at;
    rec.frame ??= this.deps.frame();
    this.armTimer(requestId, state);
  }

  /**
   * Hand a missing-start HTTP hop from `NetworkCapturer` into recovery.
   * When `flushNow` is true (timer expiry, stop, frame close, tab detach, or
   * pause error flush), any recoverable request emits immediately instead of
   * arming a second 5s timer.
   */
  fromHttp(http: RecoveryHttpSnapshot, flushNow: boolean): HttpRecoveryResult {
    const { tabId, requestId } = http;
    const prev = this.states.get(requestId);
    if (
      (prev && prev.kind !== 'partial' && prev.kind !== 'skipped-no-url') ||
      (http.receivedWhilePaused && this.deps.isPaused()) ||
      this.deps.isDocumentRequest(tabId, requestId) ||
      (http.resourceType === 'Document' && http.loaderId === requestId) ||
      this.deps.isClaimedElsewhere(tabId, requestId)
    ) {
      this.settleSkipped(requestId);
      return 'settled';
    }

    if (!http.url && prev?.kind !== 'partial') {
      if (prev?.kind !== 'skipped-no-url') {
        this.states.set(requestId, { kind: 'skipped-no-url' });
        this.deps.onSkippedDelta(1);
      }
      return 'skipped-no-url';
    }

    const state = this.ensurePartialState(tabId, requestId, prev);
    mergeHttpIntoPartial(state.data, http);
    state.data.frame ??= http.frame ?? this.deps.frame();

    if (flushNow) {
      this.emitPartial(requestId, state);
      return 'settled';
    }
    this.armTimer(requestId, state);
    return 'partial';
  }

  /** Emit all pending recovered requests (optionally restricted to one tab). */
  flush(tabId?: number): void {
    for (const [requestId, state] of Array.from(this.states.entries())) {
      if (state.kind !== 'partial') continue;
      if (tabId !== undefined && state.data.tabId !== tabId) continue;
      try {
        this.emitPartial(requestId, state, true);
      } catch {
        /* keep flushing remaining partial requests */
      }
    }
  }

  /** Clear all timers and per-request recovery state. */
  reset(): void {
    for (const state of this.states.values()) {
      if (state.kind === 'partial' && state.timer !== undefined) {
        clearTimeout(state.timer);
      }
    }
    this.states.clear();
  }

  private ensurePartialState(
    tabId: number,
    requestId: string,
    prev: RequestState | undefined,
  ): Extract<RequestState, { kind: 'partial' }> {
    if (prev?.kind === 'partial') return prev;
    const state: Extract<RequestState, { kind: 'partial' }> = {
      kind: 'partial',
      data: { tabId, requestId, respHeaders: {} },
      wasSkippedNoUrl: prev?.kind === 'skipped-no-url',
    };
    this.states.set(requestId, state);
    return state;
  }

  private armTimer(
    requestId: string,
    state: Extract<RequestState, { kind: 'partial' }>,
  ): void {
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (this.states.get(requestId) !== state) return;
      try {
        this.emitPartial(requestId, state, true);
      } catch {
        /* never throw out of a timer callback */
      }
    }, PARTIAL_TIMEOUT_MS);
  }

  private clearTimer(requestId: string): void {
    const state = this.states.get(requestId);
    if (state?.kind === 'partial' && state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  }

  private settleSkipped(requestId: string): void {
    const prev = this.states.get(requestId);
    if (prev?.kind === 'partial' && prev.timer !== undefined) {
      clearTimeout(prev.timer);
      prev.timer = undefined;
    }
    if (!prev || prev.kind === 'partial' || prev.kind === 'skipped-no-url') {
      if (prev?.kind === 'partial' && prev.wasSkippedNoUrl) {
        this.deps.onSkippedDelta(-1);
      } else if (prev?.kind === 'skipped-no-url') {
        this.deps.onSkippedDelta(-1);
      }
      this.states.set(requestId, { kind: 'skipped' });
    }
  }

  private emitPartial(
    requestId: string,
    state: Extract<RequestState, { kind: 'partial' }>,
    pullPendingHttp = false,
  ): void {
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (this.states.get(requestId) !== state) return;

    const rec = state.data;
    if (pullPendingHttp && this.takePendingHttp) {
      const http = this.takePendingHttp(requestId);
      if (http) {
        if (http.resourceType === 'Document' && http.loaderId === requestId) {
          this.settleSkipped(requestId);
          return;
        }
        mergeHttpIntoPartial(rec, http);
        rec.frame ??= http.frame ?? this.deps.frame();
      }
    }

    if (
      !rec.url ||
      this.deps.isDocumentRequest(rec.tabId, requestId) ||
      this.deps.isClaimedElsewhere(rec.tabId, requestId)
    ) {
      this.settleSkipped(requestId);
      return;
    }

    if (state.wasSkippedNoUrl) {
      this.deps.onSkippedDelta(-1);
    }
    this.states.set(requestId, { kind: 'emitted' });
    this.deps.onClaimRequest(rec.tabId, requestId);

    const settings = this.deps.getSettings();
    const rules = settings.customRedaction;
    const redact = settings.redactionEnabled;
    const url = redact ? redactUrl(rec.url, rules) : rec.url;
    const responseHeaders: NetHeader[] = redact
      ? redactHeaders(headersToArray(rec.respHeaders), rules)
      : headersToArray(rec.respHeaders);

    const payload: NetRequestPayload = {
      requestId: rec.requestId,
      method: 'UNKNOWN',
      url,
      requestHeaders: [],
      responseHeaders,
      responseBody: { present: false },
      partial: true,
    };
    const frame = rec.frame ?? this.deps.frame();
    if (frame) payload.frame = frame;
    if (rec.resourceType) payload.resourceType = rec.resourceType;
    if (rec.status !== undefined) payload.status = rec.status;
    if (rec.statusText) payload.statusText = rec.statusText;
    if (rec.mime) payload.mime = rec.mime;
    if (rec.failed) {
      payload.failed = true;
      if (rec.failureReason) payload.failureReason = rec.failureReason;
    }

    try {
      const raw: RawEvent<'net-request'> = {
        type: 'net-request',
        tabId: rec.tabId,
        payload,
        fromFlush: true,
      };
      if (rec.at !== undefined) raw.at = rec.at;
      this.deps.emit(raw);
    } catch {
      /* funnel errors must not escape into timers or CDP listeners */
    }
  }
}

function mergeHttpIntoPartial(rec: PendingPartial, http: RecoveryHttpSnapshot): void {
  // Prefer Network data over Log text when both are present.
  if (http.url) rec.url = http.url;
  if (http.resourceType) rec.resourceType = http.resourceType;
  if (http.status !== undefined) rec.status = http.status;
  if (http.statusText) rec.statusText = http.statusText;
  if (http.mime) rec.mime = http.mime;
  if (Object.keys(http.respHeaders).length > 0) {
    rec.respHeaders = { ...rec.respHeaders, ...http.respHeaders };
  }
  if (http.failed) rec.failed = true;
  if (http.failureReason) rec.failureReason = http.failureReason;
  if (http.at !== undefined && (!rec.hasNetworkData || rec.at === undefined)) {
    rec.at = http.at;
  }
  rec.hasNetworkData = true;
}

function parseNetworkLogEntry(entry: Record<string, unknown>): ParsedNetworkLogEntry | undefined {
  if (entry.source !== 'network' || entry.level !== 'error') return undefined;
  const requestId = asString(entry.networkRequestId);
  const url = asString(entry.url);
  if (!requestId || !url) return undefined;
  const text = asString(entry.text) ?? '';
  const out: ParsedNetworkLogEntry = { requestId, url };
  const statusMatch = LOG_STATUS_RE.exec(text);
  if (statusMatch) {
    out.status = Number(statusMatch[1]);
  } else {
    const errMatch = LOG_NET_ERR_RE.exec(text);
    if (errMatch) {
      out.failed = true;
      out.failureReason = errMatch[1];
    }
  }
  if (typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)) {
    out.at = Math.round(entry.timestamp);
  }
  return out;
}

function headersToArray(map: Record<string, string>): NetHeader[] {
  return Object.entries(map).map(([name, value]) => ({ name, value }));
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
}
