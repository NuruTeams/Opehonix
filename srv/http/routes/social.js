export function createRoutes(core) {
  const { accounts, save, emit, publicUser } = core;
  function notify(userId, event, data) {
    emit(event, { ...data, _audience: [userId] });
  }
  function setRelation(userId, targetId, type) {
    const account = accounts.find(userId);
    account.relationships = account.relationships.filter(
      (item) => item.id !== targetId,
    );
    const relation = {
      id: targetId,
      type,
      user: publicUser({ id: targetId }),
      nickname: null,
    };
    if (type) account.relationships.push(relation);
    notify(userId, type ? "RELATIONSHIP_ADD" : "RELATIONSHIP_REMOVE", relation);
  }
  return async function handle(request, response, url, path, body, json) {
    const me = accounts.currentId();
    const method = request.method;
    let match;
    if (path === "/users/@me/relationships" && method === "GET") {
      json(response, 200, accounts.actor().relationships);
      return true;
    }
    if (
      path === "/users/@me/relationships" ||
      (match = path.match(/^\/users\/@me\/relationships\/(\d+)$/))
    ) {
      const target = match
        ? accounts.find(match[1])
        : accounts.database.accounts.find(
            (item) =>
              item.user.username.toLowerCase() ===
              String(body.username ?? "").toLowerCase(),
          );
      if (!target || target.user.id === me) {
        json(response, 400, { message: "Unknown friend", code: 10013 });
        return true;
      }
      const other = target.user.id;
      const current = accounts
        .actor()
        .relationships.find((item) => item.id === other);
      if (method === "DELETE") {
        setRelation(me, other, 0);
        if (
          current?.type !== 2 &&
          !target.relationships.some(
            (item) => item.id === me && item.type === 2,
          )
        )
          setRelation(other, me, 0);
      } else if (method === "PATCH" && current) {
        current.nickname = body.nickname ?? current.nickname;
        notify(me, "RELATIONSHIP_UPDATE", current);
      } else if (current?.type === 1 && body.type !== 2) {
        json(response, 204, null);
        return true;
      } else if (body.type === 2) {
        setRelation(me, other, 2);
        setRelation(other, me, 0);
      } else if (
        current?.type === 3 ||
        target.relationships.some((item) => item.id === me && item.type === 4)
      ) {
        setRelation(me, other, 1);
        setRelation(other, me, 1);
      } else {
        if (
          target.relationships.some((item) => item.id === me && item.type === 2)
        ) {
          json(response, 403, { message: "Cannot add friend" });
          return true;
        }
        setRelation(me, other, 4);
        setRelation(other, me, 3);
      }
      save();
      json(response, 204, null);
      return true;
    }
    if (
      (match = path.match(/^\/invites\/([a-zA-Z0-9]+)$/)) &&
      method === "POST"
    ) {
      const invite = accounts.database.invites.find(
        (item) => item.code === match[1],
      );
      const guild = accounts.database.guilds.find(
        (item) => item.id === invite?.guild_id,
      );
      if (
        !invite ||
        !guild ||
        guild.bans?.some((ban) => ban.user.id === me) ||
        (invite.max_uses && invite.uses >= invite.max_uses) ||
        (invite.max_age &&
          Date.parse(invite.created_at) + invite.max_age * 1000 < Date.now())
      ) {
        json(response, 404, {
          message: "Unknown or expired invite",
          code: 10006,
        });
        return true;
      }
      if (!accounts.memberOf(guild)) {
        const member = {
          user: core.publicUser({ id: accounts.currentId() }),
          roles: [],
          nick: null,
          joined_at: new Date().toISOString(),
          deaf: false,
          mute: false,
          flags: 0,
        };
        guild.members.push(member);
        guild.member_count = guild.members.length;
        accounts.actor().settings.guild_positions.push(guild.id);
        emit("GUILD_MEMBER_ADD", { guild_id: guild.id, ...member });
        notify(me, "GUILD_CREATE", guild);
        invite.uses++;
      }
      save();
      json(response, 200, {
        ...invite,
        guild,
        channel: guild.channels.find((item) => item.id === invite.channel_id),
      });
      return true;
    }
    return false;
  };
}
