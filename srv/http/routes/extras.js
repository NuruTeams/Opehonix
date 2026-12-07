export function createRoutes(context) {
  const { state, save, commit, guildById, channelById } = context;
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
    if (path === "/applications/public") return ok([]);
    if ((match = path.match(/^\/applications\/(\d+)\/public$/)))
      return ok({
        id: match[1],
        name: "Phoenix Local",
        description: "Local laboratory application",
        icon: null,
        bot_public: false,
        bot_require_code_grant: false,
        flags: 0,
        type: 1,
        verify_key: "",
      });
    if (path === "/users/@me/virtual-currency/balance")
      return ok({ balance: 0, amount: 0 });
    if (path === "/users/@me/scheduled-events")
      return ok({
        guild_scheduled_event_count: state.guilds.reduce(
          (count, guild) => count + (guild.scheduled_events?.length ?? 0),
          0,
        ),
        guild_scheduled_event_exception_counts: {},
      });
    if (path === "/users/@me/custom-themes") {
      const account = context.accounts.actor();
      account.customThemes ??= [];
      if (method === "POST") {
        if (typeof body.name !== "string" || body.name.length > 100)
          return fail(400, "Invalid theme name");
        const theme = {
          ...context.allowed(body, ["name", "colors", "gradient", "theme"]),
          id: context.id(),
        };
        account.customThemes.push(theme);
        save();
        return ok(theme);
      }
      return ok({ custom_themes: account.customThemes });
    }
    if ((match = path.match(/^\/users\/@me\/custom-themes\/(\d+)$/))) {
      const account = context.accounts.actor();
      const theme = account.customThemes?.find((item) => item.id === match[1]);
      if (!theme) return fail(404, "Unknown theme");
      if (method === "DELETE") {
        account.customThemes = account.customThemes.filter(
          (item) => item !== theme,
        );
        save();
        return empty();
      }
      if (method === "PATCH") {
        Object.assign(
          theme,
          context.allowed(body, ["name", "colors", "gradient", "theme"]),
        );
        save();
      }
      return ok(theme);
    }
    if (path === "/collectibles-shop")
      return ok({ categories: [], products: [] });
    if (path === "/collectibles-categories/v2") return ok({ categories: [] });
    if (path === "/gifs/trending") return ok({ categories: [], gifs: [] });
    if (path === "/gifs/search") return ok([]);
    if (path === "/safety-hub/@me")
      return ok({ classifications: [], account_standing: { state: 0 } });
    if (path === "/family-center/@me")
      return ok({ linked_users: [], teen_audit_log: null });
    if (path === "/auth/sessions") return ok({ user_sessions: [] });
    if (path === "/quests/decision") return ok({ quest_decisions: [] });
    if (path === "/storefront/promotions") return ok([]);
    if (path === "/users/@me/widgets/suggested-games")
      return ok({ suggested_games: [], suggested_wishlist_games: [] });
    if (/^\/users\/\d+\/application-identities$/.test(path)) return ok([]);
    if (/^\/users\/@me\/badges\//.test(path)) return ok({ badges: [] });
    if (
      /^\/guilds\/\d+\/migrate-command-scope$/.test(path) &&
      method === "POST"
    )
      return empty();
    if (/^\/guilds\/\d+\/powerups$/.test(path))
      return ok({ powerups: [], entitlements: [] });
    if (/^\/guilds\/\d+\/templates$/.test(path)) return ok([]);
    if (/^\/guilds\/\d+\/discovery-metadata$/.test(path))
      return ok({ categories: [], keywords: [], primary_category_id: 0 });
    if (path === "/beaker" && method === "POST") return empty();
    if ((match = path.match(/^\/invites\/([a-zA-Z0-9]+)$/))) {
      const invite = state.invites.find((item) => item.code === match[1]);
      if (!invite) return fail(404, "Unknown invite", 10006);
      if (
        invite.max_age &&
        Date.parse(invite.created_at) + invite.max_age * 1000 < Date.now()
      )
        return fail(404, "Expired invite", 10006);
      if (method === "DELETE") {
        const guild = guildById(invite.guild_id);
        if (!guild || guild.owner_id !== state.user.id)
          return fail(403, "Cannot remove invite");
        state.invites = state.invites.filter((item) => item !== invite);
        commit("INVITE_DELETE", invite);
        return empty();
      }
      if (method === "POST") {
        if (invite.max_uses && invite.uses >= invite.max_uses)
          return fail(404, "Invite exhausted", 10006);
        invite.uses++;
        save();
      }
      return ok({
        ...invite,
        guild: guildById(invite.guild_id),
        channel: channelById(invite.channel_id),
      });
    }
    if (path === "/dismissible-content/arbitrate") return ok({ winners: [] });
    if (path === "/users/@me/meaningfully-online") return empty();
    if (
      [
        "/oauth2/tokens",
        "/widget-configs/featured",
        "/storefront/recommended-items",
        "/users/@me/collectibles-purchases",
      ].includes(path)
    )
      return ok([]);
    if (/^\/content-inventory\/users\/\d+\/outbox$/.test(path))
      return ok({ entries: [] });
    return false;
  };
}
