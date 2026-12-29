/**
 * Capture inside cross-site iframes. Chrome gives each of them its own debugger
 * session, so each session gets its own network and console capturer.
 *
 * An iframe is never paused, so it can send requests before its session is
 * ready. Chrome replays their errors through `Log.entryAdded`, with the URL.
 */

import type { CaptureSettings, RawEvent } from '@/lib/session/types';
import { ConsoleCapturer } from './console';
import { NetworkCapturer } from './network';
import { redactUrl } from './redaction';

export interface FrameDeps {
  emit: (raw: RawEvent) => void;
  getSettings: () => CaptureSettings;
  sessionStart: () => number;
  paused: () => boolean;
  /** Epoch ms when recording last started or resumed; older replayed entries are dropped. */
  since: () => number;
}

interface Frame {
  network: NetworkCapturer;
  console: ConsoleCapturer;
  /** Running requests and sockets that were seen from their start. Only these are recorded. */
  running: Set<unknown>;
}

type Params = Record<string, unknown>;

/** Content of a running download or socket. It is never recorded, so it may arrive during a pause. */
const STREAMED = /^Network\.(dataReceived|eventSourceMessage|webSocketFrame(Sent|Received))$/;

/** The last event of a request or socket. */
const ENDED = /^Network\.(loadingFinished|loadingFailed|webSocketClosed)$/;

/** Chrome keeps, and so replays, at most 1000 log entries per process. This covers several busy ones. */
const MAX_SEEN_LOGS = 5000;

export class FrameCapture {
  private readonly frames = new Map<string, Frame>();
  private readonly seenLogs = new Set<string>();

  constructor(private readonly deps: FrameDeps) {}

  /**
   * Remember a log entry and say whether it is new. Chrome replays an entry to
   * every frame that shares a process, also when it belongs to the main page.
   */
  noteLog(tabId: number, params: Params): boolean {
    const e = (params.entry ?? {}) as Params;
    const key = `${tabId} ${e.networkRequestId} ${e.timestamp}`;
    if (this.seenLogs.has(key)) return false;
    this.seenLogs.add(key);
    if (this.seenLogs.size > MAX_SEEN_LOGS) this.seenLogs.delete(this.seenLogs.values().next().value!);
    return true;
  }

  /** Route an event from an iframe's debugger session. */
  handle(tabId: number, sessionId: string, method: string, params: Params): void {
    const frame = this.frames.get(sessionId) ?? this.add(sessionId);
    if (method.startsWith('Network.')) {
      this.handleNetwork(tabId, frame, method, params);
      return;
    }
    if (this.deps.paused()) return;
    if (method !== 'Log.entryAdded') {
      if (Number(params.timestamp) >= this.deps.since()) frame.console.handle(tabId, method, params);
      return;
    }
    const entry = (params.entry ?? {}) as Params;
    if (!(Number(entry.timestamp) >= this.deps.since()) || !this.noteLog(tabId, params)) return;
    // Without its fragment, like the URL of a recorded request: a fragment can hold a token.
    const url = (entry.url as string | undefined)?.split('#', 1)[0];
    // The text of a failed request ("... status of 500") does not name its URL.
    // Redact it here: in free text, a URL is only recognized up to a character such as a quote.
    const { redactionEnabled, customRedaction } = this.deps.getSettings();
    const shown = url && redactionEnabled ? redactUrl(url, customRedaction) : url;
    const text = entry.networkRequestId && url ? `${entry.text} ${shown}` : entry.text;
    frame.console.handle(tabId, method, { entry: { ...entry, url, text } });
  }

  /** The iframe is gone: save its held console message and open sockets now, in this recording. */
  detach(sessionId: unknown): void {
    const frame = this.frames.get(sessionId as string);
    if (!frame) return;
    this.frames.delete(sessionId as string);
    frame.console.flush();
    frame.network.flushOpen();
  }

  /** Save the held console message and open sockets of every iframe. Called when the recording stops. */
  flushOpen(): void {
    for (const frame of this.frames.values()) {
      frame.console.flush();
      frame.network.flushOpen();
    }
  }

  reset(): void {
    for (const frame of this.frames.values()) {
      frame.network.reset();
      frame.console.reset();
    }
    this.frames.clear();
    this.seenLogs.clear();
  }

  private handleNetwork(tabId: number, { network, running }: Frame, method: string, params: Params): void {
    const id = params.requestId;
    // Content is never recorded: bodies and socket text can hold payment or sign-in data.
    if (STREAMED.test(method)) return;
    if (this.deps.paused()) {
      // Never save a request that was active in a pause. Ending it here also frees its data.
      if (running.delete(id)) network.handle(tabId, 'Network.loadingFailed', { requestId: id });
      return;
    }
    // A redirect is not a start: its first part was in a pause or before the join.
    const starts = method === 'Network.requestWillBeSent' && !params.redirectResponse;
    if (starts || method === 'Network.webSocketCreated') running.add(id);
    if (!running.has(id)) return;
    if (method.endsWith('ExtraInfo')) {
      // Only needed for an HTTP error that CORS hides from the page: nothing else has its status.
      if (!(Number(params.statusCode) >= 400)) return;
      method = 'Network.responseReceived';
      params = { requestId: id, response: { status: params.statusCode } };
    }
    const request = { ...(params.request as Params), postData: undefined };
    network.handle(tabId, method, { ...params, request, hasExtraInfo: false, redirectHasExtraInfo: false });
    if (ENDED.test(method)) running.delete(id);
  }

  private add(sessionId: string): Frame {
    const { emit, getSettings, sessionStart, paused } = this.deps;
    const noBody = () => Promise.reject(new Error('Bodies of cross-site iframes are not captured.'));
    const frame: Frame = {
      network: new NetworkCapturer({
        send: noBody,
        storeBodyAsset: noBody,
        // The only way out for requests and sockets. Headers can hold tokens, also in URLs such as
        // `Location`, so none are saved.
        emit: (raw) => {
          const payload = { ...raw.payload, requestHeaders: [], responseHeaders: [] };
          if (!paused()) emit({ ...raw, payload } as RawEvent);
        },
        getSettings,
        sessionStart,
      }),
      console: new ConsoleCapturer(emit, getSettings),
      running: new Set(),
    };
    this.frames.set(sessionId, frame);
    return frame;
  }
}
