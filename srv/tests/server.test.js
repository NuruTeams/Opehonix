import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { startServers } from "../index.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("HTTP login, Gateway READY, QoS heartbeat, message dispatch, malformed input", async () => {
  const result = await startServers([0], {
    dataDir: mkdtempSync(join(tmpdir(), "phoenix-test-")),
  });
  assert.equal(result.error, null);
  const server = result.servers[0];
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const auth = await fetch(`${base}/api/v9/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      login: "local@example.invalid",
      password: "local-test",
    }),
  });
  assert.equal(auth.status, 200);
  const credentials = await auth.json();
  assert.equal(credentials.token, "phoenix-local-test-token");

  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/?encoding=json&compress=zstd-stream`,
  );
  const received = [];
  socket.on("message", (bytes) => received.push(JSON.parse(bytes.toString())));
  await once(socket, "open");
  socket.send(JSON.stringify({ op: 2, d: { token: credentials.token } }));
  while (!received.some((packet) => packet.t === "READY_SUPPLEMENTAL"))
    await once(socket, "message");
  const ready = received.find((packet) => packet.t === "READY");
  assert.equal(ready.d.user.username, "local_user");
  assert.equal(ready.d.guilds[0].channels[0].name, "general");

  socket.send(JSON.stringify({ op: 40, d: { seq: ready.s } }));
  while (!received.some((packet) => packet.op === 11))
    await once(socket, "message");
  const channelId = ready.d.guilds[0].channels[0].id;
  const posted = await fetch(`${base}/api/v9/channels/${channelId}/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: credentials.token,
    },
    body: JSON.stringify({ content: "Local test message", nonce: "test-1" }),
  });
  assert.equal(posted.status, 200);
  while (!received.some((packet) => packet.t === "MESSAGE_CREATE"))
    await once(socket, "message");
  assert.equal(
    received.find((packet) => packet.t === "MESSAGE_CREATE").d.content,
    "Local test message",
  );
  const history = await (
    await fetch(`${base}/api/v9/channels/${channelId}/messages`, {
      headers: { authorization: credentials.token },
    })
  ).json();
  assert.equal(history[0].content, "Local test message");

  const malformed = await fetch(`${base}/api/v9/auth/login`, {
    method: "POST",
    body: "{broken",
  });
  assert.equal(malformed.status, 400);
  socket.send("{broken");
  const [closeCode] = await once(socket, "close");
  assert.equal(closeCode, 1007);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  await result.close();
});
