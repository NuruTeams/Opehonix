import { experiments } from "../config/seed.js";

export function ready(core, sessionId) {
  core.billing.sync();
  return {
    v: 9,
    user: core.state.user,
    users: [core.state.user],
    experiments,
    session_id: sessionId,
    resume_gateway_url: "ws://127.0.0.1:3004",
    guilds: core.state.guilds.map((guild) => core.accounts.viewGuild(guild)),
    private_channels: core.state.privateChannels.map((channel) =>
      core.accounts.viewChannel(channel),
    ),
    relationships: core.state.relationships,
    presences: [],
    sessions: [],
    tutorial: null,
    country_code: "US",
    user_settings: core.state.settings,
    user_guild_settings: {
      version: 0,
      partial: false,
      entries: core.state.guildSettings,
    },
    read_state: { version: 0, partial: false, entries: core.state.readStates },
    guild_join_requests: [],
    connected_accounts: [],
    friend_suggestion_count: 0,
    notification_settings: {},
    api_code_version: 1,
    auth_session_id_hash: "local",
    analytics_token: "local",
    merged_members: core.state.guilds.map((guild) => guild.members),
  };
}
