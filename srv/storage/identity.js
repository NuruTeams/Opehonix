import { createHash } from "node:crypto";

export function createIdentity(core) {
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
    const value = profile(guild);
    guild.features = [
      ...new Set(
        (guild.features ?? []).filter((feature) => feature !== "GUILD_TAGS"),
      ),
    ];
    if (value.tag) guild.features.push("GUILD_TAGS");
    for (const account of core.accounts.database.accounts) {
      const selected = account.user.primary_guild;
      if (selected?.identity_guild_id !== guild.id) continue;
      const identity = {
        identity_guild_id: guild.id,
        identity_enabled:
          selected.identity_enabled &&
          !!value.tag &&
          core.accounts.memberOf(guild, account.user.id),
        tag: value.tag,
        badge: value.badge_hash,
      };
      if (JSON.stringify(selected) === JSON.stringify(identity)) continue;
      account.user.primary_guild = identity;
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
  }
  function update(guild, body) {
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
  for (const guild of core.accounts.database.guilds) sync(guild, false);
  return { profile, sync, update };
}
