import { createHash } from "node:crypto";
import { serverTag, tagListing } from "../config/powerups.js";

export function createIdentity(core) {
  const available = (guild) => guild.tag_powerup?.active === true;
  function entitlement(guild, deleted = false) {
    return {
      id: guild.tag_powerup.id,
      sku_id: serverTag.id,
      guild_id: guild.id,
      user_id: guild.tag_powerup.user_id,
      type: 8,
      starts_at: guild.tag_powerup.created_at,
      ends_at: deleted ? new Date(core.billing.now()).toISOString() : null,
      deleted,
      sku: {
        ...tagListing().sku,
        product_id: serverTag.id,
        tenant_metadata: {
          powerup: {
            guild_features: [serverTag.feature],
            boost_price: serverTag.cost,
          },
        },
      },
      metadata: { num_expiring_boosts: 0 },
    };
  }
  function entitlements(guild) {
    return available(guild) ? [entitlement(guild)] : [];
  }
  function boostState(guild, total) {
    const active = !!guild.tag_powerup?.enabled && total >= serverTag.cost;
    const previous = guild.tag_powerup?.active ?? false;
    if (guild.tag_powerup) guild.tag_powerup.active = active;
    return { active, previous, spent: active ? serverTag.cost : 0 };
  }
  function notifyBoostState(guild, previous, notify) {
    if (!notify || previous === available(guild)) return;
    core.emit(
      available(guild)
        ? "GUILD_POWERUP_ENTITLEMENTS_CREATE"
        : "GUILD_POWERUP_ENTITLEMENTS_DELETE",
      {
        guild_id: guild.id,
        num_expiring_boosts: 0,
        entitlements: available(guild)
          ? entitlements(guild)
          : [entitlement(guild, true)],
      },
    );
  }
  function toggle(guild, enabled) {
    if (
      enabled &&
      !guild.tag_powerup?.active &&
      guild.premium_subscription_count < serverTag.cost
    )
      return "Server Tag requires 3 active boosts allocated separately from server levels";
    if (enabled && !guild.tag_powerup)
      guild.tag_powerup = {
        id: core.id(),
        user_id: core.accounts.currentId(),
        created_at: new Date(core.billing.now()).toISOString(),
        enabled: false,
        active: false,
      };
    if (guild.tag_powerup) guild.tag_powerup.enabled = enabled;
    core.billing.recalculate();
    core.save();
    return null;
  }
  function profile(guild) {
    guild.server_profile ??= {};
    const value = guild.server_profile;
    Object.assign(value, {
      id: guild.id,
      guild_id: guild.id,
      name: guild.name,
      icon_hash: guild.icon,
      member_count: guild.members.length,
      online_count: guild.members.length,
      description: value.description ?? guild.description ?? "",
      tag: value.tag ?? null,
      badge: value.badge ?? 0,
      badge_color_primary: value.badge_color_primary ?? "5865f2",
      badge_color_secondary: value.badge_color_secondary ?? "ffffff",
      badge_hash: value.badge_hash ?? null,
      traits: value.traits ?? [],
      game_application_ids: value.game_application_ids ?? [],
      visibility: value.visibility ?? 1,
    });
    return value;
  }
  function sync(guild, notify = true) {
    let changed = false;
    const value = profile(guild);
    const previousFeatures = JSON.stringify(guild.features);
    guild.features = [
      ...new Set(
        (guild.features ?? []).filter((feature) => feature !== "GUILD_TAGS"),
      ),
    ];
    if (available(guild)) guild.features.push(serverTag.feature);
    guild.features.sort();
    if (previousFeatures !== JSON.stringify(guild.features)) changed = true;
    const premiumFeatures = {
      ...guild.premium_features,
      features: [
        ...(guild.premium_features?.features ?? []).filter(
          (feature) => feature !== serverTag.feature,
        ),
        ...(available(guild) ? [serverTag.feature] : []),
      ],
      additional_emoji_slots:
        guild.premium_features?.additional_emoji_slots ?? 0,
      additional_sticker_slots:
        guild.premium_features?.additional_sticker_slots ?? 0,
      additional_sound_slots:
        guild.premium_features?.additional_sound_slots ?? 0,
    };
    if (
      JSON.stringify(guild.premium_features) !== JSON.stringify(premiumFeatures)
    )
      changed = true;
    guild.premium_features = premiumFeatures;
    for (const account of core.accounts.database.accounts) {
      const selected = account.user.primary_guild;
      if (selected?.identity_guild_id !== guild.id) continue;
      account.guildIdentityPreference ??= {
        guild_id: guild.id,
        enabled: selected.identity_enabled,
      };
      const identity = {
        identity_guild_id: guild.id,
        identity_enabled:
          account.guildIdentityPreference.guild_id === guild.id &&
          account.guildIdentityPreference.enabled &&
          available(guild) &&
          !!value.tag &&
          core.accounts.memberOf(guild, account.user.id),
        tag: available(guild) ? value.tag : null,
        badge: available(guild) ? value.badge_hash : null,
      };
      if (JSON.stringify(selected) === JSON.stringify(identity)) continue;
      account.user.primary_guild = identity;
      changed = true;
      if (notify)
        core.emit("USER_UPDATE", {
          ...account.user,
          _audience: [account.user.id],
        });
      for (const shared of core.accounts.database.guilds) {
        const member = shared.members.find(
          (item) => item.user.id === account.user.id,
        );
        if (!member) continue;
        member.user = core.publicUser({ id: account.user.id });
        if (notify)
          core.emit("GUILD_MEMBER_UPDATE", { ...member, guild_id: shared.id });
      }
    }
    return changed;
  }
  function update(guild, body) {
    const tagChanges = [
      "tag",
      "badge",
      "badge_color",
      "badge_color_primary",
      "badge_color_secondary",
    ];
    const clearing =
      body.tag === null &&
      tagChanges.every((key) => key === "tag" || body[key] === undefined);
    if (
      !available(guild) &&
      !clearing &&
      tagChanges.some((key) => body[key] !== undefined)
    )
      return "Activate the Server Tag powerup with 3 boosts before configuring a tag";
    if (
      body.tag !== undefined &&
      body.tag !== null &&
      (typeof body.tag !== "string" || !/^[\p{L}\p{N}]{1,4}$/u.test(body.tag))
    )
      return "Tag must contain 1–4 letters or digits";
    for (const key of [
      "badge_color_primary",
      "badge_color_secondary",
      "badge_color",
    ])
      if (
        body[key] !== undefined &&
        (typeof body[key] !== "string" || !/^#?[0-9a-f]{6}$/i.test(body[key]))
      )
        return "Invalid badge color";
    if (
      body.badge !== undefined &&
      (!Number.isInteger(body.badge) || body.badge < 0 || body.badge > 99)
    )
      return "Invalid badge";
    if (
      body.description !== undefined &&
      (typeof body.description !== "string" || body.description.length > 300)
    )
      return "Invalid description";
    const value = profile(guild);
    Object.assign(
      value,
      core.allowed(body, [
        "description",
        "tag",
        "badge",
        "badge_color_primary",
        "badge_color_secondary",
        "visibility",
      ]),
    );
    if (body.badge_color)
      value.badge_color_primary = body.badge_color.replace(/^#/, "");
    value.badge_hash = value.tag
      ? createHash("md5")
          .update(
            JSON.stringify([
              guild.id,
              value.tag,
              value.badge,
              value.badge_color_primary,
              value.badge_color_secondary,
            ]),
          )
          .digest("hex")
      : null;
    sync(guild);
    core.commit("GUILD_UPDATE", guild);
    return null;
  }
  return {
    profile,
    sync,
    update,
    available,
    entitlements,
    boostState,
    notifyBoostState,
    toggle,
  };
}
