import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { startServers } from "../index.js";
import { token } from "../config/seed.js";
import { plans } from "../config/catalog.js";

test(
  "accounts, reciprocal friends, private delivery, Nitro purchase and boost persistence",
  { timeout: 20000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "phoenix-accounts-"));
    let server = await startServers([0], { dataDir: directory });
    t.after(() => server.close());
    let base = `http://127.0.0.1:${server.servers[0].address().port}`;
    async function request(
      path,
      method = "GET",
      body,
      auth = token,
      status = 200,
    ) {
      const response = await fetch(base + "/api/v9" + path, {
        method,
        headers: { authorization: auth, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const result = response.status === 204 ? null : await response.json();
      assert.equal(
        response.status,
        status,
        `${method} ${path}: ${JSON.stringify(result)}`,
      );
      return result;
    }
    const a = await request("/auth/register", "POST", {
      email: "alice@example.invalid",
      username: "alice",
      password: "test-password",
    });
    const b = await request("/auth/register", "POST", {
      email: "bob@example.invalid",
      username: "bob",
      password: "test-password",
    });
    const stranger = await request("/auth/register", "POST", {
      email: "stranger@example.invalid",
      username: "stranger",
      password: "test-password",
    });
    await request(
      "/auth/login",
      "POST",
      { login: "alice@example.invalid", password: "wrong" },
      token,
      400,
    );
    const sockets = [];
    async function connect(auth) {
      const socket = new WebSocket(base.replace("http:", "ws:"));
      const events = [];
      socket.on("message", (bytes) =>
        events.push(JSON.parse(bytes.toString())),
      );
      await once(socket, "open");
      socket.send(JSON.stringify({ op: 2, d: { token: auth } }));
      while (!events.some((event) => event.t === "READY"))
        await once(socket, "message");
      sockets.push(socket);
      return { socket, events };
    }
    const alice = await connect(a.token),
      bob = await connect(b.token),
      outsider = await connect(stranger.token);
    await request(
      "/users/@me/relationships",
      "POST",
      { username: "bob" },
      a.token,
      204,
    );
    assert.equal(
      (await request("/users/@me/relationships", "GET", undefined, a.token))[0]
        .type,
      4,
    );
    assert.equal(
      (await request("/users/@me/relationships", "GET", undefined, b.token))[0]
        .type,
      3,
    );
    await request(
      `/users/@me/relationships/${a.user_id}`,
      "PUT",
      {},
      b.token,
      204,
    );
    assert.equal(
      (await request("/users/@me/relationships", "GET", undefined, a.token))[0]
        .type,
      1,
    );
    const dm = await request(
      "/users/@me/channels",
      "POST",
      { recipients: [b.user_id] },
      a.token,
    );
    const message = await request(
      `/channels/${dm.id}/messages`,
      "POST",
      { content: "Private hello", nonce: "dm-1" },
      a.token,
    );
    while (!bob.events.some((event) => event.t === "MESSAGE_CREATE"))
      await once(bob.socket, "message");
    assert.ok(alice.events.some((event) => event.t === "MESSAGE_CREATE"));
    assert.ok(!outsider.events.some((event) => event.t === "MESSAGE_CREATE"));
    assert.equal(message.author.id, a.user_id);
    assert.equal(
      (
        await request(`/channels/${dm.id}/messages`, "GET", undefined, b.token)
      )[0].content,
      "Private hello",
    );
    await request(
      `/channels/${dm.id}/messages`,
      "GET",
      undefined,
      stranger.token,
      404,
    );
    await request(
      `/channels/${dm.id}/messages/${message.id}`,
      "PATCH",
      { content: "hijack" },
      b.token,
      403,
    );
    await request(
      "/users/@me/settings",
      "PATCH",
      { theme: "midnight" },
      a.token,
    );
    assert.notEqual(
      (await request("/users/@me/settings", "GET", undefined, b.token)).theme,
      "midnight",
    );

    const guild = await request(
      "/guilds",
      "POST",
      { name: "Alice Guild" },
      a.token,
    );
    const invite = await request(
      `/channels/${guild.channels[0].id}/invites`,
      "POST",
      { max_age: 3600, max_uses: 1 },
      a.token,
    );
    await request(`/invites/${invite.code}`, "POST", {}, b.token);
    assert.equal(
      (await request("/users/@me/guilds", "GET", undefined, b.token))[0].id,
      guild.id,
    );
    await request(
      `/guilds/${guild.id}`,
      "PATCH",
      { name: "Hijack" },
      b.token,
      403,
    );
    assert.equal(
      (await request("/users/@me/guilds", "GET", undefined, stranger.token))
        .length,
      0,
    );
    const source = await request(
      "/users/@me/billing/payment-sources",
      "POST",
      { token: "local_test" },
      a.token,
    );
    const purchase = await request(
      "/users/@me/billing/subscriptions",
      "POST",
      {
        items: [{ plan_id: plans[0].id, quantity: 1 }],
        payment_source_id: source.id,
        idempotency_key: "buy-1",
      },
      a.token,
    );
    assert.equal(purchase.test_mode, true);
    const again = await request(
      "/users/@me/billing/subscriptions",
      "POST",
      { items: [{ plan_id: plans[0].id }], idempotency_key: "buy-1" },
      a.token,
    );
    assert.equal(again.id, purchase.id);
    assert.equal(
      (await request("/users/@me", "GET", undefined, a.token)).premium_type,
      2,
    );
    assert.equal(
      (await request("/users/@me", "GET", undefined, b.token)).premium_type,
      0,
    );
    const slots = await request(
      "/users/@me/guilds/premium/subscription-slots",
      "GET",
      undefined,
      a.token,
    );
    assert.equal(slots.length, 2);
    await request(
      `/guilds/${guild.id}/premium/subscriptions`,
      "PUT",
      {
        user_premium_guild_subscription_slot_ids: slots.map((slot) => slot.id),
      },
      a.token,
    );
    assert.equal(
      (await request(`/guilds/${guild.id}`, "GET", undefined, b.token))
        .premium_tier,
      1,
    );
    assert.equal(
      (await request("/users/@me/billing/payments", "GET", undefined, b.token))
        .length,
      0,
    );
    for (const socket of sockets) socket.close();
    await Promise.all(sockets.map((socket) => once(socket, "close")));
    await server.close();
    server = await startServers([0], { dataDir: directory });
    base = `http://127.0.0.1:${server.servers[0].address().port}`;
    const login = await request("/auth/login", "POST", {
      login: "alice@example.invalid",
      password: "test-password",
    });
    assert.equal(login.user_id, a.user_id);
    assert.equal(
      (await request("/users/@me", "GET", undefined, login.token)).premium_type,
      2,
    );
    assert.equal(
      (
        await request(
          "/users/@me/billing/payments",
          "GET",
          undefined,
          login.token,
        )
      ).length,
      1,
    );
    assert.equal(
      (
        await request(
          `/channels/${dm.id}/messages`,
          "GET",
          undefined,
          login.token,
        )
      ).length,
      1,
    );
    assert.equal(
      (await request(`/guilds/${guild.id}`, "GET", undefined, login.token))
        .premium_subscription_count,
      2,
    );
  },
);
