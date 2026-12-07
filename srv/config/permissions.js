export const permissions = {
  CREATE_INVITE: 1n,
  KICK_MEMBERS: 2n,
  BAN_MEMBERS: 4n,
  ADMINISTRATOR: 8n,
  MANAGE_CHANNELS: 16n,
  MANAGE_GUILD: 32n,
  ADD_REACTIONS: 64n,
  VIEW_AUDIT_LOG: 128n,
  VIEW_CHANNEL: 1024n,
  SEND_MESSAGES: 2048n,
  MANAGE_MESSAGES: 8192n,
  ATTACH_FILES: 32768n,
  READ_MESSAGE_HISTORY: 65536n,
  CONNECT: 1048576n,
  SPEAK: 2097152n,
  MUTE_MEMBERS: 4194304n,
  DEAFEN_MEMBERS: 8388608n,
  MOVE_MEMBERS: 16777216n,
  CHANGE_NICKNAME: 67108864n,
  MANAGE_NICKNAMES: 134217728n,
  MANAGE_ROLES: 268435456n,
  MANAGE_WEBHOOKS: 536870912n,
  MANAGE_EXPRESSIONS: 1073741824n,
  MODERATE_MEMBERS: 1099511627776n,
};

export const validPermissions = (value) =>
  typeof value === "string" && /^\d{1,24}$/.test(value);

export function effectivePermissions(guild, userId, channel) {
  const member = guild.members.find((item) => item.user.id === userId);
  if (!member) return 0n;
  if (guild.owner_id === userId) return (1n << 64n) - 1n;
  const roles = guild.roles.filter(
    (role) => role.id === guild.id || member.roles.includes(role.id),
  );
  let result = roles.reduce(
    (value, role) => value | BigInt(role.permissions ?? "0"),
    0n,
  );
  if (result & permissions.ADMINISTRATOR) return (1n << 64n) - 1n;
  if (channel) {
    const overwrites = channel.permission_overwrites ?? [];
    const apply = (items) => {
      const deny = items.reduce(
        (value, item) => value | BigInt(item.deny ?? "0"),
        0n,
      );
      const allow = items.reduce(
        (value, item) => value | BigInt(item.allow ?? "0"),
        0n,
      );
      result = (result & ~deny) | allow;
    };
    apply(overwrites.filter((item) => item.id === guild.id));
    apply(
      overwrites.filter(
        (item) =>
          Number(item.type) === 0 &&
          item.id !== guild.id &&
          member.roles.includes(item.id),
      ),
    );
    apply(
      overwrites.filter(
        (item) => Number(item.type) === 1 && item.id === userId,
      ),
    );
  }
  if (Date.parse(member.communication_disabled_until) > Date.now())
    result &= ~(
      permissions.SEND_MESSAGES |
      permissions.SPEAK |
      permissions.ADD_REACTIONS
    );
  return result;
}
