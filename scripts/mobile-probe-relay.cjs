// Two Chromium probes share the actual built relay, tunnel and pairing flow.
// Only the workspaces behind the loopback Web servers are scripted.
const http = require("node:http");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { setTimeout: sleep } = require("node:timers/promises");

module.exports = async function mobileRelay(home, win, machines, respond) {
  const { LubanRelayServer } = await import("../dist/web/relay.js");
  const { RelayAccountStore, ACCOUNT_COOKIE } = await import("../dist/web/accounts.js");
  const { TunnelClient } = await import("../dist/web/tunnel.js");
  const { pairingFile } = await import("../dist/web/relay-pair.js");
  const accounts = new RelayAccountStore();
  const relay = new LubanRelayServer({ accounts, pollWaitMs: 1000 });
  const relayUrl = await relay.start();
  const password = randomBytes(18).toString("hex");
  const user = await accounts.register("probe@example.test", password);
  const { token } = await accounts.login(user.email, password);
  const browser = win.webContents.session;
  await browser.cookies.set({ url: relayUrl, name: ACCOUNT_COOKIE, value: token, httpOnly: true });
  const servers = [], tunnels = [], keys = new Map();
  for (const [index, instances] of machines.entries()) {
    const machine = `dev-${String(index + 1).repeat(16)}`;
    const deviceToken = await accounts.createDeviceToken(user.id);
    const dir = path.join(home, machine);
    keys.set(machine, pairingFile(dir, relayUrl, deviceToken).get().toString("base64url"));
    for (const [i, { node, name, workspace, projects }] of instances.entries()) {
      const server = http.createServer((req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/api/events") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(": ready\n\n");
          return;
        }
        const json = body => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
        respond({ node, url, method: req.method, json });
      });
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      servers.push(server);
      const tunnel = new TunnelClient({ home: dir, relayUrl, deviceToken, localPort: server.address().port,
        deviceId: `${machine}-${String(i + 1).repeat(16)}`, name, workspace, projects, version: "probe" });
      await tunnel.start();
      tunnels.push(tunnel);
    }
  }
  for (let i = 0; i < 100 && relay.nodeIds().length !== tunnels.length; i++) await sleep(50);
  if (relay.nodeIds().length !== tunnels.length) throw new Error("Missing probe tunnel");
  let polls = 0, sealed = 0, unexpected = false;
  browser.webRequest.onBeforeRequest(({ url, method }, done) => {
    const { pathname, search } = new URL(url);
    if (pathname === "/relay/nodes") polls++;
    if (pathname.startsWith("/api/") && pathname !== "/api/auth/me") {
      if (method === "POST" && pathname === "/api/e2ee" && /^\?node=[\w-]+&relay_account=[\w-]+$/.test(search)) sealed++;
      else unexpected = true;
    }
    done({ cancel: unexpected });
  });
  return {
    get polls() { return polls; },
    async pair(js, until) {
      await win.loadURL(`${relayUrl}/m/`);
      await until(`document.querySelectorAll('.m-device input[type=password]').length === ${keys.size}`);
      if (sealed || unexpected) throw new Error("Workspace traffic before pairing");
      let paired = 0;
      for (const [id, key] of keys) {
        await js(`(() => {
          const card = [...document.querySelectorAll('.m-device')].find(el => el.innerText.includes('${id}'));
          card.querySelector('input').value = '${key}';
          card.querySelector('button.primary').click();
        })()`);
        await until(`document.querySelectorAll('section.m-workspaces').length === ${++paired}`);
        if (await js(`JSON.stringify([localStorage, sessionStorage]).includes('${key}')`)) throw new Error("Pairing persisted in browser");
      }
    },
    async stop() {
      for (const tunnel of tunnels) tunnel.stop();
      for (const server of servers) { server.closeAllConnections(); server.close(); }
      await relay.stop();
      if (unexpected || !sealed) throw new Error("Unexpected workspace transport");
      console.log(`Pairing OK: ${keys.size} computers, ${sealed} sealed workspace calls`);
    },
  };
};
