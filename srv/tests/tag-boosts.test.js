import test from "node:test";
import assert from "node:assert/strict";
import { lab } from "./helpers.js";
import { plans } from "../config/catalog.js";
import { serverTag } from "../config/powerups.js";
import { setTimeout as delay } from "node:timers/promises";

test(
  "server tag costs 3 allocated boosts; permissions, persistence, disable, refund and reactivation",
  { timeout: 15000 },
  async (t) => {
    const { api, restart, connect, core } = await lab(t);
    const guild = (await api("/users/@me/guilds"))[0];
    const path = `/guilds/${guild.id}`;
    const gateway = await connect();
    const outsider = await api("/auth/register", "POST", {
      email: "tag-outsider@example.invalid",
      username: "tag_outsider",
      password: "local-test",
    });
    const otherGateway = await connect(outsider.token);
    const invite = await api(
      `/channels/${guild.channels[0].id}/invites`,
      "POST",
      {},
    );
    await api(`/invites/${invite.code}`, "POST", {}, 200, outsider.token);
    const listing = (await api(`${path}/powerups/catalog`))[0];
    assert.equal(listing.sku.powerup_metadata.boost_price, 3);
    assert.deepEqual(listing.sku.powerup_metadata.guild_features, [
      "GUILD_TAGS",
    ]);
    assert.ok(
      (await api("/store/published-listings/skus")).some(
        (item) => item.sku?.id === listing.sku.id,
      ),
    );
    await api(`${path}/powerups`, "POST", { sku_id: serverTag.id }, 400);
    await api(`${path}/profile`, "PATCH", { tag: "FREE" }, 400);
    assert.equal((await api(`${path}/profile`)).guild_profile.tag, null);
    await api(
      "/users/@me/clan",
      "PUT",
      { identity_guild_id: guild.id, identity_enabled: true },
      400,
    );
    const boost = plans.find((plan) => plan.boosts);
    const purchase = await api("/users/@me/billing/subscriptions", "POST", {
      items: [{ plan_id: boost.id, quantity: 5 }],
    });
    const slots = await api("/users/@me/guilds/premium/subscription-slots");
    const apply = (selected) =>
      api(`${path}/premium/subscriptions`, "PUT", {
        user_premium_guild_subscription_slot_ids: selected.map(
          (slot) => slot.id,
        ),
      });
    await apply(slots.slice(0, 2));
    await api(`${path}/powerups`, "POST", { sku_id: serverTag.id }, 400);
    await apply(slots.slice(2));
    await api(
      `${path}/powerups`,
      "POST",
      { sku_id: serverTag.id },
      403,
      outsider.token,
    );
    await api(`${path}/powerups`, "POST", { sku_id: "1" }, 400);
    const unlocked = await api(`${path}/powerups`, "POST", {
      sku_id: serverTag.id,
    });
    const duplicate = await api(`${path}/powerups`, "POST", {
      sku_id: serverTag.id,
    });
    assert.equal(unlocked[0].id, duplicate[0].id);
    const applied = await api(path);
    assert.equal(applied.premium_subscription_count, 5);
    assert.equal(applied.premium_tier, 1);
    assert.deepEqual(applied.premium_boost_allocation, { tag: 3, levels: 2 });
    assert.ok(applied.features.includes("GUILD_TAGS"));
    assert.ok(applied.premium_features.features.includes("GUILD_TAGS"));
    await api(`${path}/profile`, "PATCH", { tag: "NRU", badge: 2 });
    await api("/users/@me/clan", "PUT", {
      identity_guild_id: guild.id,
      identity_enabled: true,
    });
    await api(
      "/users/@me/clan",
      "PUT",
      { identity_guild_id: guild.id, identity_enabled: true },
      200,
      outsider.token,
    );
    await delay(25);
    assert.ok(
      gateway.packets.some(
        (packet) => packet.t === "GUILD_POWERUP_ENTITLEMENTS_CREATE",
      ),
    );
    assert.ok(
      otherGateway.packets.some(
        (packet) => packet.t === "GUILD_POWERUP_ENTITLEMENTS_CREATE",
      ),
    );
    const before = gateway.packets.filter(
      (packet) => packet.t === "GUILD_UPDATE",
    ).length;
    for (let index = 0; index < 3; index++) await api(path);
    await delay(25);
    assert.equal(
      gateway.packets.filter((packet) => packet.t === "GUILD_UPDATE").length,
      before,
    );
    await restart();
    assert.equal(
      (await api("/users/@me")).primary_guild.identity_enabled,
      true,
    );
    assert.equal((await api(`${path}/entitlements`))[0].sku_id, serverTag.id);
    await api(`${path}/powerups/${serverTag.id}`, "DELETE");
    assert.equal((await api(`${path}/powerups`)).boost_count.spent, 0);
    assert.equal(
      (await api("/users/@me")).primary_guild.identity_enabled,
      false,
    );
    assert.equal((await api("/users/@me")).primary_guild.tag, null);
    assert.equal((await api(`${path}/profile`)).guild_profile.tag, "NRU");
    await api(`${path}/powerups`, "POST", { sku_id: serverTag.id });
    assert.equal(
      (await api("/users/@me")).primary_guild.identity_enabled,
      true,
    );
    await api(
      "/users/@me/clan",
      "PUT",
      { identity_guild_id: guild.id, identity_enabled: false },
      200,
      outsider.token,
    );
    const newGateway = await connect();
    await api(
      `/users/@me/billing/payments/${purchase.payment.id}/refund`,
      "POST",
      {},
    );
    const locked = await api(path);
    assert.ok(!locked.features.includes("GUILD_TAGS"));
    assert.ok(!locked.premium_features.features.includes("GUILD_TAGS"));
    assert.equal((await api(`${path}/entitlements`)).length, 0);
    assert.equal(
      (await api("/users/@me")).primary_guild.identity_enabled,
      false,
    );
    await api(`${path}/profile`, "PATCH", { tag: "LOCK" }, 400);
    await api(
      "/users/@me/clan",
      "PUT",
      { identity_guild_id: guild.id, identity_enabled: true },
      400,
    );
    await newGateway.wait(
      (packet) => packet.t === "GUILD_POWERUP_ENTITLEMENTS_DELETE",
    );
    await restart();
    assert.equal((await api(`${path}/powerups`)).active, false);
    await api("/users/@me/billing/subscriptions", "POST", {
      items: [{ plan_id: boost.id, quantity: 3 }],
    });
    const restoredSlots = (
      await api("/users/@me/guilds/premium/subscription-slots")
    ).filter((slot) => !slot.expired);
    await apply(restoredSlots);
    assert.equal(
      (await api("/users/@me")).primary_guild.identity_enabled,
      true,
    );
    assert.equal(
      (await api("/users/@me", "GET", undefined, 200, outsider.token))
        .primary_guild.identity_enabled,
      false,
    );
  },
);

