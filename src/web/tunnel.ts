import http from "node:http";
import https from "node:https";
import {
  encodeFrame, filterResponseHeaders, FRAME_CHUNK, FRAME_END, FRAME_FAIL,
  type TunnelMessage, type TunnelRequestMessage,
} from "./tunnel-frames.js";
import { BOX_TYPE, HEAD, DATA, END, FAIL } from "./relay-protocol.js";
import { RelayEndpoint } from "./relay-endpoint.js";
import { pairingFile } from "./relay-pair.js";
import { durableProjects } from "../core/project-registry.js";
import type { RelayDeviceStatus } from "./device-status.js";
import { relayOrigin } from "./relay-access.js";

/**
 * Node side of the relay tunnel.
 *
 * The agent usually runs on a laptop behind NAT, and the phone is on mobile
 * data. Nothing can connect *in* to the laptop, so this connector dials *out*
 * to the relay and keeps one long poll open; the relay hands it the HTTP
 * requests that the phone's console produced, and the connector replays them
 * against the local web server.
 *
 * Nothing about the agent changes: the connector is a proxy, so the phone sees
 * exactly the API the browser console uses, including the SSE stream.
 */

export type TunnelState = "connecting" | "online" | "offline";

export interface TunnelClientOptions {
  /** Relay base URL, e.g. `https://relay.example.com`. */
  relayUrl: string;
  /** Local luban home. The relay never receives the pairing key. */
  home: string;
  /** Stable instance identity, also bound into every derived key. */
  deviceId: string;
  /** Dedicated receive window with its own key. No local HTTP forwarding. */
  fleet?: {
    key: Buffer; canRun: boolean; returnsArtifact?: boolean; paired?: boolean;
    handle: (body: Buffer, sender?: string) => Promise<unknown>;
  };

  /** The account enrollment credential, required on every tunnel request. */
  deviceToken: string;
  /** Compact "what is this machine doing" snapshot sent with every poll. */
  status?: () => Promise<RelayDeviceStatus> | RelayDeviceStatus;
  /** Address of the local web server this connector proxies to. */
  localHost?: string;
  localPort: number;
  /**
   * Access token of the local web server, injected into every forwarded
   * request. The relay authenticates the phone, so the loopback hop must not
   * ask for the same credential a second time.
   */
  localToken?: string;
  name: string;
  version: string;
  workspace: string;
  projects?: Record<string, string>;
  /** Long-poll window; the relay may cap it. */
  pollWaitMs?: number;
  /**
   * PEM CA for a relay that serves HTTPS with a self-signed certificate. When
   * the relay URL is https and this is set, the node trusts that CA instead of
   * the system store, so a LAN relay with a generated cert still connects.
   */
  relayCa?: string;
  log?: (message: string) => void;
  onState?: (state: TunnelState) => void;
}

interface Registration {
  node_id: string;
  poll_wait_ms?: number;
}

const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** Poll must outlive its own wait window, or every idle period costs a retry. */
const POLL_RESPONSE_GRACE_MS = 20_000;

export class TunnelClient {
  private running = false;
  private registration?: Registration;
  private state: TunnelState = "connecting";
  private retryMs = RETRY_MIN_MS;
  private controller?: AbortController;
  private readonly inFlight = new Map<string, http.ClientRequest>();
  private readonly keys: { get(): Buffer };
  private endpoint?: RelayEndpoint;
  private rotationTimer?: NodeJS.Timeout;
  private pollController?: AbortController;
  /** Agent + module for the relay hop: https when the relay URL is https. */
  private readonly relayAgent: http.Agent | https.Agent;
  private readonly relayModule: typeof http | typeof https;
  private readonly relayHost: string;
  private readonly relayPort: number;

  constructor(private readonly options: TunnelClientOptions) {
    if (!options.deviceToken?.trim()) throw new Error("手机远控需要账号设备令牌，请运行 luban login relay");
    const url = new URL(relayOrigin(options.relayUrl));
    const fleet = options.fleet;
    this.keys = fleet ? { get: () => fleet.key } : pairingFile(options.home, url.origin, options.deviceToken);
    const secure = url.protocol === "https:";
    this.relayModule = secure ? https : http;
    this.relayHost = url.hostname.replace(/^\[|\]$/gu, "");
    this.relayPort = Number(url.port || (secure ? 443 : 80));
    const agentOptions: http.AgentOptions & { ca?: string } = { keepAlive: true, maxSockets: 16 };
    if (secure && options.relayCa) agentOptions.ca = options.relayCa;
    this.relayAgent = secure
      ? new https.Agent(agentOptions)
      : new http.Agent(agentOptions);
  }

  get currentState(): TunnelState {
    return this.state;
  }

  get nodeId(): string | undefined {
    return this.registration?.node_id;
  }

  get machineId(): string | undefined {
    return this.options.deviceId;
  }

