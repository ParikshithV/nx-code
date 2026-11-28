import type { Methods, MethodName, Notifications, NotificationName, RpcResponse, RpcNotification } from './rpc.js';
import { RpcError } from './rpc.js';

type Listener<N extends NotificationName> = (params: Notifications[N]) => void;

export interface ClientOptions {
  /** ws://host:port/rpc */
  url: string;
  token: string;
  /** reconnect automatically after the socket drops (default true) */
  reconnect?: boolean;
  onState?: (state: 'connecting' | 'open' | 'closed') => void;
}

/**
 * JSON-RPC 2.0 client over WebSocket. Uses the global WebSocket, which exists
 * in browsers and in Node >= 22, so the web app and the TUI share it.
 */
export class NxClient {
  private ws?: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<(p: unknown) => void>>();
  private opened?: Promise<void>;
  private closedByUser = false;

  constructor(private opts: ClientOptions) {}

  /** set the token before connecting (the web app gets it from a one-time link code) */
  setToken(token: string) {
    this.opts.token = token;
  }

  connect(): Promise<void> {
    if (this.opened) return this.opened;
    this.closedByUser = false;
    this.opened = new Promise((resolve, reject) => {
      this.opts.onState?.('connecting');
      const sep = this.opts.url.includes('?') ? '&' : '?';
      const ws = new WebSocket(`${this.opts.url}${sep}token=${encodeURIComponent(this.opts.token)}`);
      this.ws = ws;
      let settled = false;
      ws.onopen = () => {
        settled = true;
        this.opts.onState?.('open');
        resolve();
      };
      ws.onerror = () => {
        if (!settled) {
          settled = true;
          this.opened = undefined;
          reject(new Error(`cannot connect to ${this.opts.url}`));
        }
      };
      ws.onclose = () => {
        this.opts.onState?.('closed');
        for (const p of this.pending.values()) p.reject(new Error('connection closed'));
        this.pending.clear();
        this.opened = undefined;
        if (settled && !this.closedByUser && this.opts.reconnect !== false) {
          setTimeout(() => this.connect().catch(() => {}), 1500);
        }
      };
      ws.onmessage = (ev) => this.onMessage(String(ev.data));
    });
    return this.opened;
  }

  close() {
    this.closedByUser = true;
    this.ws?.close();
  }

  private onMessage(raw: string) {
    let msg: RpcResponse | RpcNotification;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if ('id' in msg && typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message));
      else p.resolve(msg.result);
    } else if ('method' in msg) {
      const set = this.listeners.get(msg.method);
      if (set) for (const fn of set) fn(msg.params);
    }
  }

  async call<M extends MethodName>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']> {
    await this.connect();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws!.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  on<N extends NotificationName>(name: N, fn: Listener<N>): () => void {
    let set = this.listeners.get(name);
    if (!set) this.listeners.set(name, (set = new Set()));
    set.add(fn as (p: unknown) => void);
    return () => set!.delete(fn as (p: unknown) => void);
  }
}
