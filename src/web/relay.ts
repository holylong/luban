import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { createServer as createSecureServer, type Server as HttpsServer } from "node:https";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { networkInterfaces } from "node:os";
import { webRoot, WEB_CONTENT_TYPES } from "./assets.js";
import { validMailbox } from "./mailer.js";
import { MOBILE_CSP } from "./relay-bundle.js";
import { RelayGuard, type RelayIntegrity } from "./relay-guard.js";
import { clearCookie, clientAddress, parseCookie } from "./auth.js";
import {
  ACCOUNT_COOKIE, AccountError, AuthThrottle, RelayAccountStore, accountCookie, normalizeEmail,
  clearAccountCookie, type RelayAccountView, type RelayDeviceAuth, type RelayStoredDevice,
} from "./accounts.js";
import { BOX, BOX_PATH, BOX_TYPE, DEVICE_ID, EPOCH, MAX_BOX } from "./relay-protocol.js";
import { VerificationCodes } from "./verification.js";
import { relayOrigin } from "./relay-access.js";
import { fleetSender } from "./fleet-identity.js";
import { createFrameDecoder, FRAME_CHUNK, FRAME_END, type TunnelMessage } from "./tunnel-frames.js";
import { VERSION } from "../version.js";

/**
 * Public half of the phone-to-laptop link.
 *
 * The relay never touches the agent: it holds the mobile console bundle, keeps a
 * registry of nodes that dialed in, and forwards the console's HTTP requests
 * into the tunnel. Task queues, sessions and snapshots stay on the node — if the
 * relay dies, the laptop keeps working and simply reconnects.
 *
 * Phones authenticate with an account session. Nodes present an enrollment
 * credential issued by that account; neither grants the other role.
 */

export const NODE_COOKIE = "luban_node";

export interface RelayServerOptions {
  host?: string;
  port?: number;
  /** How long a node long-poll may wait. */
  pollWaitMs?: number;
  /** Public base URL used in the link handed back to nodes. */
  publicUrl?: string;
  /** An account database is required unless a store is supplied directly. */
  accountsPath?: string;
  /** Injectable store, for tests and embedders. */
  accounts?: RelayAccountStore;
  /**
   * Registration-code delivery. When present, creating an account requires a
   * code sent to the address; when absent, accounts still work for local or
   * trusted deployments that do not expose registration.
   */
  email?: RelayEmailSender;
  /**
   * PEM key + cert. When present the relay serves HTTPS, which a phone needs to
   * install the console as a home-screen app: Chrome only treats a page as a
   * secure context — and thus installable — over HTTPS (or Tailscale).
   */
  tls?: { key: string; cert: string };
  log?: (message: string) => void;
  /** Defaults to the packaged web-ui directory. */
  mobileRoot?: string;
  /** Pin the reference manifest externally and lock the relay on mismatch. */
  integrity?: RelayIntegrity;
}

export interface RelayEmailSender {
  sendVerificationCode(to: string, code: string): Promise<void>;
}

interface RelayNode {
  id: string;
  /** A dedicated receive window, never a phone backend. */
  fleet: boolean;
  accountId: string;
  deviceId: string;
  credentialId: string;
  epoch: string;
  snapshot: string;
  connectedAt: number;
  lastSeenAt: number;
  queue: TunnelMessage[];
  waiters: Array<(messages: TunnelMessage[]) => void>;
}

interface InFlight {
  nodeId: string;
  sender?: string;
  response: ServerResponse;
  settled: boolean;
  /** Fires when the node never answers at all, so the phone is not left hanging. */
  headTimer?: NodeJS.Timeout;
}

const MAX_BODY = 2 * 1024 * 1024;
const MAX_QUEUE = 64;
const NODE_OFFLINE_MS = 45_000;
const NODE_PRUNE_MS = 600_000;
const HEAD_TIMEOUT_MS = 60_000;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function json(res: ServerResponse, value: unknown, status = 200, extraHeaders: OutgoingHttpHeaders = {}): void {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function html(res: ServerResponse, body: string, status = 200, extraHeaders: OutgoingHttpHeaders = {}): void {
  const buffer = Buffer.from(body, "utf8");
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": buffer.length,
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(buffer);
}

async function readBody(req: IncomingMessage, limit = MAX_BODY): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const data = Buffer.from(chunk);
    size += data.length;
    if (size > limit) throw new HttpError(413, `request body too large (${size} bytes)`);
    chunks.push(data);
  }
  return Buffer.concat(chunks);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function announcement(body: Record<string, unknown>, allowed: string[]) {
  const { epoch, snapshot } = body;
  if (body.e2ee !== 1 || Object.keys(body).some(key => !["e2ee", "epoch", "snapshot", ...allowed].includes(key))) {
    throw new HttpError(426, "仅接受端到端加密连接，请升级电脑端");
  }
  if (typeof epoch !== "string" || !EPOCH.test(epoch) || typeof snapshot !== "string"
      || snapshot.length > MAX_BOX || !BOX.test(snapshot)) throw new HttpError(400, "invalid encrypted snapshot");
  return { epoch, snapshot };
}

