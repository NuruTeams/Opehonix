import { permissions } from "../../config/permissions.js";
import { serverTag, tagListing } from "../../config/powerups.js";

export function createRoutes(core) {
  return async function handle(request, response, url, path, body, json) {
    const ok = (data, status = 200) => {
      json(response, status, data);
      return true;
    };
    const fail = (message, status = 400) =>
      ok({ message, code: status === 403 ? 50013 : 50035 }, status);
    if (
      path === `/store/published-listings/skus/${serverTag.id}` &&
      request.method === "GET"
    )
      return ok(tagListing());
    const match = path.match(
      /^\/guilds\/(\d+)\/(powerups|entitlements)(?:\/(\d+|catalog))?$/,
    );
    if (!match) return false;
    const guild = core.guildById(match[1]);
    if (!guild) return fail("Unknown guild", 404);
    if (match[2] === "entitlements") {
      if (request.method !== "GET") return fail("Unsupported method", 405);
      return ok(core.identity.entitlements(guild));
    }
    if (request.method === "GET") {
      const listing = tagListing();
      if (match[3] === "catalog") return ok([listing]);
      return ok({
        guild_id: guild.id,
        catalog: [listing],
        entitlements: core.identity.entitlements(guild),
        boost_count: {
          available:
            guild.premium_boost_allocation?.levels ??
            guild.premium_subscription_count,
          spent: guild.premium_boost_allocation?.tag ?? 0,
          is_loading: false,
        },
        enabled: guild.tag_powerup?.enabled ?? false,
        active: core.identity.available(guild),
        required_boost_count: serverTag.cost,
      });
    }
    if (!["PUT", "POST", "PATCH", "DELETE"].includes(request.method))
      return fail("Unsupported method", 405);
    if (!core.accounts.hasPermission(guild, permissions.MANAGE_GUILD))
      return fail("Missing permissions", 403);
    if ((match[3] ?? body.sku_id) !== serverTag.id)
      return fail("Unknown powerup");
    const enabled =
      request.method === "DELETE" ? false : (body.enabled ?? true);
    if (typeof enabled !== "boolean") return fail("enabled must be boolean");
    const error = core.identity.toggle(guild, enabled);
    if (error) return fail(error);
    return ok(core.identity.entitlements(guild));
  };
}