test(
  "tag availability follows pause, slot removal, expiration and migration of old free tags",
  { timeout: 10000 },
  async (t) => {
    const { api, restart, core } = await lab(t);
    const guild = (await api("/users/@me/guilds"))[0];
    const path = `/guilds/${guild.id}`;
    const boost = plans.find((plan) => plan.boosts);
    const purchase = await api("/users/@me/billing/subscriptions", "POST", {
      items: [{ plan_id: boost.id, quantity: 3 }],
    });
    const slots = await api("/users/@me/guilds/premium/subscription-slots");
    const assignments = await api(`${path}/premium/subscriptions`, "PUT", {
      slot_ids: slots.map((slot) => slot.id),
    });
    await api(`${path}/powerups`, "POST", { sku_id: serverTag.id });
    await api(`${path}/profile`, "PATCH", { tag: "TAG" });
    await api("/users/@me/clan", "PUT", {
      identity_guild_id: guild.id,
      identity_enabled: true,
    });
    await api(`${path}/premium/subscriptions/${assignments[0].id}`, "PATCH", {
      paused: true,
    });
    assert.equal((await api(`${path}/powerups`)).active, false);
    assert.equal(
      (await api("/users/@me")).primary_guild.identity_enabled,
      false,
    );
    await api(`${path}/premium/subscriptions/${assignments[0].id}`, "PATCH", {
      paused: false,
    });
    assert.equal(
      (await api("/users/@me")).primary_guild.identity_enabled,
      true,
    );
    await api(
      `${path}/premium/subscriptions/${assignments[2].id}`,
      "DELETE",
      undefined,
      204,
    );
    assert.equal((await api(`${path}/powerups`)).active, false);
    core()
      .accounts.actor()
      .billing.subscriptions.find(
        (item) => item.id === purchase.id,
      ).current_period_end = new Date(Date.now() - 1).toISOString();
    await api(path);
    assert.equal((await api(`${path}/powerups`)).active, false);
    assert.equal((await api("/users/@me")).primary_guild.tag, null);
    const storedGuild = core().guildById(guild.id);
    delete storedGuild.tag_powerup;
    storedGuild.features.push("GUILD_TAGS");
    const actor = core().accounts.actor();
    actor.user.primary_guild = {
      identity_guild_id: guild.id,
      identity_enabled: true,
      tag: "TAG",
      badge: "old",
    };
    delete actor.guildIdentityPreference;
    core().save();
    await restart();
    assert.ok(!(await api(path)).features.includes("GUILD_TAGS"));
    assert.equal(
      (await api("/users/@me")).primary_guild.identity_enabled,
      false,
    );
    assert.equal((await api(`${path}/profile`)).guild_profile.tag, "TAG");
  },
);

test("server level 3 and tag require 17 boosts in separate allocations", async (t) => {
  const { api } = await lab(t);
  const guild = (await api("/users/@me/guilds"))[0];
  const path = `/guilds/${guild.id}`;
  const boost = plans.find((plan) => plan.boosts);
  await api("/users/@me/billing/subscriptions", "POST", {
    items: [{ plan_id: boost.id, quantity: 17 }],
  });
  const slots = await api("/users/@me/guilds/premium/subscription-slots");
  await api(`${path}/premium/subscriptions`, "PUT", {
    slot_ids: slots.slice(0, 14).map((slot) => slot.id),
  });
  assert.equal((await api(path)).premium_tier, 3);
  await api(`${path}/powerups`, "POST", { sku_id: serverTag.id });
  assert.equal((await api(path)).premium_tier, 2);
  await api(`${path}/premium/subscriptions`, "PUT", {
    slot_ids: slots.slice(14).map((slot) => slot.id),
  });
  const complete = await api(path);
  assert.equal(complete.premium_tier, 3);
  assert.deepEqual(complete.premium_boost_allocation, { tag: 3, levels: 14 });
});
