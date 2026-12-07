export function createRoutes(context) {
  const { state, id, commit, member, publicUser, allowed, clone } = context;
  const profile = (user, account) => ({
    user,
    user_profile: account?.userProfile ?? { bio: user.bio ?? "", pronouns: "" },
    mutual_guilds: state.guilds
      .filter((guild) => context.accounts.memberOf(guild, user.id))
      .map((guild) => ({
        id: guild.id,
        nick:
          guild.members.find((entry) => entry.user.id === user.id)?.nick ??
          null,
      })),
    connected_accounts: [],
    badges: [],
    premium_since: user.premium_since ?? null,
    premium_type: user.premium_type,
    premium_guild_since:
      state.guilds
        .flatMap((guild) => guild.members)
        .filter((entry) => entry.user.id === user.id && entry.premium_since)
        .map((entry) => entry.premium_since)
        .sort()[0] ?? null,
  });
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
    if (path === "/users/@me/clan") {
      if (method === "GET") return ok(state.user.primary_guild ?? null);
      if (!["PUT", "PATCH"].includes(method))
        return fail(405, "Unsupported method");
      if (typeof body.identity_enabled !== "boolean")
        return fail(400, "identity_enabled must be boolean");
      const guild = context.guildById(body.identity_guild_id);
      if (
        body.identity_enabled &&
        (!guild ||
          !context.identity.available(guild) ||
          !context.identity.profile(guild).tag)
      )
        return fail(
          400,
          "Choose a joined guild with an active Server Tag powerup",
        );
      context.accounts.actor().guildIdentityPreference = {
        guild_id: guild?.id ?? null,
        enabled: body.identity_enabled,
      };
      state.user.primary_guild = guild
        ? {
            identity_guild_id: guild.id,
            identity_enabled: body.identity_enabled,
            tag: context.identity.profile(guild).tag,
            badge: context.identity.profile(guild).badge_hash,
          }
        : null;
      for (const shared of state.guilds) {
        member(shared).user = publicUser({ id: state.user.id });
        context.emit("GUILD_MEMBER_UPDATE", {
          ...member(shared),
          guild_id: shared.id,
        });
      }
      commit("USER_UPDATE", state.user);
      return ok(state.user);
    }
    if (path === "/users/@me/profile") {
      const account = context.accounts.actor();
      if (method === "PATCH") {
        if (
          body.bio !== undefined &&
          (typeof body.bio !== "string" || body.bio.length > 190)
        )
          return fail(400, "Bio must contain at most 190 characters");
        Object.assign(
          account.userProfile,
          allowed(body, [
            "bio",
            "pronouns",
            "accent_color",
            "theme_colors",
            "banner",
          ]),
        );
        Object.assign(
          state.user,
          allowed(body, ["bio", "accent_color", "banner"]),
        );
        commit("USER_UPDATE", state.user);
      }
      return ok(profile(publicUser({ id: state.user.id }), account));
    }
    if ((match = path.match(/^\/users\/@me\/notes\/(\d+)$/))) {
      const account = context.accounts.actor();
      if (!context.accounts.find(match[1]))
        return fail(404, "Unknown user", 10013);
      if (method === "PUT" || method === "PATCH") {
        if (typeof body.note !== "string" || body.note.length > 256)
          return fail(400, "Invalid note");
        Object.defineProperty(account.notes, match[1], {
          value: body.note,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        commit("USER_NOTE_UPDATE", { id: match[1], note: body.note });
        return empty();
      }
      if (method === "DELETE") {
        delete account.notes[match[1]];
        commit("USER_NOTE_UPDATE", { id: match[1], note: "" });
        return empty();
      }
      return ok({ note: account.notes[match[1]] ?? "" });
    }
    if (path === "/users/@me/saved-messages") {
      const account = context.accounts.actor();
      return ok({
        saved_messages: account.savedMessages.filter(
          (item) => !!context.channelById(item.channel_id),
        ),
        has_more: false,
      });
    }
    if ((match = path.match(/^\/users\/@me\/saved-messages\/(\d+)$/))) {
      const account = context.accounts.actor();
      if (method === "DELETE") {
        account.savedMessages = account.savedMessages.filter(
          (item) => item.id !== match[1],
        );
        context.save();
        return empty();
      }
      const channel = context.channelById(body.channel_id);
      const message =
        channel &&
        context.messageList(channel.id).find((item) => item.id === match[1]);
      if (!message) return fail(404, "Unknown message", 10008);
      if (!account.savedMessages.some((item) => item.id === message.id))
        account.savedMessages.push({
          id: message.id,
          channel_id: channel.id,
          saved_at: new Date().toISOString(),
        });
      context.save();
      return ok(account.savedMessages.find((item) => item.id === message.id));
    }
    if (path === "/users/@me") {
      if (method === "PATCH") {
        Object.assign(
          state.user,
          allowed(body, [
            "username",
            "global_name",
            "bio",
            "accent_color",
            "avatar",
            "banner",
          ]),
        );
        for (const guild of state.guilds)
          if (member(guild)) member(guild).user = clone(state.user);
        commit("USER_UPDATE", state.user);
      }
      return ok(state.user);
    }
    if ((match = path.match(/^\/users\/(\d+)(\/profile)?$/))) {
      const user = publicUser({ id: match[1] });
      if (!user) return fail(404, "Unknown user", 10013);
      return ok(
        match[2] ? profile(user, context.accounts.find(user.id)) : user,
      );
    }
    if (path === "/users/@me/settings") {
      if (method === "PATCH") {
        Object.assign(state.settings, body);
        commit("USER_SETTINGS_UPDATE", state.settings);
      }
      return ok(state.settings);
    }
    if ((match = path.match(/^\/users\/@me\/settings-proto\/(\d+)$/))) {
      if (method === "PATCH") {
        state.settingsProto[match[1]] = String(body.settings ?? "");
        commit("USER_SETTINGS_PROTO_UPDATE", {
          settings: { type: Number(match[1]), proto: body.settings },
          partial: true,
        });
      }
      return ok({ settings: state.settingsProto[match[1]] ?? "" });
    }
    if (path === "/users/@me/guilds")
      return ok(state.guilds.map((guild) => context.accounts.viewGuild(guild)));
    return false;
  };
}
