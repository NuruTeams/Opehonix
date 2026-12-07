import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { startServers } from "../index.js";
import { token } from "../config/seed.js";
import { permissions } from "../config/permissions.js";

async function lab(t) {
  const directory = mkdtempSync(join(tmpdir(), "phoenix-compatibility-"));
  let time = Date.now();
  let server = await startServers([0], {
    dataDir: directory,
    scheduled: { now: () => time },
  });
  t.after(() => server.close());
  const base = () => `http://127.0.0.1:${server.servers[0].address().port}`;
  async function request(
    path,
    method = "GET",
    body,
    status = 200,
    auth = token,
  ) {
    const response = await fetch(base() + path, {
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
  return {
    request,
    directory,
    api: (path, ...args) => request("/api/v9" + path, ...args),
    now: () => time,
    tick: (duration) => {
      time += duration;
      server.core.scheduled.tick();
    },
    async restart() {
      await server.close();
      server = await startServers([0], {
        dataDir: directory,
        scheduled: { now: () => time },
      });
    },
  };
}

test("payment page Next and metadata tokenization never transmit or persist PAN/CVC", async (t) => {
  const { request, api, directory } = await lab(t);
  const elements = Object.fromEntries(
    ["card", "status", "number", "expiry", "cvc", "name", "submit"].map(
      (id) => [
        id,
        {
          value: "",
          disabled: false,
          textContent: "",
          handlers: {},
          addEventListener(event, handler) {
            this.handlers[event] = handler;
          },
        },
      ],
    ),
  );
  elements.number.value = "4242 4242 4242 9876";
  elements.expiry.value = "12/99";
  elements.cvc.value = "731";
  elements.name.value = "Local Holder";
  const sent = [];
  const fetched = [];
  const window = {
    ipc: { postMessage: (value) => sent.push(JSON.parse(value)) },
    chrome: {
      webview: {
        addEventListener: (event, handler) => {
          window.receive = handler;
        },
      },
    },
    addEventListener() {},
  };
  runInNewContext(
    readFileSync(new URL("../http/payment-entry.js", import.meta.url), "utf8"),
    {
      window,
      document: { getElementById: (id) => elements[id] },
      location: { origin: "http://127.0.0.1" },
      setTimeout() {},
      fetch: async (path, options) => {
        fetched.push({ path, body: JSON.parse(options.body) });
        const data = await request(
          path,
          options.method,
          JSON.parse(options.body),
        );
        return { ok: true, json: async () => data };
      },
    },
  );
  assert.equal(sent[0].kind, "hello");
  window.receive({ data: { method: "init", arg: {} } });
  assert.ok(
    sent.some(
      (message) => message.kind === "complete" && message.value === true,
    ),
  );
  window.receive({ data: { method: "next" } });
  for (
    let attempt = 0;
    attempt < 100 && !sent.some((message) => message.kind === "confirmed");
    attempt++
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  const confirmed = sent.find((message) => message.kind === "confirmed");
  assert.ok(confirmed?.paymentMethod.startsWith("pm_local_"));
  assert.equal(confirmed.status, "succeeded");
  assert.equal(elements.number.value, "");
  assert.equal(elements.cvc.value, "");
  assert.ok(!JSON.stringify(fetched).includes("4242424242429876"));
  assert.ok(!JSON.stringify(fetched).includes("731"));
  const source = await api("/users/@me/billing/payment-sources", "POST", {
    token: confirmed.paymentMethod,
  });
  assert.equal(source.last_4, "9876");
  assert.equal(source.expires_year, 2099);
  const replay = await api("/users/@me/billing/payment-sources", "POST", {
    token: confirmed.paymentMethod,
  });
  assert.equal(replay.id, source.id);
  await request(
    "/desktop-payment-entry/tokenize",
    "POST",
    { card_number: "4242424242424242", cvc: "731" },
    400,
  );
  const stored = readFileSync(join(directory, "state.json"), "utf8");
  assert.ok(!stored.includes("4242424242429876"));
  assert.ok(!stored.includes('"cvc"'));
});

test("profiles, notes, scheduled delivery, saved messages and local handoff persist", async (t) => {
  const local = await lab(t);
  const { api, now, tick, restart } = local;
  const guild = (await api("/users/@me/guilds"))[0];
  const channel = guild.channels[0];
  await api("/users/@me/profile", "PATCH", {
    bio: "Сохранённое описание",
    pronouns: "they/them",
  });
  await api(
    "/users/@me/notes/100000000000000001",
    "PUT",
    { note: "Моя заметка" },
    204,
  );
  const scheduled = await api("/users/@me/scheduled-messages", "POST", {
    channel_id: channel.id,
    send_at_timestamp: (now() + 3000) / 1000,
    create_args: { content: "Scheduled hello" },
  });
  await restart();
  assert.equal(
    (await api("/users/@me/profile")).user_profile.bio,
    "Сохранённое описание",
  );
  assert.equal(
    (await api("/users/@me/notes/100000000000000001")).note,
    "Моя заметка",
  );
  tick(3001);
  tick(3001);
  assert.equal((await api("/users/@me/scheduled-messages")).length, 0);
  const messages = await api(`/channels/${channel.id}/messages`);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, "Scheduled hello");
  await api(`/users/@me/saved-messages/${messages[0].id}`, "PUT", {
    channel_id: channel.id,
  });
  assert.equal(
    (await api("/users/@me/saved-messages")).saved_messages.length,
    1,
  );
  const handoff = await api("/auth/handoff", "POST", {});
  assert.equal(
    (await api("/auth/handoff/exchange", "POST", { key: handoff.key })).user_id,
    "100000000000000001",
  );
  await api("/auth/handoff/exchange", "POST", { key: handoff.key }, 400);
  assert.ok(scheduled.id);
});

test("channel permissions hide messages and search; reactions are per account; member leave and ban", async (t) => {
  const { api } = await lab(t);
  const other = await api("/auth/register", "POST", {
    email: "member@example.invalid",
    username: "member",
    password: "local-test",
  });
  const guild = (await api("/users/@me/guilds"))[0];
  const channel = guild.channels[0];
  const invite = await api(`/channels/${channel.id}/invites`, "POST", {
    max_age: 0,
  });
  await api(`/invites/${invite.code}`, "POST", {}, 200, other.token);
  const message = await api(`/channels/${channel.id}/messages`, "POST", {
    content: "Private test",
  });
  await api(
    `/channels/${channel.id}/messages/${message.id}/reactions/${encodeURIComponent("👍")}/@me`,
    "PUT",
    undefined,
    204,
  );
  assert.equal(
    (
      await api(
        `/channels/${channel.id}/messages`,
        "GET",
        undefined,
        200,
        other.token,
      )
    )[0].reactions[0].me,
    false,
  );
  await api(
    `/channels/${channel.id}/messages/${message.id}/reactions/${encodeURIComponent("👍")}/@me`,
    "PUT",
    undefined,
    204,
    other.token,
  );
  const reacted = (await api(`/channels/${channel.id}/messages`))[0];
  assert.equal(reacted.reactions[0].count, 2);
  assert.ok(reacted.reactions[0].me);
  assert.ok(!("user_ids" in reacted.reactions[0]));
  await api(
    `/channels/${channel.id}/messages/${message.id}`,
    "PATCH",
    { content: "hijacked" },
    403,
    other.token,
  );
  await api(
    `/channels/${channel.id}/permissions/${guild.id}`,
    "PUT",
    { type: 0, deny: permissions.VIEW_CHANNEL.toString(), allow: "0" },
    204,
  );
  await api(
    `/channels/${channel.id}/messages`,
    "GET",
    undefined,
    404,
    other.token,
  );
  assert.equal(
    (
      await api(
        `/guilds/${guild.id}/messages/search?content=Private`,
        "GET",
        undefined,
        200,
        other.token,
      )
    ).total_results,
    0,
  );
  assert.equal(
    (await api(`/guilds/${guild.id}`, "GET", undefined, 200, other.token))
      .channels.length,
    0,
  );
  await api(
    `/users/@me/guilds/${guild.id}`,
    "DELETE",
    undefined,
    204,
    other.token,
  );
  await api(`/guilds/${guild.id}`, "GET", undefined, 404, other.token);
  await api(
    `/guilds/${guild.id}/bans/${other.user_id}`,
    "PUT",
    { reason: "Test ban" },
    204,
  );
  await api(`/invites/${invite.code}`, "POST", {}, 404, other.token);
  await api(
    `/guilds/${guild.id}/bans/${other.user_id}`,
    "DELETE",
    undefined,
    204,
  );
  await api(`/invites/${invite.code}`, "POST", {}, 200, other.token);
});

test("guild events, subscriptions, profiles and emoji metadata have persistent lifecycles", async (t) => {
  const { api, restart } = await lab(t);
  const guild = (await api("/users/@me/guilds"))[0];
  const event = await api(`/guilds/${guild.id}/scheduled-events`, "POST", {
    name: "Local event",
    entity_type: 3,
    entity_metadata: { location: "Local lab" },
    scheduled_start_time: new Date(Date.now() + 3600000).toISOString(),
    scheduled_end_time: new Date(Date.now() + 7200000).toISOString(),
  });
  await api(
    `/guilds/${guild.id}/scheduled-events/${event.id}/users/100000000000000001`,
    "PUT",
    undefined,
    204,
  );
  await api(`/guilds/${guild.id}/profile`, "PATCH", {
    description: "Local profile",
  });
  const emoji = await api(`/guilds/${guild.id}/emojis`, "POST", {
    name: "local_emoji",
  });
  await restart();
  assert.equal(
    (await api(`/guilds/${guild.id}/scheduled-events/${event.id}`)).user_count,
    1,
  );
  assert.equal(
    (await api(`/guilds/${guild.id}/profile`)).guild_profile.description,
    "Local profile",
  );
  assert.equal((await api(`/guilds/${guild.id}/emojis`))[0].id, emoji.id);
  await api(
    `/guilds/${guild.id}/scheduled-events/${event.id}`,
    "DELETE",
    undefined,
    204,
  );
  await api(`/guilds/${guild.id}/emojis/${emoji.id}`, "DELETE", undefined, 204);
});
