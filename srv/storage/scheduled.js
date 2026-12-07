import { permissions } from "../config/permissions.js";

export function createScheduled(core, options = {}) {
  const now = options.now ?? Date.now;
  function deliver(account, item) {
    return core.accounts.run(account.user.id, () => {
      const channel = core.channelById(item.channel_id);
      if (
        !channel ||
        !core.accounts.hasPermission(channel, permissions.SEND_MESSAGES)
      )
        return { error: "Channel is unavailable or sending is not permitted" };
      const result = core.makeMessage(channel, {
        ...item.create_args,
        nonce: `scheduled-${item.id}`,
      });
      if (result.error) return result;
      account.scheduledMessages = account.scheduledMessages.filter(
        (value) => value.id !== item.id,
      );
      core.save();
      return result;
    });
  }
  function tick() {
    for (const account of core.accounts.database.accounts) {
      for (const item of [...account.scheduledMessages]) {
        if (item.status !== "pending" || item.send_at_timestamp * 1000 > now())
          continue;
        const result = deliver(account, item);
        if (result.error) {
          item.status = "failed";
          item.error = result.error;
          core.save();
        }
      }
    }
  }
  return { now, deliver, tick };
}