  private log(message: string): void {
    this.options.log?.(message);
  }

  private setState(next: TunnelState): void {
    if (this.state === next) return;
    this.state = next;
    this.options.onState?.(next);
  }

  /** Start connecting. Resolves once the first registration attempt settles. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.controller = new AbortController();
    // A rotation in a different terminal must also cut off long-lived SSE.
    this.rotationTimer = setInterval(() => {
      if (!this.endpoint) return;
      try { if (this.endpoint.active(this.keys.get())) return; } catch { /* fail closed */ }
      this.invalidate();
    }, 1000);
    this.rotationTimer.unref();
    void this.loop();
  }

  stop(): void {
    this.running = false;
    this.controller?.abort();
    this.controller = undefined;
    clearInterval(this.rotationTimer);
    this.invalidate();
    this.relayAgent.destroy();
  }

  private invalidate(): void {
    this.endpoint = undefined;
    this.registration = undefined;
    this.pollController?.abort();
    for (const request of this.inFlight.values()) request.destroy(new Error("pairing ended"));
    this.inFlight.clear();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        if (!this.registration) {
          this.setState("connecting");
          this.endpoint = new RelayEndpoint(this.keys.get(), this.options.deviceId);
          this.pollController = new AbortController();
          this.registration = await this.register();
          if (!this.running) break;
          if (!this.endpoint) throw new Error("pairing changed");
          this.log(`relay connected as ${this.registration.node_id}`);
        }
        this.setState("online");
        this.retryMs = RETRY_MIN_MS;
        await this.pollOnce();
      } catch (error) {
        if (!this.running) break;
        // A rejected device token will never fix itself by retrying, but the
        // relay may still be starting up; keep retrying at the slow interval.
        this.invalidate();
        this.setState("offline");
        const message = error instanceof Error ? error.message : String(error);
        this.log(`relay unavailable (${message}); retrying in ${Math.round(this.retryMs / 1000)}s`);
        await delay(this.retryMs, this.controller?.signal);
        this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
      }
    }
  }

  private async announcement() {
    const { name, version, workspace, projects } = this.options;
    const status = this.options.fleet ? undefined : await this.status();
    const endpoint = this.endpoint;
    if (!endpoint || !endpoint.active(this.keys.get())) throw new Error("pairing changed");
    return { e2ee: 1, epoch: endpoint.epoch,
      snapshot: endpoint.snapshot(this.options.fleet
        ? { name: `${process.platform}/${process.arch}`, version, workspace: "", projects: {}, fleet: 1,
          canRun: this.options.fleet.canRun, returnsArtifact: this.options.fleet.returnsArtifact, paired: this.options.fleet.paired }
        : { name, version, workspace, projects: durableProjects(projects ?? {}), status }) };
  }

  private async register(): Promise<Registration> {
    const reply = await this.call(this.options.fleet ? "/tunnel/fleet/register" : "/tunnel/register", {
      device_id: this.options.deviceId, ...await this.announcement(),
    });
    const parsed = reply as Partial<Registration> & { e2ee?: number };
    if (parsed?.e2ee !== 1 || !parsed.node_id || !/^n-[a-f0-9]+$/u.test(parsed.node_id)) {
      throw new Error("请升级中继以使用端到端加密");
    }
    return { node_id: parsed.node_id, poll_wait_ms: parsed.poll_wait_ms };
  }

  private async pollOnce(): Promise<void> {
    const registration = this.registration;
    if (!registration) return;
    const waitMs = registration.poll_wait_ms ?? this.options.pollWaitMs ?? 25_000;
    const reply = await this.call("/tunnel/poll", {
      node_id: registration.node_id, wait_ms: waitMs, ...await this.announcement(),
    }, waitMs + POLL_RESPONSE_GRACE_MS);
    if (!this.endpoint || !this.endpoint.active(this.keys.get())) throw new Error("pairing changed");
    const messages = (reply as { messages?: TunnelMessage[] }).messages ?? [];
    for (const message of messages) {
      if (typeof message?.id !== "string" || !/^q-[a-f0-9]{12}$/u.test(message.id)) continue;
      if (message.type === "request" && !this.inFlight.has(message.id)) this.proxy(message);
      else if (message.type === "abort") this.abort(message.id);
    }
  }

  private abort(id: string): void {
    const request = this.inFlight.get(id);
    if (!request) return;
    request.destroy(new Error("client disconnected"));
  }

  /**
   * Replay one phone request against the local server and stream the answer
   * back. The reply POST is opened before the local request completes so that
   * `head` can be written the moment the local server answers.
   */
  private proxy(message: TunnelRequestMessage): void {
    const { localHost = "127.0.0.1", localPort } = this.options;
    const controller = this.pollController;

    const replyRequest = this.relayModule.request({
      hostname: this.relayHost,
      port: this.relayPort,
      path: `/tunnel/reply/${encodeURIComponent(message.id)}`,
      method: "POST",
      headers: {
        "content-type": BOX_TYPE,
        "x-luban-device-token": this.options.deviceToken,
        "x-luban-node-id": this.registration?.node_id ?? "",
        "transfer-encoding": "chunked",
      },
      agent: this.relayAgent,
      signal: controller?.signal,
    });
    let local: http.ClientRequest | undefined;
    replyRequest.on("error", () => local?.destroy(new Error("relay disconnected")));
    replyRequest.on("response", res => {
      res.resume();
      if (!replyRequest.writableEnded) local?.destroy(new Error("relay stopped reading"));
    });
    try {
      // No local connection, credential injection or plaintext diagnostic before authentication.
      const request = this.endpoint!.accept(message.box);
      if (this.options.fleet) {
        // Even a holder of the temporary receive key cannot reach the phone
        // API or inject credentials. Only this single, sealed RPC is valid.
        if (request.method !== "POST" || request.path !== "/api/fleet" || !request.body) throw new Error("invalid fleet call");
        this.inFlight.set(message.id, replyRequest);
        replyRequest.once("close", () => this.inFlight.delete(message.id));
        const respond = (status: number, value: unknown) => {
          if (replyRequest.destroyed || replyRequest.writableEnded) return;
          const head = JSON.stringify({ status, headers: { "content-type": "application/json" } });
          const frame = (kind: number, bytes?: Buffer) => encodeFrame(FRAME_CHUNK, request.record(kind, bytes));
          replyRequest.end(Buffer.concat([
            frame(HEAD, Buffer.from(head)), frame(DATA, Buffer.from(JSON.stringify(value))),
            frame(END), encodeFrame(FRAME_END),
          ]));
        };
        void this.options.fleet.handle(request.body, message.sender).then(value => respond(200, value),
          () => respond(400, { error: "接收端拒绝了请求，请核对传输状态" }))
          .catch(() => replyRequest.destroy());
        return;
      }
      if (this.options.localToken) request.headers["x-luban-token"] = this.options.localToken;
      local = http.request({ hostname: localHost, port: localPort,
        path: request.path, method: request.method, headers: request.headers });
      this.inFlight.set(message.id, local);
      const write = (type: number, data?: Buffer) => replyRequest.write(encodeFrame(FRAME_CHUNK, request.record(type, data)));
      const finish = (type: number) => {
        if (this.inFlight.get(message.id) !== local || replyRequest.writableEnded) return;
        this.inFlight.delete(message.id);
        write(type);
        replyRequest.end(encodeFrame(FRAME_END));
      };
      local.on("response", response => {
        const head = { status: response.statusCode ?? 502, headers: filterResponseHeaders(response.headers) };
        write(HEAD, Buffer.from(JSON.stringify(head)));
        response.on("data", (chunk: Buffer) => {
          if (replyRequest.writableEnded) return;
          if (!write(DATA, chunk)) {
            response.pause();
            replyRequest.once("drain", () => response.resume());
          }
        });
        response.on("end", () => finish(END));
        response.on("error", () => finish(FAIL));
      });
      local.on("error", () => finish(FAIL));
      local.end(request.body);
    } catch {
      this.inFlight.delete(message.id);
      local?.destroy();
      replyRequest.end(encodeFrame(FRAME_FAIL));
    }
  }

  /** One authenticated JSON call against the relay. */
  private async call(path: string, body: unknown, timeoutMs = 15_000): Promise<unknown> {
    const payload = Buffer.from(JSON.stringify(body ?? {}), "utf8");
    return await new Promise<unknown>((resolve, reject) => {
      const request = this.relayModule.request({
        hostname: this.relayHost,
        port: this.relayPort,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": payload.length,
          "x-luban-device-token": this.options.deviceToken,
          "x-luban-node-id": this.registration?.node_id ?? "",
        },
        agent: this.relayAgent,
        signal: this.pollController?.signal,
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on("error", reject);
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown;
          try { parsed = text ? JSON.parse(text) : {}; }
          catch { parsed = { error: text.slice(0, 300) }; }
          const record = parsed as { ok?: boolean; error?: string };
          if (response.statusCode !== 200 || record?.ok === false) {
            reject(new Error(record?.error || `HTTP ${response.statusCode}`));
            return;
          }
          resolve(record);
        });
      });
      // Long polls need the full window plus a grace period; a shorter socket
      // timeout would abort an idle poll and turn it into a reconnect storm.
      request.setTimeout(timeoutMs, () => request.destroy(new Error(`relay timed out after ${timeoutMs}ms`)));
      request.on("error", (error: Error) => reject(error));
      request.end(payload);
    });
  }

  private async status(): Promise<RelayDeviceStatus | undefined> {
    if (!this.options.status) return undefined;
    try {
      return await this.options.status();
    } catch (error) {
      this.log(`status snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}
