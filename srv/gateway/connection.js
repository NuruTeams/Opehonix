import { createDeflate, constants } from "node:zlib";
import { WebSocket } from "ws";
import { token } from "../config/seed.js";
import { record } from "../storage/journal.js";
import { ready } from "./ready.js";
import { handleGatewayActions } from "./actions.js";

export function bindGateway(wss, port, core, clients, sessionId) {
  wss.on("connection", (socket, request) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/voice") {
      core.voice.connect(socket);
      return;
    }
    record({
      transport: "gateway",
      path: url.pathname,
      encoding: url.searchParams.get("encoding"),
      compression: url.searchParams.get("compress"),
    });
    if (port === 3101) {
      socket.close(1000, "Use the local email login");
      return;
    }
    let sequence = 0;
    let authenticated = false;
    let userId = null;
    const compressed = url.searchParams.get("compress") === "zlib-stream";
    const deflater = compressed ? createDeflate() : null;
    if (deflater)
      deflater.on("data", (data) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(data);
      });
    function sendPacket(packet) {
      if (socket.readyState !== WebSocket.OPEN) return;
      const text = JSON.stringify(packet);
      if (deflater) {
        deflater.write(text);
        deflater.flush(constants.Z_SYNC_FLUSH);
      } else socket.send(text);
    }
    const client = {
      sessionId,
      dispatch(event, data) {
        sendPacket({ op: 0, t: event, s: ++sequence, d: data });
      },
    };
    sendPacket({ op: 10, d: { heartbeat_interval: 30000 } });
    socket.on("message", (data) => {
      Promise.resolve()
        .then(() => {
          const text = data.toString();
          if (!text.startsWith("{")) return;
          const packet = JSON.parse(text);
          record({ transport: "gateway", opcode: packet.op });
          if (packet.op === 1 || packet.op === 40)
            sendPacket({ op: 11, d: null });
          if (packet.op === 2) {
            if (!core.accounts.authenticate(packet.d?.token)) {
              socket.close(4004, "Authentication failed");
              return;
            }
            clients.add(client);
            authenticated = true;
            userId = core.accounts.authenticate(packet.d?.token);
            client.userId = userId;
            client.sessionId = `${sessionId}-${userId}`;
            client.dispatch(
              "READY",
              core.accounts.run(userId, () => ready(core, client.sessionId)),
            );
            client.dispatch("READY_SUPPLEMENTAL", {
              guilds: core.accounts
                .run(userId, () => core.state.guilds)
                .map((guild) => ({
                  id: guild.id,
                  voice_states: core.voice.states(guild.id),
                })),
              merged_members: core.accounts
                .run(userId, () => core.state.guilds)
                .map((guild) => guild.members),
              merged_presences: {
                friends: [],
                guilds: core.accounts
                  .run(userId, () => core.state.guilds)
                  .map(() => []),
              },
              lazy_private_channels: [],
            });
          }
          if (packet.op === 6) {
            if (
              packet.d?.session_id ===
                `${sessionId}-${core.accounts.authenticate(packet.d?.token)}` &&
              core.accounts.authenticate(packet.d?.token)
            ) {
              clients.add(client);
              authenticated = true;
              userId = core.accounts.authenticate(packet.d?.token);
              client.userId = userId;
              client.dispatch("RESUMED", {});
            } else sendPacket({ op: 9, d: false });
          }
          if (authenticated)
            core.accounts.run(userId, () =>
              handleGatewayActions(packet, client, core),
            );
        })
        .then(undefined, () => socket.close(1007, "Invalid JSON"));
    });
    socket.on("error", (error) =>
      record({ transport: "gateway", error: error.message }),
    );
    socket.on("close", (code, reason) => {
      if (userId) core.voice.leave(userId, client);
      clients.delete(client);
      record({ transport: "gateway", closed: true, code });
      if (deflater) deflater.close();
    });
  });
}
