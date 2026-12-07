import { permissions } from "../../config/permissions.js";

export function createRoutes(core) {
  return async function handle(request, response, url, path, body, json) {
    const ok = (data, status = 200) => {
      json(response, status, data);
      return true;
    };
    const fail = (message, status = 400) =>
      ok({ code: status === 403 ? 50013 : 50035, message }, status);
    if (path === "/voice/regions" || /^\/guilds\/\d+\/regions$/.test(path))
      return ok([
        {
          id: "local",
          name: "Phoenix Local",
          optimal: true,
          deprecated: false,
          custom: false,
        },
      ]);
    const match = path.match(/^\/guilds\/(\d+)\/voice-states\/(\d+|@me)$/);
    if (!match) return false;
    const guild = core.guildById(match[1]);
    if (!guild) return fail("Unknown guild", 404);
    const userId = match[2] === "@me" ? core.accounts.currentId() : match[2];
    const state = core.voice
      .states(guild.id)
      .find((item) => item.user_id === userId);
    if (!state) return fail("User is not connected to voice", 404);
    if (request.method === "GET") return ok(state);
    if (request.method !== "PATCH") return fail("Unsupported method", 405);
    if (
      userId !== core.accounts.currentId() &&
      !core.accounts.hasPermission(guild, permissions.MUTE_MEMBERS)
    )
      return fail("Missing permissions", 403);
    if (body.suppress !== undefined && typeof body.suppress !== "boolean")
      return fail("Invalid suppress state");
    if (
      body.suppress === false &&
      !core.accounts.hasPermission(guild, permissions.MUTE_MEMBERS)
    )
      return fail("Only a moderator can unsuppress speakers", 403);
    if (
      body.request_to_speak_timestamp !== undefined &&
      body.request_to_speak_timestamp !== null &&
      !Number.isFinite(Date.parse(body.request_to_speak_timestamp))
    )
      return fail("Invalid request timestamp");
    core.voice.moderate(
      userId,
      core.allowed(body, ["suppress", "request_to_speak_timestamp"]),
    );
    return ok(null, 204);
  };
}
