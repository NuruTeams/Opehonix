import http from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { root, dataDir, ports as defaultPorts } from "./config/paths.js";
import { user, guild, token } from "./config/seed.js";
import { createStore } from "./storage/store.js";
import { createBilling } from "./storage/billing.js";
import { createScheduled } from "./storage/scheduled.js";
import { createIdentity } from "./storage/identity.js";
import { createVoice } from "./voice/service.js";
import { createHttpHandler } from "./http/handler.js";
import { bindGateway } from "./gateway/connection.js";
import { json } from "./http/response.js";

export async function startServers(ports = defaultPorts, options = {}) {
  const clients = new Set();
  const emit = (event, data) => {
    for (const client of clients) {
      if (!core.accounts.audience(event, data, client.userId)) continue;
      const { _audience, _members, ...payload } = data;
      let view = payload;
      if (
        event.startsWith("CHANNEL_") &&
        !payload.guild_id &&
        payload.recipients
      )
        view = core.accounts.viewChannel(payload, client.userId);
      if (["GUILD_CREATE", "GUILD_UPDATE"].includes(event) && payload.channels)
        view = core.accounts.viewGuild(payload, client.userId);
      if (["MESSAGE_CREATE", "MESSAGE_UPDATE"].includes(event))
        view = core.viewMessage(payload, client.userId);
      client.dispatch(event, view);
    }
  };
  const core = createStore(
    options.dataDir ?? dataDir,
    { user, guild, token },
    emit,
  );
  if (core.error) return { error: new Error(core.error), servers: [] };
  core.billing = createBilling(core, options.billing);
  core.identity = createIdentity(core);
  core.billing.sync(false);
  const servers = [];
  core.voice = await createVoice(core, {
    port: options.voice?.port ?? (ports.includes(3004) ? 3006 : 0),
    endpoint: () =>
      `ws://127.0.0.1:${servers.find((server) => server.address()?.port === 3004)?.address().port ?? servers[0]?.address().port}/voice`,
  });
  if (core.voice.error) return { error: core.voice.error, servers: [] };
  core.accounts.voiceStates = (guildId) => core.voice.states(guildId);
  core.scheduled = createScheduled(core, options.scheduled);
  if (options.importHistory) core.importMessages(options.importHistory);
  if (
    !options.dataDir &&
    !existsSync(join(root, "reports", "history-imported"))
  ) {
    const history = join(root, "reports", "pre-core-messages.json");
    if (existsSync(history)) {
      const data = JSON.parse(
        readFileSync(history, "utf8").replace(/^\uFEFF/, ""),
      );
      core.importMessages(Array.isArray(data) ? data : [data]);
      writeFileSync(join(root, "reports", "history-imported"), "done");
    }
  }
  const handleRequest = createHttpHandler(core);
  const sessionId = randomUUID();
  const billingTimer = setInterval(() => {
    core.billing.sync();
    core.scheduled.tick();
  }, 1000);
  billingTimer.unref();
  const sockets = [];
  for (const port of ports) {
    const server = http.createServer((request, response) => {
      handleRequest(request, response).then(undefined, () => {
        if (!response.headersSent)
          json(response, 400, { message: "Invalid request" });
      });
    });
    const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });
    bindGateway(wss, port, core, clients, sessionId);
    const result = await new Promise((resolve) => {
      server.once("error", (error) => resolve({ error }));
      server.listen(port, "127.0.0.1", () => resolve({ port }));
    });
    if (result.error) {
      clearInterval(billingTimer);
      await core.voice.close();
      for (const open of servers)
        await new Promise((resolve) => open.close(resolve));
      return { error: result.error, servers: [] };
    }
    servers.push(server);
    sockets.push(wss);
  }
  const close = async () => {
    clearInterval(billingTimer);
    await core.voice.close();
    for (const wss of sockets)
      for (const client of wss.clients) client.terminate();
    for (const server of servers)
      await new Promise((resolve) => server.close(resolve));
  };
  return { servers, core, close, error: null };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await startServers();
  if (result.error) {
    process.stderr.write(`Phoenix Local: ${result.error.message}\n`);
    process.exitCode = 1;
  } else {
    writeFileSync(join(root, "reports", "server.pid"), String(process.pid));
    process.stdout.write(
      "Phoenix Local: HTTP 127.0.0.1:80, Gateway 127.0.0.1:3004\n",
    );
  }
}
