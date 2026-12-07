import { permissions } from "../../config/permissions.js";

export function createRoutes(core) {
  const { accounts, id, save, emit, publicUser } = core;
  for (const guild of accounts.database.guilds) {
    guild.bans ??= [];
    guild.scheduled_events ??= [];
    guild.server_profile ??= {
      guild_id: guild.id,
      description: guild.description ?? "",
    };
  }
  function removeMember(guild, userId) {
    core.voice?.leave(userId);
    guild.members = guild.members.filter((member) => member.user.id !== userId);
    guild.member_count = guild.members.length;
    core.identity.sync(guild);
    const account = accounts.find(userId);
    if (account) {
      account.settings.guild_positions =
        account.settings.guild_positions.filter((value) => value !== guild.id);
      account.guildSettings = account.guildSettings.filter(
        (value) => value.guild_id !== guild.id,
      );
      for (const slot of account.billing.boosts.filter(
        (item) => item.guild_id === guild.id,
      ))
        core.billing.endBoost(account, slot);
      core.billing.recalculate();
    }
    save();
    emit("GUILD_MEMBER_REMOVE", {
      guild_id: guild.id,
      user: publicUser({ id: userId }),
    });
    emit("GUILD_DELETE", {
      id: guild.id,
      unavailable: false,
      _audience: [userId],
    });
  }
  return async function handle(request, response, url, path, body, json) {
    const ok = (data, status = 200) => {
      json(response, status, data);
      return true;
    };
    const fail = (message, status = 400) => {
      json(response, status, { message, code: status === 403 ? 50013 : 50035 });
      return true;
    };
    const method = request.method;
    let match;
    if (
      (match = path.match(/^\/users\/@me\/guilds\/(\d+)$/)) &&
      method === "DELETE"
    ) {
      const guild = core.guildById(match[1]);
      if (!guild) return fail("Unknown guild", 404);
      if (guild.owner_id === accounts.currentId())
        return fail("Transfer ownership before leaving");
      removeMember(guild, accounts.currentId());
      return ok(null, 204);
    }
    if (
      !(match = path.match(
        /^\/guilds\/(\d+)\/(profile|bans|scheduled-events|emojis|stickers|members)(?:\/(\d+))?(?:\/(users)(?:\/(\d+))?)?$/,
      ))
    )
      return false;
    const guild = core.guildById(match[1]);
    if (!guild) return fail("Unknown guild", 404);
    guild.bans ??= [];
    guild.scheduled_events ??= [];
    guild.server_profile ??= {
      guild_id: guild.id,
      description: guild.description ?? "",
    };
    const resource = match[2];
    const itemId = match[3];
    if (resource === "members") {
      if (method !== "DELETE" || !itemId) return false;
      if (!accounts.hasPermission(guild, permissions.KICK_MEMBERS))
        return fail("Missing permissions", 403);
      if (itemId === guild.owner_id)
        return fail("Cannot remove the owner", 403);
      if (!accounts.memberOf(guild, itemId)) return fail("Unknown member", 404);
      removeMember(guild, itemId);
      return ok(null, 204);
    }
    if (resource === "profile") {
      if (method === "PATCH") {
        if (!accounts.hasPermission(guild, permissions.MANAGE_GUILD))
          return fail("Missing permissions", 403);
        const error = core.identity.update(guild, body);
        if (error) return fail(error);
      }
      if (!["GET", "PATCH"].includes(method))
        return fail("Unsupported method", 405);
      return ok({
        guild: accounts.viewGuild(guild),
        guild_profile: core.identity.profile(guild),
        profile: core.identity.profile(guild),
      });
    }
    if (resource === "bans") {
      if (!accounts.hasPermission(guild, permissions.BAN_MEMBERS))
        return fail("Missing permissions", 403);
      const user = itemId && publicUser({ id: itemId });
      if (method === "GET")
        return ok(
          itemId
            ? (guild.bans.find((ban) => ban.user.id === itemId) ?? null)
            : guild.bans,
        );
      if (!user || itemId === guild.owner_id) return fail("Invalid ban target");
      if (method === "PUT") {
        if (!guild.bans.some((ban) => ban.user.id === itemId))
          guild.bans.push({ user, reason: body.reason ?? null });
        if (accounts.memberOf(guild, itemId)) removeMember(guild, itemId);
        emit("GUILD_BAN_ADD", { guild_id: guild.id, user });
      } else if (method === "DELETE") {
        guild.bans = guild.bans.filter((ban) => ban.user.id !== itemId);
        emit("GUILD_BAN_REMOVE", { guild_id: guild.id, user });
      } else return fail("Unsupported method", 405);
      save();
      return ok(null, 204);
    }
    if (resource === "scheduled-events") {
      const event =
        itemId && guild.scheduled_events.find((value) => value.id === itemId);
      if (itemId && !event) return fail("Unknown event", 404);
      if (match[4] === "users") {
        event.subscriber_ids ??= [];
        if (method === "GET")
          return ok(
            event.subscriber_ids.map((userId) => ({
              guild_scheduled_event_id: event.id,
              user: publicUser({ id: userId }),
            })),
          );
        if (match[5] && match[5] !== accounts.currentId())
          return fail("Cannot change another subscription", 403);
        if (method === "PUT") {
          if (!event.subscriber_ids.includes(accounts.currentId()))
            event.subscriber_ids.push(accounts.currentId());
        } else if (method === "DELETE")
          event.subscriber_ids = event.subscriber_ids.filter(
            (value) => value !== accounts.currentId(),
          );
        else return fail("Unsupported method", 405);
        event.user_count = event.subscriber_ids.length;
        save();
        emit(
          method === "PUT"
            ? "GUILD_SCHEDULED_EVENT_USER_ADD"
            : "GUILD_SCHEDULED_EVENT_USER_REMOVE",
          {
            guild_id: guild.id,
            guild_scheduled_event_id: event.id,
            user_id: accounts.currentId(),
          },
        );
        return ok(null, 204);
      }
      if (method === "GET") return ok(event ?? guild.scheduled_events);
      if (!accounts.hasPermission(guild, permissions.MANAGE_GUILD))
        return fail("Missing permissions", 403);
      if (method === "DELETE" && event) {
        guild.scheduled_events = guild.scheduled_events.filter(
          (value) => value !== event,
        );
        save();
        emit("GUILD_SCHEDULED_EVENT_DELETE", event);
        return ok(null, 204);
      }
      const data = { ...event, ...body };
      if (
        typeof data.name !== "string" ||
        !data.name.trim() ||
        data.name.length > 100 ||
        !Number.isFinite(Date.parse(data.scheduled_start_time))
      )
        return fail("Invalid event name or start time");
      const type = data.entity_type ?? 3;
      if (![1, 2, 3].includes(type)) return fail("Invalid event type");
      if (
        type === 3 &&
        (!data.entity_metadata?.location ||
          !Number.isFinite(Date.parse(data.scheduled_end_time)))
      )
        return fail("External events require a location and end time");
      if (
        type !== 3 &&
        !guild.channels.some(
          (channel) => channel.id === data.channel_id && channel.type === 2,
        )
      )
        return fail("Unknown voice channel");
      const result = event ?? {
        id: id(),
        guild_id: guild.id,
        creator_id: accounts.currentId(),
        creator: publicUser({ id: accounts.currentId() }),
        privacy_level: 2,
        status: 1,
        user_count: 0,
        subscriber_ids: [],
        entity_id: null,
        image: null,
      };
      Object.assign(
        result,
        core.allowed(data, [
          "name",
          "description",
          "channel_id",
          "scheduled_start_time",
          "scheduled_end_time",
          "entity_metadata",
          "status",
        ]),
        { entity_type: type },
      );
      if (!event) guild.scheduled_events.push(result);
      save();
      emit(
        event ? "GUILD_SCHEDULED_EVENT_UPDATE" : "GUILD_SCHEDULED_EVENT_CREATE",
        result,
      );
      return ok(result);
    }
    if (resource === "stickers")
      return method === "GET"
        ? ok(guild.stickers)
        : fail("Sticker file uploads are not implemented", 501);
    const emoji = itemId && guild.emojis.find((value) => value.id === itemId);
    if (method === "GET") return ok(itemId ? (emoji ?? null) : guild.emojis);
    if (!accounts.hasPermission(guild, permissions.MANAGE_EXPRESSIONS))
      return fail("Missing permissions", 403);
    if (method === "DELETE" && emoji) {
      guild.emojis = guild.emojis.filter((value) => value !== emoji);
      save();
      emit("GUILD_EMOJIS_UPDATE", { guild_id: guild.id, emojis: guild.emojis });
      return ok(null, 204);
    }
    if (typeof body.name !== "string" || !/^\w{2,32}$/.test(body.name))
      return fail("Invalid emoji name");
    const result = emoji ?? {
      id: id(),
      roles: [],
      require_colons: true,
      managed: false,
      animated: false,
      available: true,
      user: publicUser({ id: accounts.currentId() }),
    };
    result.name = body.name;
    if (body.roles) result.roles = body.roles;
    if (
      body.image &&
      !/^data:image\/(png|jpeg|gif|webp);base64,[a-zA-Z0-9+/=]+$/.test(
        body.image,
      )
    )
      return fail("Invalid emoji image");
    if (body.image) {
      result.image = body.image;
      result.animated = body.image.startsWith("data:image/gif");
    }
    if (!emoji) guild.emojis.push(result);
    save();
    emit("GUILD_EMOJIS_UPDATE", { guild_id: guild.id, emojis: guild.emojis });
    return ok(result);
  };
}
