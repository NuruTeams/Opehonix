import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { startServers } from "../index.js";
import { token } from "../config/seed.js";
import { plans, applicationId } from "../config/catalog.js";
import { BOOST_COOLDOWN } from "../storage/billing.js";

const nitro = plans.find(
  (plan) => plan.premium_type === 2 && plan.interval === 1,
);
const basic = plans.find((plan) => plan.premium_type === 3);
const boost = plans.find((plan) => plan.boosts);

async function lab(t) {
  const directory = mkdtempSync(join(tmpdir(), "phoenix-nitro-"));
  let time = Date.UTC(2026, 0, 31, 12);
  let server = await startServers([0], {
    dataDir: directory,
    billing: { now: () => time },
  });
  t.after(() => server.close());
  const sockets = [];
  t.after(() => sockets.forEach((socket) => socket.terminate()));
  const base = () => `http://127.0.0.1:${server.servers[0].address().port}`;
  async function request(
    path,
    method = "GET",
    body,
    expected = 200,
    auth = token,
  ) {
    const response = await fetch(base() + "/api/v9" + path, {
      method,
      headers: { authorization: auth, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = response.status === 204 ? null : await response.json();
    assert.equal(
      response.status,
      expected,
      `${method} ${path}: ${JSON.stringify(result)}`,
    );
    return result;
  }
  async function connect(auth = token) {
    const socket = new WebSocket(base().replace("http:", "ws:"));
    sockets.push(socket);
    const events = [];
    socket.on("message", (bytes) => events.push(JSON.parse(bytes.toString())));
    await once(socket, "open");
    socket.send(JSON.stringify({ op: 2, d: { token: auth } }));
    while (!events.some((event) => event.t === "READY"))
      await once(socket, "message");
    return { socket, events };
  }
  return {
    request,
    connect,
    advance: (duration) => {
      time += duration;
    },
    expire: (subscription) => {
      time = Date.parse(subscription.current_period_end);
    },
    async restart() {
      await server.close();
      server = await startServers([0], {
        dataDir: directory,
        billing: { now: () => time },
      });
    },
  };
}

test("Phoenix SKU contracts, multi-item invoice, quantity validation and calendar dates", async (t) => {
  const { request } = await lab(t);
  for (const sku of [
    "521846918637420545",
    "521847234246082599",
    "978380684370378762",
    "590663762298667008",
  ]) {
    const result = await request(
      `/store/published-listings/skus/${sku}/subscription-plans`,
    );
    assert.ok(result.length);
    assert.ok(result.every((plan) => plan.sku_id === sku));
  }
  const invoice = await request(
    "/users/@me/billing/subscriptions/preview",
    "POST",
    {
      items: [{ plan_id: nitro.id }, { plan_id: boost.id, quantity: 3 }],
    },
  );
  assert.equal(invoice.total, 999 + 349 * 3);
  assert.equal(invoice.invoice_items[1].quantity, 3);
  assert.equal(invoice.subscription_period_end, "2026-02-28T12:00:00.000Z");
  for (const items of [
    [],
    [{ plan_id: nitro.id, quantity: 2 }],
    [{ plan_id: boost.id, quantity: 0 }],
    [{ plan_id: boost.id }, { plan_id: boost.id }],
    [{ plan_id: "1" }],
  ])
    await request("/users/@me/billing/checkout", "POST", { items }, 400);
  assert.equal((await request("/users/@me/billing/subscriptions")).length, 0);
});

test("Nitro + 12 boosts, private Gateway updates, idempotency, atomic assignment and refund", async (t) => {
  const local = await lab(t);
  const { request } = local;
  const stranger = await request("/auth/register", "POST", {
    email: "boost-outsider@example.invalid",
    username: "boost-outsider",
    password: "local-test",
  });
  const owner = await local.connect();
  const outsider = await local.connect(stranger.token);
  const purchase = await request("/users/@me/billing/checkout", "POST", {
    items: [{ plan_id: nitro.id }, { plan_id: boost.id, quantity: 12 }],
    idempotency_key: "__proto__",
  });
  const replay = await request("/users/@me/billing/checkout", "POST", {
    items: [{ plan_id: nitro.id }, { plan_id: boost.id, quantity: 12 }],
    idempotency_key: "__proto__",
  });
  assert.equal(replay.id, purchase.id);
  await request(
    "/users/@me/billing/checkout",
    "POST",
    {
      items: [{ plan_id: boost.id }],
      idempotency_key: "__proto__",
    },
    400,
  );
  const slots = await request("/users/@me/guilds/premium/subscription-slots");
  assert.equal(slots.length, 14);
  const guild = (await request("/users/@me/guilds"))[0];
  await request(
    `/guilds/${guild.id}/premium/subscriptions`,
    "PUT",
    { slot_ids: [slots[0].id, slots[0].id] },
    400,
  );
  assert.equal(
    (await request(`/guilds/${guild.id}`)).premium_subscription_count,
    0,
  );
  await request(`/guilds/${guild.id}/premium/subscriptions`, "PUT", {
    user_premium_guild_subscription_slot_ids: slots.map((slot) => slot.id),
  });
  const boosted = await request(`/guilds/${guild.id}`);
  assert.equal(boosted.premium_tier, 3);
  assert.equal(boosted.premium_subscription_count, 14);
  assert.ok(boosted.members[0].premium_since);
  assert.equal(
    (await request(`/users/@me/applications/${applicationId}/entitlements`))
      .length,
    2,
  );
  assert.deepEqual(await request("/users/@me/applications/1/entitlements"), []);
  await request(`/users/@me/billing/subscriptions/${purchase.id}`, "DELETE");
  assert.equal((await request("/users/@me")).premium_type, 2);
  await request(`/users/@me/billing/subscriptions/${purchase.id}`, "PATCH", {
    cancel_at_period_end: false,
  });
  assert.equal(
    (await request("/users/@me/billing/subscriptions"))[0].canceled_at,
    null,
  );
  await request(
    `/users/@me/billing/payments/${purchase.payment.id}/refund`,
    "GET",
    undefined,
    400,
  );
  assert.equal((await request("/users/@me")).premium_type, 2);
  await request(
    `/users/@me/billing/payments/${purchase.payment.id}/refund`,
    "POST",
    {},
  );
  assert.equal((await request("/users/@me")).premium_type, 0);
  assert.equal(
    (await request(`/guilds/${guild.id}`)).premium_subscription_count,
    0,
  );
  assert.equal(
    (await request(`/guilds/${guild.id}`)).members[0].premium_since,
    null,
  );
  assert.deepEqual(await request("/users/@me/entitlements"), []);
  assert.equal(
    (
      await request(
        "/users/@me/guilds/premium/subscriptions?include_ended=true",
      )
    ).length,
    14,
  );
  await request(
    `/users/@me/guilds/premium/subscription-slots/${slots[0].id}/uncancel`,
    "POST",
    {},
    400,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    owner.events.filter(
      (event) => event.t === "USER_PREMIUM_GUILD_SUBSCRIPTION_SLOT_CREATE",
    ).length,
    14,
  );
  assert.ok(owner.events.some((event) => event.t === "PAYMENT_UPDATE"));
  assert.ok(
    owner.events.some((event) => event.t === "USER_SUBSCRIPTIONS_UPDATE"),
  );
  assert.ok(
    !outsider.events.some((event) =>
      /SLOT|PAYMENT|SUBSCRIPTIONS/.test(event.t),
    ),
  );
  await local.restart();
  assert.equal((await request("/users/@me")).premium_type, 0);
  assert.equal((await request(`/guilds/${guild.id}`)).premium_tier, 0);
  const afterRestart = await request("/users/@me/billing/checkout", "POST", {
    items: [{ plan_id: nitro.id }, { plan_id: boost.id, quantity: 12 }],
    idempotency_key: "__proto__",
  });
  assert.equal(afterRestart.id, purchase.id);
  assert.equal((await request("/users/@me/billing/payments")).length, 1);
});

test("boost transfer cooldown, guild scoping, pause and scheduled slot cancellation", async (t) => {
  const { request, advance } = await lab(t);
  await request("/users/@me/billing/checkout", "POST", { plan_id: nitro.id });
  const [slot] = await request("/users/@me/guilds/premium/subscription-slots");
  const first = (await request("/users/@me/guilds"))[0];
  const second = await request("/guilds", "POST", {
    name: "Transfer destination",
  });
  const [assignment] = await request(
    `/guilds/${first.id}/premium/subscriptions`,
    "PUT",
    { slot_ids: [slot.id] },
  );
  await request(
    `/guilds/${second.id}/premium/subscriptions/${assignment.id}`,
    "DELETE",
    undefined,
    400,
  );
  assert.equal(
    (await request(`/guilds/${first.id}`)).premium_subscription_count,
    1,
  );
  await request(
    `/users/@me/guilds/premium/subscription-slots/${slot.id}/cancel`,
    "POST",
    {},
  );
  assert.equal(
    (await request(`/guilds/${first.id}`)).premium_subscription_count,
    1,
  );
  await request(
    `/users/@me/guilds/premium/subscription-slots/${slot.id}/uncancel`,
    "POST",
    {},
  );
  await request(
    `/guilds/${first.id}/premium/subscriptions/${assignment.id}`,
    "PATCH",
    { paused: true },
  );
  assert.equal(
    (await request(`/guilds/${first.id}`)).premium_subscription_count,
    0,
  );
  await request(
    `/guilds/${first.id}/premium/subscriptions/${assignment.id}`,
    "PATCH",
    { paused: false },
  );
  await request(
    `/guilds/${first.id}/premium/subscriptions/${assignment.id}`,
    "DELETE",
    undefined,
    204,
  );
  await request(
    `/guilds/${second.id}/premium/subscriptions`,
    "PUT",
    { slot_ids: [slot.id] },
    400,
  );
  advance(BOOST_COOLDOWN);
  await request(`/guilds/${second.id}/premium/subscriptions`, "PUT", {
    slot_ids: [slot.id],
  });
  assert.equal(
    (await request(`/guilds/${first.id}`)).premium_subscription_count,
    0,
  );
  assert.equal(
    (await request(`/guilds/${second.id}`)).premium_subscription_count,
    1,
  );
});

test("Basic upgrade, extra boost quantity changes and automatic expiration survive restart", async (t) => {
  const { request, expire, restart } = await lab(t);
  const purchase = await request("/users/@me/billing/checkout", "POST", {
    plan_id: basic.id,
  });
  assert.equal((await request("/users/@me")).premium_type, 3);
  assert.equal(
    (await request("/users/@me/guilds/premium/subscription-slots")).length,
    0,
  );
  const changed = await request(
    `/users/@me/billing/subscriptions/${purchase.id}`,
    "PATCH",
    {
      items: [{ plan_id: nitro.id }, { plan_id: boost.id, quantity: 2 }],
    },
  );
  const slots = await request("/users/@me/guilds/premium/subscription-slots");
  assert.equal(slots.filter((slot) => !slot.expired).length, 4);
  const payments = (await request("/users/@me/billing/payments")).length;
  await request(`/users/@me/billing/subscriptions/${purchase.id}`, "PATCH", {
    items: [{ plan_id: nitro.id }, { plan_id: boost.id, quantity: 2 }],
  });
  assert.equal((await request("/users/@me/billing/payments")).length, payments);
  const guild = (await request("/users/@me/guilds"))[0];
  await request(`/guilds/${guild.id}/premium/subscriptions`, "PUT", {
    slot_ids: slots.slice(0, 2).map((slot) => slot.id),
  });
  await request(`/users/@me/billing/subscriptions/${purchase.id}`, "PATCH", {
    items: [{ plan_id: nitro.id }],
  });
  assert.equal(
    (await request(`/guilds/${guild.id}`)).premium_subscription_count,
    2,
  );
  expire(changed);
  assert.equal((await request("/users/@me")).premium_type, 0);
  assert.equal((await request(`/guilds/${guild.id}`)).premium_tier, 0);
  await request(
    `/users/@me/billing/subscriptions/${purchase.id}`,
    "PATCH",
    { cancel_at_period_end: false },
    400,
  );
  await restart();
  assert.equal((await request("/users/@me")).premium_type, 0);
  assert.equal(
    (await request("/users/@me/billing/subscriptions"))[0].status,
    3,
  );
});
