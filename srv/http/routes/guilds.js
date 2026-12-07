import { permissions, validPermissions } from "../../config/permissions.js";
import {
  validateGuildPatch,
  validateChannelPatch,
  channelFields,
  editableFeatures,
} from "../../config/guild-settings.js";

export function createRoutes(context) {
  const {
    state,
    id,
    save,
    commit,
    emit,
    seed,
    guildById,
    member,
    allowed,
    clone,
  } = context;
  return async function handle(request, response, url, path, body, json, raw) {
    const method = request.method;
    const ok = (data) => {
      json(response, 200, data);
      return true;
    };
    const empty = () => {
      json(response, 204, null);
      return true;
    };
    const fail = (status, message, code = 50035) => {
      json(response, status, { code, message });
      return true;
    };
    let match;
    if (path === "/guilds" && method === "POST") {
      if (
        typeof body.name !== "string" ||
        !body.name.trim() ||
        body.name.length > 100
      )
        return fail(400, "Guild name is required");
      if (
        body.channels !== undefined &&
        (!Array.isArray(body.channels) ||
          body.channels.length > 100 ||
          body.channels.some(
            (item) => !item || validateChannelPatch({ channels: [] }, item),
          ))
      )
        return fail(400, "Invalid initial channels");
      const guild = clone(seed.guild);
      guild.id = id();
      guild.name = String(body.name).slice(0, 100);
      guild.owner_id = state.user.id;
      guild.roles = [{ ...clone(seed.guild.roles[0]), id: guild.id }];
      guild.channels = [];
      guild.threads = [];
      guild.members = [
        {
          ...clone(seed.guild.members[0]),
          user: context.publicUser({ id: state.user.id }),
          roles: [],
        },
      ];
      guild.system_channel_id = null;
      guild.server_profile = {};
      for (const item of body.channels ?? [{ name: "general", type: 0 }]) {
        const channel = {
          ...clone(seed.guild.channels[0]),
          ...channelFields(context, item),
          type: item.type ?? 0,
          id: id(),
          guild_id: guild.id,
          parent_id: null,
          last_message_id: null,
        };
        guild.channels.push(channel);
      }
      context.accounts.database.guilds.push(guild);
      context.identity.profile(guild);
      state.settings.guild_positions.push(guild.id);
      commit("GUILD_CREATE", guild);
      return ok(guild);
    }
    if ((match = path.match(/^\/guilds\/(\d+)(?:\/(.*))?$/))) {
      const guild = guildById(match[1]);
      if (!guild) return fail(404, "Unknown guild", 10004);
      const suffix = match[2] ?? "";
      const required = suffix.startsWith("roles")
        ? permissions.MANAGE_ROLES
        : suffix.startsWith("channels")
          ? permissions.MANAGE_CHANNELS
          : suffix.startsWith("bans")
            ? permissions.BAN_MEMBERS
            : permissions.MANAGE_GUILD;
      if (
        ["POST", "PATCH", "DELETE", "PUT"].includes(method) &&
        !suffix.startsWith("members/") &&
        suffix !== "members-search" &&
        suffix !== "settings" &&
        !context.accounts.hasPermission(guild, required)
      )
        return fail(403, "Only the owner can change this guild");
      if (!suffix) {
        if (method === "PATCH") {
          const error = validateGuildPatch(context, guild, body);
          if (error) return fail(400, error);
          Object.assign(
            guild,
            allowed(body, [
              "name",
              "description",
              "icon",
              "banner",
              "afk_timeout",
              "system_channel_id",
              "system_channel_flags",
              "verification_level",
              "default_message_notifications",
              "explicit_content_filter",
              "afk_channel_id",
              "rules_channel_id",
              "public_updates_channel_id",
              "safety_alerts_channel_id",
              "preferred_locale",
              "premium_progress_bar_enabled",
              "splash",
              "discovery_splash",
              "owner_id",
            ]),
          );
          context.identity.profile(guild);
          if (body.features)
            guild.features = [
              ...new Set([
                ...guild.features.filter(
                  (feature) => !editableFeatures.includes(feature),
                ),
                ...body.features.filter((feature) =>
                  editableFeatures.includes(feature),
                ),
              ]),
            ];
          commit("GUILD_UPDATE", guild);
          context.voice?.revalidate();
        }
        if (method === "DELETE") {
          if (guild.owner_id !== state.user.id)
            return fail(403, "Only the owner can delete this guild");
          context.voice?.removeGuild(guild.id);
          for (const account of context.accounts.database.accounts)
            if (account.user.primary_guild?.identity_guild_id === guild.id)
              account.user.primary_guild = null;
          for (const account of context.accounts.database.accounts) {
            for (const slot of account.billing.boosts.filter(
              (item) => item.guild_id === guild.id,
            ))
              context.billing.endBoost(account, slot);
            account.settings.guild_positions =
              account.settings.guild_positions.filter(
                (value) => value !== guild.id,
              );
          }
          state.guilds = state.guilds.filter((item) => item.id !== guild.id);
          for (const channel of guild.channels)
            delete state.messages[channel.id];
          state.settings.guild_positions =
            state.settings.guild_positions.filter(
              (value) => value !== guild.id,
            );
          state.invites = state.invites.filter(
            (invite) => invite.guild_id !== guild.id,
          );
          commit("GUILD_DELETE", {
            id: guild.id,
            unavailable: false,
            _members: guild.members.map((item) => item.user.id),
          });
          return empty();
        }
        return ok(context.accounts.viewGuild(guild));
      }
      if (suffix === "channels") {
        if (method === "POST") {
          const error = validateChannelPatch(guild, body);
          if (error) return fail(400, error);
          const channel = {
            ...clone(seed.guild.channels[0]),
            ...channelFields(context, body),
            type: body.type ?? 0,
            bitrate: body.bitrate ?? 64000,
            user_limit: body.user_limit ?? 0,
            rtc_region: body.rtc_region ?? null,
            video_quality_mode: body.video_quality_mode ?? 1,
            id: id(),
            guild_id: guild.id,
            position: guild.channels.length,
            last_message_id: null,
          };
          if (!channel.name?.trim())
            return fail(400, "Channel name is required");
          guild.channels.push(channel);
          commit("CHANNEL_CREATE", channel);
          return ok(channel);
        }
        if (method === "PATCH") {
          if (
            !Array.isArray(body) ||
            body.some(
              (item) =>
                !item ||
                !guild.channels.some((channel) => channel.id === item.id) ||
                validateChannelPatch(
                  guild,
                  item,
                  guild.channels.find((channel) => channel.id === item.id),
                ) ||
                (item.position !== undefined &&
                  (!Number.isInteger(item.position) || item.position < 0)),
            )
          )
            return fail(400, "Invalid channel order");
          for (const item of body) {
            const channel = guild.channels.find(
              (value) => value.id === item.id,
            );
            if (channel) {
              Object.assign(channel, allowed(item, ["position", "parent_id"]));
              emit("CHANNEL_UPDATE", channel);
            }
          }
          context.voice?.revalidate();
          save();
          return empty();
        }
        return ok(
          guild.channels.filter((channel) =>
            context.accounts.channelAccess(channel),
          ),
        );
      }
      if (suffix === "roles") {
        if (method === "POST") {
          if (!validPermissions(body.permissions ?? "0"))
            return fail(400, "Invalid role permissions");
          const role = {
            id: id(),
            name: "new role",
            color: 0,
            hoist: false,
            position: guild.roles.length,
            permissions: "0",
            managed: false,
            mentionable: false,
            ...allowed(body, [
              "name",
              "color",
              "hoist",
              "permissions",
              "mentionable",
            ]),
          };
          guild.roles.push(role);
          commit("GUILD_ROLE_CREATE", { guild_id: guild.id, role });
          return ok(role);
        }
        if (method === "PATCH") {
          if (
            !Array.isArray(body) ||
            body.some(
              (item) =>
                !item ||
                !guild.roles.some((role) => role.id === item.id) ||
                !Number.isInteger(item.position) ||
                item.position < 0,
            )
          )
            return fail(400, "Invalid role order");
          for (const item of body) {
            const role = guild.roles.find((value) => value.id === item.id);
            if (role) Object.assign(role, allowed(item, ["position"]));
          }
          save();
          return ok(guild.roles);
        }
        return ok(guild.roles);
      }
      if (suffix.startsWith("roles/")) {
        const role = guild.roles.find(
          (value) => value.id === suffix.split("/")[1],
        );
        if (!role) return fail(404, "Unknown role", 10011);
        if (method === "GET") return ok(role);
        if (!["PATCH", "DELETE"].includes(method))
          return fail(405, "Unsupported method");
        if (method === "DELETE") {
          if (role.id === guild.id) return fail(400, "Cannot delete @everyone");
          guild.roles = guild.roles.filter((value) => value.id !== role.id);
          for (const entry of guild.members)
            entry.roles = entry.roles.filter((value) => value !== role.id);
          commit("GUILD_ROLE_DELETE", { guild_id: guild.id, role_id: role.id });
          context.voice?.revalidate();
          return empty();
        }
        if (
          body.permissions !== undefined &&
          !validPermissions(body.permissions)
        )
          return fail(400, "Invalid role permissions");
        Object.assign(
          role,
          allowed(body, [
            "name",
            "color",
            "hoist",
            "permissions",
            "mentionable",
          ]),
        );
        commit("GUILD_ROLE_UPDATE", { guild_id: guild.id, role });
        context.voice?.revalidate();
        return ok(role);
      }
      if (suffix === "members") return ok(guild.members);
      if (suffix === "members-search")
        return ok({
          guild_id: guild.id,
          members: guild.members.map((entry) => ({ member: entry })),
          page_result_count: guild.members.length,
          total_result_count: guild.members.length,
        });
      if (/^members\/(?:@me|\d+)$/.test(suffix)) {
        const requestedId =
          suffix.split("/")[1] === "@me" ? state.user.id : suffix.split("/")[1];
        const entry = guild.members.find(
          (item) => item.user.id === requestedId,
        );
        if (!entry) return fail(404, "Unknown member", 10007);
        if (method === "PATCH") {
          if (
            requestedId !== state.user.id &&
            body.nick !== undefined &&
            !context.accounts.hasPermission(guild, permissions.MANAGE_NICKNAMES)
          )
            return fail(403, "Cannot change member");
          if (
            body.roles &&
            !context.accounts.hasPermission(guild, permissions.MANAGE_ROLES)
          )
            return fail(403, "Cannot change member roles");
          if (
            body.roles !== undefined &&
            (!Array.isArray(body.roles) ||
              body.roles.some(
                (value) => !guild.roles.some((role) => role.id === value),
              ))
          )
            return fail(400, "Unknown role");
          if (
            body.nick !== undefined &&
            body.nick !== null &&
            (typeof body.nick !== "string" || body.nick.length > 32)
          )
            return fail(400, "Invalid nickname");
          for (const [key, permission] of [
            ["mute", permissions.MUTE_MEMBERS],
            ["deaf", permissions.DEAFEN_MEMBERS],
          ]) {
            if (body[key] === undefined) continue;
            if (typeof body[key] !== "boolean")
              return fail(400, `Invalid ${key}`);
            if (!context.accounts.hasPermission(guild, permission))
              return fail(403, "Missing voice moderation permission");
          }
          Object.assign(
            entry,
            allowed(body, ["nick", "roles", "mute", "deaf"]),
          );
          context.voice?.moderate(requestedId, body);
          context.voice?.revalidate();
          commit("GUILD_MEMBER_UPDATE", { ...entry, guild_id: guild.id });
        }
        return ok(entry);
      }
      if (suffix === "invites")
        return ok(state.invites.filter((item) => item.guild_id === guild.id));
      if (suffix === "vanity-url") {
        if (method === "GET")
          return ok({ code: guild.vanity_url_code, uses: 0 });
        if (!["PATCH", "POST"].includes(method))
          return fail(405, "Unsupported method");
        if (guild.premium_tier < 3)
          return fail(400, "Vanity URLs require boost tier 3");
        if (
          body.code !== null &&
          (typeof body.code !== "string" ||
            !/^[a-z0-9-]{2,32}$/i.test(body.code))
        )
          return fail(400, "Invalid vanity code");
        if (
          body.code &&
          context.accounts.database.guilds.some(
            (item) =>
              item.id !== guild.id && item.vanity_url_code === body.code,
          )
        )
          return fail(400, "Vanity code is already used");
        guild.vanity_url_code = body.code;
        commit("GUILD_UPDATE", guild);
        return ok({ code: guild.vanity_url_code, uses: 0 });
      }
      if (suffix === "settings") {
        let settings = state.guildSettings.find(
          (item) => item.guild_id === guild.id,
        );
        if (!settings) {
          settings = { guild_id: guild.id, channel_overrides: [] };
          state.guildSettings.push(settings);
        }
        if (!["GET", "PATCH"].includes(method))
          return fail(405, "Unsupported method");
        if (method === "GET") return ok(settings);
        if (body.guild_id !== undefined && body.guild_id !== guild.id)
          return fail(400, "Guild id cannot be changed");
        Object.assign(
          settings,
          allowed(body, [
            "muted",
            "mute_config",
            "message_notifications",
            "suppress_everyone",
            "suppress_roles",
            "mobile_push",
            "channel_overrides",
            "flags",
            "collapsed",
          ]),
        );
        commit("USER_GUILD_SETTINGS_UPDATE", settings);
        return ok(settings);
      }
      if (suffix === "audit-logs")
        return ok({
          audit_log_entries: [],
          users: [],
          integrations: [],
          webhooks: [],
          guild_scheduled_events: [],
        });
      if (
        [
          "integrations",
          "scheduled-events",
          "bans",
          "emojis",
          "stickers",
          "webhooks",
          "entitlements",
        ].includes(suffix)
      )
        return ok([]);
    }
    return false;
  };
}
