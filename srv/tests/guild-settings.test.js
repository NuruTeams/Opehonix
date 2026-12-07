import test from "node:test";
import assert from "node:assert/strict";
import { lab } from "./helpers.js";
import { plans } from "../config/catalog.js";

test(
  "guild settings validate atomically; native clan identity and forum tags persist",
  { timeout: 10000 },
  async (t) => {
    const { api, restart } = await lab(t);
    const guild = (await api("/users/@me/guilds"))[0];
    const voice = await api(`/guilds/${guild.id}/channels`, "POST", {
      name: "Voice",
      type: 2,
      bitrate: 96000,
      user_limit: 3,
    });
    await api(`/guilds/${guild.id}`, "PATCH", {
      name: "Configured",
      afk_channel_id: voice.id,
      afk_timeout: 900,
      preferred_locale: "ru",
      rules_channel_id: guild.channels[0].id,
      premium_progress_bar_enabled: true,
    });
    await api(
      `/guilds/${guild.id}`,
      "PATCH",
      { name: "Must not save", afk_channel_id: guild.channels[0].id },
      400,
    );
    assert.equal((await api(`/guilds/${guild.id}`)).name, "Configured");
    await api(`/guilds/${guild.id}`, "PATCH", {
      features: ["COMMUNITY"],
      public_updates_channel_id: guild.channels[0].id,
    });
    assert.ok(
      (await api(`/guilds/${guild.id}`)).features.includes("COMMUNITY"),
    );
    await api(
      `/guilds/${guild.id}/channels`,
      "POST",
      { name: "bad", type: 2, bitrate: 384000 },
      400,
    );
    await api(`/channels/${voice.id}`, "PATCH", { user_limit: -1 }, 400);
    const boost = plans.find((plan) => plan.boosts);
    await api("/users/@me/billing/subscriptions", "POST", {
      items: [{ plan_id: boost.id, quantity: 3 }],
    });
    const slots = await api("/users/@me/guilds/premium/subscription-slots");
    await api(`/guilds/${guild.id}/premium/subscriptions`, "PUT", {
      user_premium_guild_subscription_slot_ids: slots.map((slot) => slot.id),
    });
    await api(`/guilds/${guild.id}/powerups`, "POST", {
      sku_id: "100000000000009001",
    });
    await api(`/guilds/${guild.id}/profile`, "PATCH", {
      tag: "NRU",
      badge: 2,
      badge_color_primary: "5865f2",
    });
    const selected = await api("/users/@me/clan", "PUT", {
      identity_guild_id: guild.id,
      identity_enabled: true,
    });
    assert.equal(selected.primary_guild.tag, "NRU");
    await api(`/guilds/${guild.id}/profile`, "PATCH", { tag: "TOOLONG" }, 400);
    await api(`/guilds/${guild.id}/profile`, "PATCH", { tag: "PLAY" });
    assert.equal((await api("/users/@me")).primary_guild.tag, "PLAY");
    const forum = await api(`/guilds/${guild.id}/channels`, "POST", {
      name: "Forum",
      type: 15,
      available_tags: [{ name: "Help" }, { name: "News", moderated: true }],
    });
    assert.equal(new Set(forum.available_tags.map((tag) => tag.id)).size, 2);
    await api(
      `/channels/${forum.id}`,
      "PATCH",
      { available_tags: [{ name: "Help" }, { name: "help" }] },
      400,
    );
    await restart();
    const restored = await api(`/guilds/${guild.id}`);
    assert.equal(restored.afk_channel_id, voice.id);
    assert.equal(restored.preferred_locale, "ru");
    assert.ok(restored.features.includes("GUILD_TAGS"));
    assert.equal(
      (await api(`/channels/${forum.id}`)).available_tags[1].name,
      "News",
    );
    assert.equal((await api("/users/@me")).primary_guild.tag, "PLAY");
    await api(`/guilds/${guild.id}/profile`, "PATCH", { tag: null });
    assert.equal(
      (await api("/users/@me")).primary_guild.identity_enabled,
      false,
    );
  },
);

test(
  "Nitro boost tiers expose benefits and clamp voice bitrate on refund",
  { timeout: 10000 },
  async (t) => {
    const { api } = await lab(t);
    const guild = (await api("/users/@me/guilds"))[0];
    const nitro = plans.find((plan) => plan.premium_type === 2);
    const boost = plans.find((plan) => plan.boosts);
    const purchase = await api("/users/@me/billing/subscriptions", "POST", {
      items: [
        { plan_id: nitro.id, quantity: 1 },
        { plan_id: boost.id, quantity: 12 },
      ],
    });
    const slots = await api("/users/@me/guilds/premium/subscription-slots");
    await api(`/guilds/${guild.id}/premium/subscriptions`, "PUT", {
      user_premium_guild_subscription_slot_ids: slots.map((slot) => slot.id),
    });
    const upgraded = await api(`/guilds/${guild.id}`);
    assert.equal(upgraded.premium_tier, 3);
    assert.equal(upgraded.max_bitrate, 384000);
    assert.ok(upgraded.features.includes("ANIMATED_BANNER"));
    await api(`/guilds/${guild.id}/vanity-url`, "PATCH", {
      code: "phoenix-local",
    });
    assert.equal(
      (await api(`/guilds/${guild.id}/vanity-url`)).code,
      "phoenix-local",
    );
    assert.ok(
      (await api("/users/100000000000000001/profile")).premium_guild_since,
    );
    const voice = await api(`/guilds/${guild.id}/channels`, "POST", {
      name: "HD voice",
      type: 2,
      bitrate: 384000,
    });
    await api(
      `/users/@me/billing/payments/${purchase.payment.id}/refund`,
      "POST",
      {},
    );
    const downgraded = await api(`/guilds/${guild.id}`);
    assert.equal(downgraded.premium_tier, 0);
    assert.ok(!downgraded.features.includes("ANIMATED_BANNER"));
    assert.equal((await api(`/channels/${voice.id}`)).bitrate, 96000);
    assert.equal(
      (await api("/users/100000000000000001/profile")).premium_guild_since,
      null,
    );
  },
);
