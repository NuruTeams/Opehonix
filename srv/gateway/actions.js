export function handleGatewayActions(packet, client, core) {
  const { state, emit, save, guildById } = core;
  if (packet.op === 4) {
    const error = core.voice.join(packet.d, client);
    if (error)
      client.dispatch("VOICE_STATE_UPDATE", {
        guild_id: packet.d?.guild_id ?? null,
        channel_id: null,
        user_id: core.accounts.currentId(),
        session_id: client.sessionId,
        deaf: false,
        mute: false,
        self_deaf: false,
        self_mute: false,
        self_video: false,
        self_stream: false,
        suppress: false,
        request_to_speak_timestamp: null,
      });
  }
  if (packet.op === 3) {
    const status = packet.d?.status ?? "online";
    state.settings.status = status;
    emit("PRESENCE_UPDATE", {
      user: state.user,
      status,
      activities: packet.d?.activities ?? [],
      client_status: { desktop: status },
      _audience: core.accounts.database.accounts
        .filter(
          (account) =>
            account.user.id === state.user.id ||
            account.relationships.some(
              (item) => item.id === state.user.id && item.type === 1,
            ) ||
            core.accounts.database.guilds.some(
              (guild) =>
                core.accounts.memberOf(guild) &&
                core.accounts.memberOf(guild, account.user.id),
            ),
        )
        .map((account) => account.user.id),
    });
    save();
  }
  if (packet.op === 8) {
    const guild = guildById(packet.d?.guild_id);
    if (guild)
      client.dispatch("GUILD_MEMBERS_CHUNK", {
        guild_id: guild.id,
        members: guild.members
          .filter(
            (member) =>
              !packet.d?.user_ids || packet.d.user_ids.includes(member.user.id),
          )
          .filter(
            (member) =>
              !packet.d?.query ||
              member.user.username
                .toLowerCase()
                .startsWith(packet.d.query.toLowerCase()),
          )
          .slice(0, Math.min(1000, Number(packet.d?.limit) || 1000)),
        chunk_index: 0,
        chunk_count: 1,
        not_found: [],
        nonce: packet.d?.nonce,
      });
  }
  if (packet.op === 14 || packet.op === 37) {
    const subscriptions =
      packet.op === 37
        ? (packet.d?.subscriptions ?? {})
        : { [packet.d?.guild_id]: packet.d };
    for (const [guildId, subscription] of Object.entries(subscriptions)) {
      const guild = guildById(guildId);
      if (!guild) continue;
      client.dispatch("GUILD_MEMBER_LIST_UPDATE", {
        guild_id: guild.id,
        id: "everyone",
        member_count: guild.members.length,
        online_count: guild.members.length,
        groups: [{ id: "online", count: guild.members.length }],
        ops: [
          {
            op: "SYNC",
            range: [0, 99],
            items: [
              { group: { id: "online", count: guild.members.length } },
              ...guild.members.map((entry) => ({
                member: {
                  ...entry,
                  presence: {
                    user: entry.user,
                    status: "online",
                    activities: [],
                    client_status: { desktop: "online" },
                  },
                },
              })),
            ],
          },
        ],
      });
    }
  }
}
