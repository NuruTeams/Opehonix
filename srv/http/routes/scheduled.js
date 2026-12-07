import { permissions } from "../../config/permissions.js";

export function createRoutes(core) {
  return async function handle(request, response, url, path, body, json) {
    const match = path.match(
      /^\/users\/@me\/scheduled-messages(?:\/(\d+)(?:\/(send))?)?$/,
    );
    if (!match) return false;
    const account = core.accounts.actor();
    const ok = (result, status = 200) => {
      json(response, status, result);
      return true;
    };
    const fail = (message, status = 400) => {
      json(response, status, { message, code: 50035 });
      return true;
    };
    const item =
      match[1] &&
      account.scheduledMessages.find((value) => value.id === match[1]);
    if (match[1] && !item) return fail("Unknown scheduled message", 404);
    if (request.method === "GET") return ok(item ?? account.scheduledMessages);
    if (request.method === "DELETE" && item) {
      account.scheduledMessages = account.scheduledMessages.filter(
        (value) => value !== item,
      );
      core.save();
      return ok(null, 204);
    }
    if (match[2] && request.method === "POST") {
      const result = core.scheduled.deliver(account, item);
      return result.error ? fail(result.error) : ok(core.viewMessage(result));
    }
    if (!["POST", "PATCH"].includes(request.method))
      return fail("Unsupported method", 405);
    const channelId = body.channel_id ?? item?.channel_id;
    const channel = core.channelById(channelId);
    if (
      !channel ||
      !core.accounts.hasPermission(channel, permissions.SEND_MESSAGES)
    )
      return fail("Channel is unavailable or sending is not permitted", 403);
    const timestamp =
      body.send_at_timestamp ??
      (body.send_at
        ? Date.parse(body.send_at) / 1000
        : item?.send_at_timestamp);
    if (
      !Number.isFinite(timestamp) ||
      timestamp * 1000 <= core.scheduled.now() ||
      timestamp * 1000 > core.scheduled.now() + 365 * 86400000
    )
      return fail("Scheduled time must be in the next year");
    const args =
      body.create_args ??
      (body.content !== undefined
        ? { content: body.content }
        : item?.create_args);
    if (
      !args ||
      typeof args.content !== "string" ||
      !args.content.trim() ||
      args.content.length > 4000
    )
      return fail("A message with at most 4000 characters is required");
    if (body.attachment_uploads?.length || args.attachments?.length)
      return fail("Scheduled attachment uploads are not supported");
    const result = item ?? {
      id: core.id(),
      channel_id: channelId,
      created_at: new Date(core.scheduled.now()).toISOString(),
    };
    Object.assign(result, {
      scheduled_message_id: result.id,
      channel_id: channelId,
      send_at_timestamp: timestamp,
      create_args: core.allowed(args, [
        "content",
        "flags",
        "message_reference",
      ]),
      attachment_uploads: [],
      message_preview: {
        content: args.content,
        author: core.publicUser({ id: account.user.id }),
        channel_id: channelId,
      },
      status: "pending",
    });
    delete result.error;
    if (!item) account.scheduledMessages.push(result);
    core.save();
    return ok(result);
  };
}