export class LubanRelayServer {
  private server?: Server | HttpsServer;
  private readonly guard: RelayGuard;
  private mobile?: ReadonlyMap<string, Buffer>;
  private readonly nodes = new Map<string, RelayNode>();
  private readonly inFlight = new Map<string, InFlight>();
  private sweeper?: NodeJS.Timeout;
  private readonly accounts: RelayAccountStore;
  private readonly verification = new VerificationCodes();
  private readonly authThrottle = new AuthThrottle();
  host: string;
  port: number;

  constructor(private readonly options: RelayServerOptions = {}) {
    this.host = options.host || "127.0.0.1";
    this.port = options.port ?? 0;
    const path = options.accountsPath?.trim();
    if (!options.accounts && (!path || path.toLowerCase() === "none")) {
      throw new Error("中继需要账号库，请配置 accountsPath 或 accounts");
    }
    if (!options.tls && !["127.0.0.1", "localhost", "::1"].includes(this.host)) {
      throw new Error("非本机中继必须使用 HTTPS；请加 --https，或只监听 127.0.0.1 并使用本机 HTTPS 反向代理");
    }
    if (options.publicUrl) this.publicOrigin = relayOrigin(options.publicUrl);
    this.accounts = options.accounts ?? new RelayAccountStore(path);
    this.guard = new RelayGuard(options.mobileRoot ?? webRoot(), this.accounts.path ?? path, options.integrity, line => this.log(line));
  }

  get disabled(): AbortSignal {
    return this.guard.disabled;
  }

  private log(message: string): void {
    this.options.log?.(message);
  }

  async start(): Promise<string> {
    if (this.server) return this.url();
    this.mobile = await this.guard.load();
    await this.accounts.initialize();
    const handler = (req: IncomingMessage, res: ServerResponse): void => { void this.route(req, res); };
    this.server = this.options.tls
      ? createSecureServer({ key: this.options.tls.key, cert: this.options.tls.cert }, handler)
      : createServer(handler);
    // Long polls and SSE streams both outlive the default idle timeouts.
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 20_000;
    this.server.keepAliveTimeout = 65_000;
    await new Promise<void>((resolveStart, reject) => {
      const onError = (error: Error) => reject(new Error(`relay ${this.host}:${this.port}: ${error.message}`));
      this.server!.once("error", onError);
      this.server!.listen(this.port, this.host, () => {
        this.server!.removeListener("error", onError);
        const address = this.server!.address();
        if (address && typeof address !== "string") this.port = address.port;
        resolveStart();
      });
    });
    this.sweeper = setInterval(() => this.prune(), 15_000);
    this.sweeper.unref?.();
    this.guard.watch(() => this.stop());
    return this.url();
  }

  url(): string {
    const displayHost = this.displayHost();
    const scheme = this.options.tls ? "https" : "http";
    return `${scheme}://${displayHost.includes(":") ? `[${displayHost}]` : displayHost}:${this.port}`;
  }

  /**
   * Host the phone should dial. A wildcard bind is not itself reachable, so
   * resolve it to the LAN address a phone on the same network can actually
   * reach; a specific bind is used verbatim. Falls back to loopback when no
   * routable interface exists (a bare container), preserving prior behaviour.
   */
  private displayHost(): string {
    if (!["0.0.0.0", "::", "::0"].includes(this.host)) return this.host;
    for (const info of Object.values(networkInterfaces())) {
      for (const entry of info || []) {
        if (entry.family === "IPv4" && !entry.internal) return entry.address;
      }
    }
    return "127.0.0.1";
  }

  private readonly publicOrigin?: string;

  /** Includes HTTPS terminated by a local reverse proxy. */
  private get secureCookies(): boolean {
    return Boolean(this.options.tls || this.publicOrigin?.startsWith("https://"));
  }

