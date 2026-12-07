import { validPermissions } from "./permissions.js";

export const tierBitrates = [96000, 128000, 256000, 384000];
export const editableFeatures = [
  "COMMUNITY",
  "NEWS",
  "INVITES_DISABLED",
  "RAID_ALERTS_DISABLED",
  "GUESTS_ENABLED",
];

export function validateGuildPatch(core, guild, body) {
  if (
    body.name !== undefined &&
    (typeof body.name !== "string" ||
      !body.name.trim() ||
      body.name.length > 100)
  )
    return "Guild name must contain 1–100 characters";
  if (
    body.description !== undefined &&
    body.description !== null &&
    (typeof body.description !== "string" || body.description.length > 300)
  )
    return "Description must contain at most 300 characters";
  for (const [key, maximum] of Object.entries({
    verification_level: 4,
    explicit_content_filter: 2,
    default_message_notifications: 1,
    system_channel_flags: 63,
  }))
    if (
      body[key] !== undefined &&
      (!Number.isInteger(body[key]) || body[key] < 0 || body[key] > maximum)
    )
      return `Invalid ${key}`;
  if (
    body.afk_timeout !== undefined &&
    ![60, 300, 900, 1800, 3600].includes(body.afk_timeout)
  )
    return "Invalid AFK timeout";
  for (const key of [
    "afk_channel_id",
    "system_channel_id",
    "rules_channel_id",
    "public_updates_channel_id",
    "safety_alerts_channel_id",
  ])
    if (
      body[key] !== undefined &&
      body[key] !== null &&
      !guild.channels.some(
        (channel) =>
          channel.id === body[key] &&
          (key === "afk_channel_id"
            ? channel.type === 2
            : [0, 5].includes(channel.type)),
      )
    )
      return `Invalid ${key}`;
  if (
    body.premium_progress_bar_enabled !== undefined &&
    typeof body.premium_progress_bar_enabled !== "boolean"
  )
    return "premium_progress_bar_enabled must be boolean";
  if (
    body.preferred_locale !== undefined &&
    (typeof body.preferred_locale !== "string" ||
      !/^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(body.preferred_locale))
  )
    return "Invalid locale";
  if (
    body.owner_id !== undefined &&
    (guild.owner_id !== core.accounts.currentId() ||
      !core.accounts.memberOf(guild, body.owner_id))
  )
    return "Only the owner can transfer ownership to an existing member";
  if (
    body.features !== undefined &&
    (!Array.isArray(body.features) ||
      body.features.some(
        (feature) =>
          typeof feature !== "string" ||
          (!editableFeatures.includes(feature) &&
            !guild.features.includes(feature)),
      ))
  )
    return "Invalid guild features";
  if (
    body.features?.includes("COMMUNITY") &&
    (!(body.rules_channel_id ?? guild.rules_channel_id) ||
      !(body.public_updates_channel_id ?? guild.public_updates_channel_id))
  )
    return "Community requires rules and public updates channels";
  return null;
}

export function validateChannelPatch(guild, body, channel) {
  const type = channel?.type ?? body.type ?? 0;
  if (![0, 2, 4, 5, 13, 15].includes(type)) return "Unsupported channel type";
  if (
    body.name !== undefined &&
    (typeof body.name !== "string" ||
      !body.name.trim() ||
      body.name.length > 100)
  )
    return "Channel name must contain 1–100 characters";
  if (
    body.topic !== undefined &&
    body.topic !== null &&
    (typeof body.topic !== "string" || body.topic.length > 4096)
  )
    return "Invalid topic";
  if (
    body.parent_id !== undefined &&
    body.parent_id !== null &&
    !guild.channels.some(
      (item) =>
        item.id === body.parent_id &&
        item.type === 4 &&
        item.id !== channel?.id,
    )
  )
    return "Unknown category";
  for (const [key, maximum] of Object.entries({
    user_limit: 99,
    rate_limit_per_user: 21600,
  }))
    if (
      body[key] !== undefined &&
      (!Number.isInteger(body[key]) || body[key] < 0 || body[key] > maximum)
    )
      return `Invalid ${key}`;
  if (
    body.bitrate !== undefined &&
    (!Number.isInteger(body.bitrate) ||
      body.bitrate < 8000 ||
      body.bitrate > tierBitrates[guild.premium_tier ?? 0])
  )
    return "Bitrate exceeds the guild boost tier";
  if (
    body.video_quality_mode !== undefined &&
    ![1, 2].includes(body.video_quality_mode)
  )
    return "Invalid video quality mode";
  if (
    body.rtc_region !== undefined &&
    body.rtc_region !== null &&
    body.rtc_region !== "local"
  )
    return "Only the local voice region is supported";
  if (body.nsfw !== undefined && typeof body.nsfw !== "boolean")
    return "nsfw must be boolean";
  if (
    body.permission_overwrites !== undefined &&
    (!Array.isArray(body.permission_overwrites) ||
      body.permission_overwrites.length > 100 ||
      body.permission_overwrites.some(
        (item) =>
          !item ||
          ![0, 1].includes(Number(item.type)) ||
          !/^\d+$/.test(item.id) ||
          !validPermissions(item.allow ?? "0") ||
          !validPermissions(item.deny ?? "0"),
      ))
  )
    return "Invalid permission overwrites";
  if (
    body.available_tags !== undefined &&
    (!Array.isArray(body.available_tags) ||
      body.available_tags.length > 20 ||
      body.available_tags.some(
        (tag) =>
          !tag ||
          typeof tag.name !== "string" ||
          !tag.name.trim() ||
          tag.name.length > 20 ||
          (tag.moderated !== undefined && typeof tag.moderated !== "boolean"),
      ) ||
      new Set(body.available_tags.map((tag) => tag.name.trim().toLowerCase()))
        .size !== body.available_tags.length)
  )
    return "Invalid forum tags";
  if (body.available_tags && type !== 15) return "Tags require a forum channel";
  return null;
}

export function channelFields(core, body) {
  const data = core.allowed(body, [
    "name",
    "topic",
    "position",
    "parent_id",
    "nsfw",
    "rate_limit_per_user",
    "permission_overwrites",
    "bitrate",
    "user_limit",
    "rtc_region",
    "video_quality_mode",
    "default_auto_archive_duration",
    "default_sort_order",
    "default_forum_layout",
  ]);
  if (body.available_tags)
    data.available_tags = body.available_tags.map((tag) => ({
      id: tag.id ?? core.id(),
      name: tag.name.trim(),
      moderated: tag.moderated ?? false,
      emoji_id: tag.emoji_id ?? null,
      emoji_name: tag.emoji_name ?? null,
    }));
  return data;
}
