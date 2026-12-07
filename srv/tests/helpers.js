import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { startServers } from "../index.js";
import { token } from "../config/seed.js";

export async function lab(t) {
  const directory = mkdtempSync(join(tmpdir(), "phoenix-features-"));
  let server = await startServers([0], { dataDir: directory });
  assert.equal(server.error, null);
  t.after(() => server.close());
  const base = () => `http://127.0.0.1:${server.servers[0].address().port}`;
  async function api(path, method = "GET", body, status = 200, auth = token) {
    const response = await fetch(base() + "/api/v9" + path, {
      method,
      headers: { authorization: auth, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = response.status === 204 ? null : await response.json();
    assert.equal(
      response.status,
      status,
      `${method} ${path}: ${JSON.stringify(data)}`,
    );
    return data;
  }
  async function connect(auth = token, url = base().replace("http:", "ws:")) {
    const socket = new WebSocket(url);
    t.after(() => socket.terminate());
    const packets = [];
    const waiting = new Set();
    socket.on("message", (bytes) => {
      const packet = JSON.parse(bytes.toString());
      packets.push(packet);
      for (const waiter of waiting)
        if (waiter.predicate(packet)) waiter.resolve(packet);
    });
    const wait = (predicate) => {
      const existing = packets.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(waiter);
          reject(new Error("Gateway packet timeout"));
        }, 2000);
        const waiter = {
          predicate,
          resolve: (packet) => {
            clearTimeout(timer);
            waiting.delete(waiter);
            resolve(packet);
          },
        };
        waiting.add(waiter);
      });
    };
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    if (!url.endsWith("/voice")) {
      socket.send(JSON.stringify({ op: 2, d: { token: auth } }));
      await wait((packet) => packet.t === "READY");
    }
    return {
      socket,
      packets,
      wait,
      send: (op, data) => socket.send(JSON.stringify({ op, d: data })),
    };
  }
  return {
    api,
    connect,
    directory,
    core: () => server.core,
    restart: async () => {
      await server.close();
      server = await startServers([0], { dataDir: directory });
    },
  };
}