  /** Base URL the phone should use, as advertised to nodes. */
  publicBaseUrl(): string {
    return this.publicOrigin ?? this.url();
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.guard.cancel();
    this.mobile = undefined;
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    for (const entry of this.inFlight.values()) {
      if (entry.headTimer) clearTimeout(entry.headTimer);
      if (!entry.settled) entry.response.end();
    }
    this.inFlight.clear();
    for (const node of this.nodes.values()) for (const waiter of node.waiters.splice(0)) waiter([]);
    this.nodes.clear();
    if (!server) return;
    await new Promise<void>(resolveStop => {
      server.close(() => resolveStop());
      server.closeAllConnections();
    });
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, node] of this.nodes) {
      if (now - node.lastSeenAt > NODE_PRUNE_MS) {
        this.nodes.delete(id);
        this.log(`node ${id} pruned after ${Math.round((now - node.lastSeenAt) / 1000)}s of silence`);
      }
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("x-frame-options", "DENY");
      res.setHeader("cross-origin-resource-policy", "same-origin");
      res.setHeader("cache-control", "no-store");
      const url = new URL(req.url || "/", "http://relay.local");
      // A device credential must never be able to spend a phone session.
      if (url.pathname.startsWith("/tunnel/")) return await this.tunnel(req, res, url);

      if (url.pathname === "/relay/health") {
        return json(res, { ok: true, service: "luban-relay", version: VERSION });
      }

      return await this.accountEnabledRoute(req, res, url);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      const known = error instanceof HttpError || error instanceof AccountError;
      json(res, { ok: false, error: known ? error.message : "中继内部错误" }, known ? error.status : 500);
    }
  }

  /** Only the login shell is public. Every workspace call needs an account session. */
  private async accountEnabledRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const accounts = this.accounts;
    const isApi = url.pathname.startsWith("/api/");
    const cookieToken = parseCookie(req.headers.cookie, ACCOUNT_COOKIE);
    const account = await accounts.session(cookieToken);
    // Tabs share a cookie. A stale console must not issue a command or enroll
    // a computer for the user who just signed in in a different tab. This is
    // only a precondition; the session remains the sole source of identity.
    const expected = url.searchParams.get("relay_account");
    if ((isApi || url.pathname === "/relay/nodes") && expected !== null && expected !== account?.id) {
      throw new HttpError(401, "登录账号已更改，请重新确认");
    }
    url.searchParams.delete("relay_account");
    const redirect = (location: string, headers: OutgoingHttpHeaders = {}): void => {
      res.writeHead(302, { location, ...headers });
      res.end();
    };

    if (isApi && (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/api/account/"))) {
      return await this.accountRoute(req, res, url, account);
    }

    if (url.pathname === "/logout") {
      if (!this.sameOrigin(req)) throw new HttpError(403, "跨站请求被拒绝");
      await accounts.logout(cookieToken);
      return redirect("/m/", {
        "set-cookie": [
          clearAccountCookie(this.secureCookies),
          clearCookie("luban_token", this.secureCookies),
          clearCookie(NODE_COOKIE, this.secureCookies),
        ],
      });
    }

    // Strip credentials from old bookmarks without minting a session.
    if (["/", "/login", "/login/", "/m"].includes(url.pathname)) return redirect("/m/");

    // The shell and its assets are public: they hold the login form and no
    // workspace data. Every API call behind them still requires a session.
    if (req.method === "GET" && url.pathname.startsWith("/m/")) {
      const shell = url.pathname === "/m/" || url.pathname === "/m/index.html";
      if (shell && url.searchParams.has("token")) return redirect("/m/");
      if (url.pathname === "/m/mobile.html") throw new HttpError(404, "not found");
      return this.mobileAsset(shell ? "mobile.html" : url.pathname.slice("/m/".length), res);
    }
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!account) return json(res, { ok: false, auth_required: true, error: "请先登录" }, 401);
    if (url.pathname === "/api/offline" || url.pathname === "/relay/nodes") {
      return json(res, { ok: true, e2ee: 1, account: true, account_id: account.id, nodes: await this.accountDevices(account.id) });
    }
    if (isApi) {
      if (req.method !== "GET" && req.method !== "HEAD" && !this.sameOrigin(req)) throw new HttpError(403, "跨站请求被拒绝");
      if (url.pathname !== BOX_PATH || req.method !== "POST" || req.headers["content-type"] !== BOX_TYPE) {
        throw new HttpError(426, "仅接受端到端加密请求，请升级手机端并配对");
      }
      if (!expected || !url.searchParams.get("node") || [...url.searchParams.keys()].some(key => key !== "node")) {
        throw new HttpError(400, "invalid encrypted request route");
      }
      return await this.proxy(req, res, url, account.id);
    }
    throw new HttpError(404, "not found: the relay serves the mobile console at /m/");
  }

  // --------------------------------------------------------------- accounts

  private sameOrigin(req: IncomingMessage): boolean {
    const site = req.headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none") return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true; // Native and CLI clients.
    // A configured public origin is authoritative, including the scheme.
    if (this.publicOrigin) return origin === this.publicOrigin;
    const scheme = this.options.tls ? "https" : "http";
    return origin === `${scheme}://${req.headers.host}`;
  }

  private async jsonBody(req: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> {
    try {
      return record(JSON.parse((await readBody(req, limit)).toString("utf8") || "{}"));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, "invalid JSON body");
    }
  }

  private requireAccount(account: RelayAccountView | undefined): RelayAccountView {
    if (!account) throw new HttpError(401, "请先登录");
    return account;
  }

  private async accountRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    account: RelayAccountView | undefined,
  ): Promise<void> {
    const accounts = this.accounts;
    const secure = this.secureCookies;

    if (url.pathname === "/api/auth/me") {
      if (req.method !== "GET") throw new HttpError(405, "method not allowed");
      if (!account) {
        return json(res, {
          ok: false,
          error: "请先登录",
          auth_required: true,
          email_verification: Boolean(this.options.email),
        }, 401);
      }
      return json(res, { ok: true, account });
    }

    if (url.pathname === "/api/auth/logout") {
      if (req.method !== "POST") throw new HttpError(405, "method not allowed");
      if (!this.sameOrigin(req)) throw new HttpError(403, "跨站请求被拒绝");
      await accounts.logout(parseCookie(req.headers.cookie, ACCOUNT_COOKIE));
      return json(res, { ok: true }, 200, { "set-cookie": [clearAccountCookie(secure)] });
    }

    if (url.pathname === "/api/auth/send-code") {
      if (req.method !== "POST") throw new HttpError(405, "method not allowed");
      if (!this.sameOrigin(req)) throw new HttpError(403, "跨站请求被拒绝");
      const key = clientAddress(req);
      if (!this.authThrottle.check(key)) throw new HttpError(429, "尝试次数过多，请稍后再试");
      const body = await this.jsonBody(req);
      const email = normalizeEmail(typeof body.email === "string" ? body.email : "");
      if (!validMailbox(email)) throw new HttpError(400, "请输入有效邮箱");
      if (!this.options.email) throw new HttpError(503, "该中继未配置邮箱验证码，请联系管理员");
      // Do not reveal whether an address already has an account. A registered
      // address simply receives nothing; its owner can use the login form.
      if (await accounts.hasAccount(email)) return json(res, { ok: true });
      const code = this.verification.issue(email);
      try {
        await this.options.email.sendVerificationCode(email, code);
      } catch {
        this.log("注册验证码邮件发送失败");
        throw new HttpError(502, "验证码邮件发送失败，请稍后再试");
      }
      return json(res, { ok: true });
    }

    if (url.pathname === "/api/auth/register" || url.pathname === "/api/auth/login") {
      if (req.method !== "POST") throw new HttpError(405, "method not allowed");
      if (!this.sameOrigin(req)) throw new HttpError(403, "跨站请求被拒绝");
      const key = clientAddress(req);
      if (!this.authThrottle.check(key)) throw new HttpError(429, "尝试次数过多，请稍后再试");
      const body = await this.jsonBody(req);
      const email = typeof body.email === "string" ? body.email : "";
      const password = typeof body.password === "string" ? body.password : "";
      const code = typeof body.code === "string" ? body.code.trim() : "";
      if (url.pathname === "/api/auth/register") {
        if (this.options.email) {
          if (!validMailbox(email)) throw new HttpError(400, "请输入有效邮箱");
          if (password.length < 8) throw new HttpError(400, "密码至少 8 位");
          if (!this.verification.verify(normalizeEmail(email), code)) {
            throw new HttpError(400, "验证码错误或已过期，请重新获取");
          }
        }
        await accounts.register(email, password);
      }
      const session = await accounts.login(email, password);
      this.authThrottle.reset(key);
      return json(res, { ok: true, account: session.account }, 200, {
        "set-cookie": [accountCookie(session.token, undefined, secure)],
      });
    }

    if (url.pathname === "/api/account/devices") {
      if (req.method !== "GET") throw new HttpError(405, "method not allowed");
      const current = this.requireAccount(account);
      return json(res, { ok: true, devices: await this.accountDevices(current.id) });
    }

    if (url.pathname === "/api/account/device-token") {
      if (req.method !== "POST") throw new HttpError(405, "method not allowed");
      if (!this.sameOrigin(req)) throw new HttpError(403, "跨站请求被拒绝");
      const current = this.requireAccount(account);
      const token = await accounts.createDeviceToken(current.id);
      return json(res, {
        ok: true,
        token,
        relay_url: this.publicBaseUrl(),
        command: `luban login relay ${this.publicBaseUrl()} --device-token-stdin`,
      });
    }

    const deviceMatch = /^\/api\/account\/devices\/([^/]+)$/u.exec(url.pathname);
    if (deviceMatch) {
      if (req.method !== "DELETE") throw new HttpError(405, "method not allowed");
      if (!this.sameOrigin(req)) throw new HttpError(403, "跨站请求被拒绝");
      const current = this.requireAccount(account);
      const deviceId = decodeURIComponent(deviceMatch[1]!);
      const removed = await accounts.removeDevice(current.id, deviceId);
      // Also cut off pending replies to an initiating device and remove its
      // undelivered requests from still-authorized receivers.
      for (const [id, entry] of this.inFlight) {
        const node = this.nodes.get(entry.nodeId);
        if (!entry.sender || node?.accountId !== current.id || accounts.hasDeviceCredential(current.id, entry.sender)) continue;
        this.inFlight.delete(id);
        entry.settled = true;
        if (entry.headTimer) clearTimeout(entry.headTimer);
        this.abortDelivery(node, id);
        if (entry.response.headersSent) entry.response.end();
        else json(entry.response, { ok: false, error: "设备授权已撤销" }, 401);
      }
      for (const [id, node] of [...this.nodes]) {
        if (node.accountId !== current.id || accounts.hasDeviceCredential(current.id, node.credentialId)) continue;
        this.nodes.delete(id);
        this.failInFlightFor(node, "设备已被移出账户");
        for (const waiter of node.waiters.splice(0)) waiter([]);
      }
      return json(res, { ok: true, removed });
    }

    throw new HttpError(404, "unknown account endpoint");
  }

  private deviceView(device: RelayStoredDevice | undefined, node: RelayNode | undefined): Record<string, unknown> {
    const id = node?.deviceId || device?.id || node?.id || "";
    const lastSeen = node?.lastSeenAt || device?.last_seen_at || 0;
    return {
      id,
      device_id: id,
      node_id: node?.id,
      e2ee: node ? 1 : undefined,
      epoch: node?.epoch,
      snapshot: node?.snapshot,
      online: Boolean(node && Date.now() - node.lastSeenAt < NODE_OFFLINE_MS),
      last_seen: lastSeen / 1000,
      connected_at: (node?.connectedAt || device?.created_at || 0) / 1000,
    };
  }

  private async accountDevices(accountId: string): Promise<Record<string, unknown>[]> {
    const stored = await this.accounts.devices(accountId);
    const byDevice = new Map<string, RelayNode>();
    for (const node of this.nodes.values()) {
      if (!node.fleet && node.accountId === accountId) byDevice.set(node.deviceId, node);
    }
    const result = stored.map(device => this.deviceView(device, byDevice.get(device.id)));
    return result.sort((left, right) =>
      Number(right.online) - Number(left.online) || String(left.id).localeCompare(String(right.id)));
  }

  // ---------------------------------------------------------------- node side

  private async tunnel(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== "POST") throw new HttpError(405, "tunnel endpoints are POST-only");
    const token = req.headers["x-luban-device-token"];
    const auth = await this.accounts.accountForDeviceToken(typeof token === "string" ? token : undefined);
    if (!auth) throw new HttpError(401, "invalid device token");
    if (url.pathname === "/tunnel/register") return await this.register(req, res, auth);
    if (url.pathname.startsWith("/tunnel/fleet/")) {
      if (!this.sameOrigin(req)) throw new HttpError(403, "跨站请求被拒绝");
      if (url.pathname === "/tunnel/fleet/register") return await this.register(req, res, auth, true);
      // The server derives the account from the enrollment. A device token
      // cannot enumerate phone nodes, stored devices or even its own window.
      if (url.pathname === "/tunnel/fleet/list") {
        const nodes = [...this.nodes.values()].filter(node => node.fleet && node.accountId === auth.id
          && node.credentialId !== auth.credentialId && Date.now() - node.lastSeenAt < NODE_OFFLINE_MS
          && this.accounts.hasDeviceCredential(node.accountId, node.credentialId))
          .map(node => ({ id: node.deviceId, online: true, e2ee: 1, epoch: node.epoch, snapshot: node.snapshot }));
        return json(res, { ok: true, nodes });
      }
      if (url.pathname === "/tunnel/fleet/send") {
        if (req.headers["content-type"] !== BOX_TYPE || url.searchParams.getAll("node").length !== 1 || !DEVICE_ID.test(url.searchParams.get("node") ?? "")
          || [...url.searchParams.keys()].some(key => key !== "node")) throw new HttpError(400, "invalid fleet route");
        return await this.proxy(req, res, url, auth.id, auth.credentialId);
      }
    }
    const replyMatch = /^\/tunnel\/reply\/([^/]+)$/u.exec(url.pathname);
    if (replyMatch) return await this.reply(decodeURIComponent(replyMatch[1]!), req, res, auth);
    if (url.pathname === "/tunnel/poll") return await this.poll(req, res, auth);
    throw new HttpError(404, "unknown tunnel endpoint");
  }

  private async register(req: IncomingMessage, res: ServerResponse, account: RelayDeviceAuth, fleet = false): Promise<void> {
    const body = await this.jsonBody(req, fleet ? 4096 : MAX_BOX + 1024);
    const sealed = announcement(body, ["device_id"]);
    if (fleet && sealed.snapshot.length > 2048) throw new HttpError(400, "invalid fleet snapshot");
    const deviceId = body.device_id;
    if (typeof deviceId !== "string" || !DEVICE_ID.test(deviceId)) throw new HttpError(400, "invalid device id");
    const id = `n-${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    // One live connection per machine: a reconnecting node must replace its old
    // registration instead of leaving a ghost that still claims the device.
    const { credentialId } = account;
    // At most one ephemeral window per credential; never create or displace
    // phone enrollments, and don't let another device claim a live window.
    if (fleet) {
      for (const old of this.nodes.values()) {
        if (!old.fleet || old.accountId !== account.id) continue;
        if (old.deviceId === deviceId && old.credentialId !== credentialId) throw new HttpError(409, "接收编号已被占用");
        // Don't let two auto-reconnecting processes keep evicting each other.
        if (old.credentialId === credentialId && Date.now() - old.lastSeenAt < NODE_OFFLINE_MS) {
          throw new HttpError(409, "本机已有接收窗口");
        }
      }
    } else await this.accounts.upsertDevice(account.id, { id: deviceId, credentialId });
    if (!this.accounts.hasDeviceCredential(account.id, credentialId)) throw new HttpError(401, "设备令牌已失效");
    for (const [oldId, old] of this.nodes) {
      if (old.fleet !== fleet || old.accountId !== account.id || (fleet ? old.credentialId !== credentialId : old.deviceId !== deviceId)) continue;
      this.nodes.delete(oldId);
      this.failInFlightFor(old, "设备已重新连接");
      for (const waiter of old.waiters.splice(0)) waiter([]);
    }
    const node: RelayNode = {
      id, fleet,
      ...sealed,
      accountId: account.id,
      credentialId,
      deviceId,
      connectedAt: Date.now(),
      lastSeenAt: Date.now(),
      queue: [],
      waiters: [],
    };
    this.nodes.set(id, node);
    this.log(`node registered: ${id}`);
    json(res, {
      ok: true,
      node_id: id,
      e2ee: 1,
      poll_wait_ms: this.options.pollWaitMs ?? 25_000,
      public_url: `${this.publicBaseUrl()}/m/`,
    });
  }

  private async poll(req: IncomingMessage, res: ServerResponse, account: RelayDeviceAuth): Promise<void> {
    const body = await this.jsonBody(req, MAX_BOX + 1024);
    const node = this.nodes.get(String(body.node_id || ""));
    if (!node) throw new HttpError(404, "unknown node; register again");
    if (node.accountId !== account.id || node.credentialId !== account.credentialId) throw new HttpError(403, "wrong device");
    const sealed = announcement(body, ["node_id", "wait_ms"]);
    if (node.fleet && sealed.snapshot.length > 2048) throw new HttpError(400, "invalid fleet snapshot");
    if (sealed.epoch !== node.epoch) throw new HttpError(409, "register again");
    node.lastSeenAt = Date.now();
    node.snapshot = sealed.snapshot;
    const requested = Number(body.wait_ms);
    const waitMs = Math.max(1_000, Math.min(this.options.pollWaitMs ?? 25_000, Number.isFinite(requested) ? requested : 25_000));

    const queued = node.queue.splice(0, node.queue.length);
    if (queued.length) return json(res, { ok: true, messages: queued });

    await new Promise<void>((resolvePoll) => {
      let settled = false;
      const waiter = (messages: TunnelMessage[]): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = node.waiters.indexOf(waiter);
        if (index >= 0) node.waiters.splice(index, 1);
        json(res, { ok: true, messages });
        resolvePoll();
      };
      const timer = setTimeout(() => waiter([]), waitMs);
      timer.unref?.();
      node.waiters.push(waiter);
      res.on("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = node.waiters.indexOf(waiter);
        if (index >= 0) node.waiters.splice(index, 1);
        // The poll ended before this side answered: the node process is gone or
        // its network dropped. Marking it unreachable now is what turns a dead
        // laptop into a prompt 503 instead of a 60s wait on the phone, and the
        // requests already handed to it must fail too — nothing will answer them.
        node.lastSeenAt = 0;
        this.failInFlightFor(node, "设备连接已断开");
        resolvePoll();
      });
    });
  }

  /** Queue one message for a node, waking its outstanding poll when there is one. */
  private deliver(node: RelayNode, message: TunnelMessage): boolean {
    const waiter = node.waiters.shift();
    if (waiter) { waiter([message]); return true; }
    if (node.queue.length >= MAX_QUEUE) return false;
    node.queue.push(message);
    return true;
  }

  /** Fail every request already handed to a node that just went away. */
  private failInFlightFor(node: RelayNode, reason: string): void {
    for (const [id, entry] of [...this.inFlight]) {
      if (entry.nodeId !== node.id) continue;
      this.inFlight.delete(id);
      if (entry.headTimer) clearTimeout(entry.headTimer);
      entry.settled = true;
      if (entry.response.headersSent) entry.response.end();
      else json(entry.response, { ok: false, error: reason }, 503);
    }
  }

  private offlineReason(node: RelayNode): string {
    if (!node.lastSeenAt) return "设备连接已断开，等待它重新连接";
    return `设备已离线（${Math.round((Date.now() - node.lastSeenAt) / 1000)}s 无心跳）`;
  }

  // --------------------------------------------------------------- phone side

  private mobileAsset(name: string, res: ServerResponse): void {
    const body = this.mobile?.get(name);
    if (name === "mobile.html" || name === "sw.js") {
      res.setHeader("content-security-policy", MOBILE_CSP);
      res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
      res.setHeader("cross-origin-opener-policy", "same-origin");
    }
    if (!body && name === "mobile.html") {
      return html(res, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>luban relay</title><h1>luban relay</h1><p>手机网页未构建或校验失败，请联系中继管理员。</p>`);
    }
    if (!body) throw new HttpError(404, "not found");
    res.writeHead(200, {
      "content-type": WEB_CONTENT_TYPES[extname(name)],
      "content-length": body.length,
      "cache-control": "no-store, no-transform",
    });
    res.end(body);
  }

  private async proxy(req: IncomingMessage, res: ServerResponse, url: URL, accountId: string, sender?: string): Promise<void> {
    const device = url.searchParams.get("node");
    const node = [...this.nodes.values()].find(item => item.accountId === accountId && item.deviceId === device
      && item.fleet === (sender !== undefined) && item.credentialId !== sender
      && this.accounts.hasDeviceCredential(accountId, item.credentialId));
    if (!node) {
      throw new HttpError(503, "该账号下未找到已连接的目标设备，请检查设备选择或在电脑上运行 luban login relay");
    }
    if (Date.now() - node.lastSeenAt >= NODE_OFFLINE_MS) {
      throw new HttpError(503, this.offlineReason(node));
    }

    const id = `q-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const box = (await readBody(req, MAX_BOX)).toString("utf8");
    if (!BOX.test(box)) throw new HttpError(400, "invalid encrypted request");
    if (sender && !this.accounts.hasDeviceCredential(accountId, sender)) throw new HttpError(401, "设备令牌已失效");
    if (!this.nodes.has(node.id)) throw new HttpError(503, "该设备已断开");
    const message: TunnelMessage = { type: "request", id, box, ...(sender && { sender: fleetSender(sender, node.deviceId) }) };

    const entry: InFlight = { nodeId: node.id, sender, response: res, settled: false };
    this.inFlight.set(id, entry);
    entry.headTimer = setTimeout(() => {
      if (entry.settled) return;
      entry.settled = true;
      this.inFlight.delete(id);
      this.abortDelivery(node, id);
      if (!res.headersSent) json(res, { ok: false, error: `设备在 ${HEAD_TIMEOUT_MS / 1000}s 内没有响应` }, 504);
      else res.end();
    }, HEAD_TIMEOUT_MS);
    entry.headTimer.unref?.();

    res.on("close", () => {
      if (entry.settled) return;
      entry.settled = true;
      if (entry.headTimer) clearTimeout(entry.headTimer);
      this.inFlight.delete(id);
      // Close only this HTTP proxy request. Accepted mesh jobs are owned by
      // the computer and keep running after the phone disconnects.
      this.abortDelivery(node, id);
    });

    if (!this.deliver(node, message)) {
      entry.settled = true;
      if (entry.headTimer) clearTimeout(entry.headTimer);
      this.inFlight.delete(id);
      throw new HttpError(503, "设备的待处理请求已满，请稍后重试");
    }
  }

  private abortDelivery(node: RelayNode, id: string): void {
    const index = node.queue.findIndex(message => message.id === id);
    if (index >= 0) node.queue.splice(index, 1);
    else this.deliver(node, { type: "abort", id });
  }

  private async reply(id: string, req: IncomingMessage, res: ServerResponse, account: RelayDeviceAuth): Promise<void> {
    const entry = this.inFlight.get(id);
    if (!entry || entry.settled) {
      // Consume the body so the node's stream is not left half-read, then tell
      // it to stop: the phone is gone.
      await readBody(req).catch(() => Buffer.alloc(0));
      return json(res, { ok: false, error: "request is no longer pending" }, 410);
    }
    const node = this.nodes.get(entry.nodeId);
    if (!node || node.accountId !== account.id || node.credentialId !== account.credentialId
      || req.headers["x-luban-node-id"] !== node.id) {
      // Reject the sender, not the phone request that is still waiting for its node.
      req.resume();
      throw new HttpError(403, "wrong device");
    }
    const target = entry.response;
    const decoder = createFrameDecoder();
    let headSent = false;
    let finished = false;

    const settle = (end: boolean): void => {
      if (finished) return;
      finished = true;
      if (entry.headTimer) clearTimeout(entry.headTimer);
      entry.settled = true;
      this.inFlight.delete(id);
      if (end && !target.writableEnded) target.end();
    };

    try {
      for await (const chunk of req) {
        for (const frame of decoder(Buffer.from(chunk))) {
          if (finished || entry.settled) break;
          // Inner status, headers, errors and END are all authenticated by
          // the phone. The relay supplies only a fixed transport header.
          if (frame.type === FRAME_END && headSent && !frame.payload.length) {
            settle(true);
            continue;
          }
          if (req.headers["content-type"] !== BOX_TYPE || frame.type !== FRAME_CHUNK
            || !/^[\w-]{23,}\n$/u.test(frame.payload.toString("utf8"))) throw new Error("invalid encrypted reply");
          if (!headSent) {
            if (entry.headTimer) clearTimeout(entry.headTimer);
            target.writeHead(200, { "content-type": BOX_TYPE, "x-accel-buffering": "no", "cache-control": "no-store" });
            target.socket?.setNoDelay(true);
            headSent = true;
          }
          target.write(frame.payload);
        }
      }
    } catch { /* Never reflect diagnostics or a plaintext response from a node. */ }
    if (!finished && !entry.settled) {
      if (!target.headersSent) json(target, { ok: false, error: "无效的加密响应" }, 502);
      settle(true); // EOF without an authenticated END is a client-side failure.
    }
    json(res, { ok: true });
  }

  /** Exposed for tests and for `luban relay --status`. */
  nodeIds(): string[] {
    return [...this.nodes.keys()];
  }

  inFlightCount(): number {
    return this.inFlight.size;
  }
}
