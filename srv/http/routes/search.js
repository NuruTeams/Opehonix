export function createRoutes(core) {
  return async function handle(request, response, url, path, body, json) {
    const match = path.match(/^\/(guilds|channels)\/(\d+)\/messages\/search$/);
    if (!match) return false;
    const entity =
      match[1] === "guilds"
        ? core.guildById(match[2])
        : core.channelById(match[2]);
    if (!entity) {
      json(response, 404, { message: "Unknown search target", code: 10003 });
      return true;
    }
    const channels = (
      match[1] === "guilds" ? entity.channels : [entity]
    ).filter((channel) => core.accounts.channelAccess(channel));
    let messages = channels.flatMap((channel) => core.messageList(channel.id));
    const content = (url.searchParams.get("content") ?? "").toLowerCase();
    const authorId = url.searchParams.get("author_id");
    const channelId = url.searchParams.get("channel_id");
    if (content)
      messages = messages.filter((message) =>
        message.content.toLowerCase().includes(content),
      );
    if (authorId)
      messages = messages.filter((message) => message.author.id === authorId);
    if (channelId)
      messages = messages.filter((message) => message.channel_id === channelId);
    if (url.searchParams.get("has") === "file")
      messages = messages.filter((message) => message.attachments.length);
    messages.sort((left, right) =>
      BigInt(left.id) > BigInt(right.id) ? -1 : 1,
    );
    const offset = Math.max(
      0,
      Number(url.searchParams.get("offset") ?? 0) || 0,
    );
    json(response, 200, {
      total_results: messages.length,
      analytics_id: "local-search",
      doing_deep_historical_index: false,
      messages: messages
        .slice(offset, offset + 25)
        .map((message) => [{ ...core.viewMessage(message), hit: true }]),
    });
    return true;
  };
}
