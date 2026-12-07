import { randomBytes } from "node:crypto";
import { permissions, validPermissions } from "../../config/permissions.js";
import {
  validateChannelPatch,
  channelFields,
} from "../../config/guild-settings.js";

export function createRoutes(context) {
  const {
    state,
    tickets,
    id,
    save,
    commit,
    emit,
    guildById,
    channelById,
    member,
    publicUser,
    messageList,
    updateLastMessage,
    removeChannel,
    makeMessage,
    allowed,
    MAX_FILE,
  } = context;
  return async function handle(request, response, url, path, body, json, raw) {
    const method = request.method;
    const ok = (data) => {
      json(response, 200, data);
      return true;
    };
    const empty = () => {
      json(response, 204, null);
      return true;
    };
    const fail = (status, message, code = 50035) => {
      json(response, status, { code, message });
      return true;
    };
    let match;
    if (path === "/users/@me/channels") {
      if (method === "POST") {
        const requested = body.recipients ?? [body.recipient_id];
        const recipientIds = Array.isArray(requested)
          ? [...new Set(requested.map(String))]
          : [];
        if (
          !recipientIds.length ||
          recipientIds.some((value) => !/^\d+$/.test(String(value)))
        )
          return fail(400, "Invalid recipient");
        if (recipientIds.some((value) => !context.accounts.find(String(value))))
          return fail(404, "Unknown recipient");
        if (
          recipientIds.some(
            (value) =>
              context.accounts
                .actor()
                .relationships.some(
                  (relation) => relation.id === value && relation.type === 2,
                ) ||
              context.accounts
                .find(value)
                .relationships.some(
                  (relation) =>
                    relation.id === state.user.id && relation.type === 2,
                ),
          )
        )
          return fail(403, "Cannot open a conversation with a blocked user");
        const existing = state.privateChannels.find(
          (channel) =>
            channel.type === 1 &&
            [
              channel.owner_id,
              ...channel.recipients.map((user) => user.id),
            ].includes(recipientIds[0]),
        );
        if (existing && recipientIds.length === 1)
          return ok(context.accounts.viewChannel(existing));
        const channel = {
          id: id(),
          type: recipientIds.length > 1 ? 3 : 1,
          recipients: recipientIds.map((value) =>
            publicUser({ id: String(value) }),
          ),
          last_message_id: null,
          owner_id: state.user.id,
          name: body.name ?? null,
          icon: null,
        };
        context.accounts.database.privateChannels.push(channel);
        commit("CHANNEL_CREATE", channel);
        return ok(context.accounts.viewChannel(channel));
      }
      return ok(
        state.privateChannels.map((channel) =>
          context.accounts.viewChannel(channel),
        ),
      );
    }
    if (path === "/users/@me/relationships") return ok(state.relationships);
    if ((match = path.match(/^\/users\/@me\/relationships\/(\d+)$/))) {
      if (method === "DELETE") {
        state.relationships = state.relationships.filter(
          (item) => item.id !== match[1],
        );
        commit("RELATIONSHIP_REMOVE", { id: match[1], type: 1 });
        return empty();
      }
      const relation = {
        id: match[1],
        type: body.type ?? 1,
        user: publicUser({ id: match[1] }),
        nickname: null,
      };
      state.relationships = state.relationships.filter(
        (item) => item.id !== relation.id,
      );
      state.relationships.push(relation);
      commit("RELATIONSHIP_ADD", relation);
      return empty();
    }
    if ((match = path.match(/^\/channels\/(\d+)(?:\/(.*))?$/))) {
      const channel = channelById(match[1]);
      if (!channel || !context.accounts.channelAccess(channel))
        return fail(404, "Unknown channel", 10003);
      const suffix = match[2] ?? "";
      if (
        !suffix &&
        ["PATCH", "DELETE"].includes(method) &&
        channel.guild_id &&
        !context.accounts.hasPermission(channel, permissions.MANAGE_CHANNELS)
      )
        return fail(403, "Only the owner can change channels");
      if (channel.guild_id) {
        let required = 0n;
        if (suffix === "messages" && method === "POST")
          required = permissions.SEND_MESSAGES;
        if (suffix === "messages" && method === "GET")
          required = permissions.READ_MESSAGE_HISTORY;
        if (suffix === "attachments")
          required = permissions.ATTACH_FILES | permissions.SEND_MESSAGES;
        if (suffix === "typing") required = permissions.SEND_MESSAGES;
        if (suffix.startsWith("permissions/"))
          required = permissions.MANAGE_ROLES;
        if (suffix.startsWith("pins/") && method !== "GET")
          required = permissions.MANAGE_MESSAGES;
        if (suffix === "invites" && method === "POST")
          required = permissions.CREATE_INVITE;
        if (required && !context.accounts.hasPermission(channel, required))
          return fail(403, "Missing permissions", 50013);
      }
      if (!suffix) {
        if (method === "DELETE") {
          removeChannel(channel);
          return ok(channel);
        }
        if (method === "PATCH") {
          const guild = channel.guild_id && guildById(channel.guild_id);
          if (guild) {
            const error = validateChannelPatch(guild, body, channel);
            if (error) return fail(400, error);
          }
          Object.assign(channel, channelFields(context, body));
          context.voice?.revalidate();
          commit("CHANNEL_UPDATE", channel);
        }
        return ok(channel);
      }
      if (suffix === "attachments" && method === "POST") {
        if (!Array.isArray(body.files) || body.files.length > 10)
          return fail(400, "Invalid files");
        const result = [];
        for (const entry of body.files) {
          const size = Number(entry.file_size);
          if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE)
            return fail(413, "Attachment exceeds 25 MiB");
          const key = randomBytes(24).toString("hex");
          const uploadId = id();
          const filename = String(entry.filename ?? "file")
            .split(/[\\/]/)
            .at(-1)
            .slice(0, 200);
          const ticket = {
            id: uploadId,
            channel_id: channel.id,
            filename,
            size,
            expires: Date.now() + 300000,
            uploaded_filename: `${uploadId}/${filename}`,
          };
          tickets.set(key, ticket);
          result.push({
            id: String(entry.id),
            upload_url: `http://127.0.0.1/upload/${key}`,
            upload_filename: ticket.uploaded_filename,
          });
        }
        save();
        return ok({ attachments: result });
      }
      if (suffix === "messages") {
        if (method === "POST") {
          if (channel.type === 2 || channel.type === 4)
            return fail(400, "Channel does not accept text");
          if (
            !channel.guild_id &&
            channel.recipients.some((recipient) =>
              context.accounts
                .find(recipient.id)
                ?.relationships.some(
                  (relation) =>
                    relation.id === state.user.id && relation.type === 2,
                ),
            )
          )
            return fail(403, "Cannot send to a blocked conversation");
          const message = makeMessage(channel, body);
          return message.error
            ? fail(400, message.error)
            : ok(context.viewMessage(message));
        }
        let list = [...messageList(channel.id)];
        for (const key of ["before", "after"]) {
          const value = url.searchParams.get(key);
          if (value && !/^\d+$/.test(value))
            return fail(400, "Invalid message cursor");
          if (value)
            list = list.filter((item) =>
              key === "before"
                ? BigInt(item.id) < BigInt(value)
                : BigInt(item.id) > BigInt(value),
            );
        }
        list.sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1));
        const limit = Math.max(
          1,
          Math.min(100, Number(url.searchParams.get("limit") ?? 50) || 50),
        );
        return ok(
          list.slice(0, limit).map((message) => context.viewMessage(message)),
        );
      }
      if (suffix === "messages/bulk-delete" && method === "POST") {
        if (
          channel.guild_id &&
          !context.accounts.hasPermission(channel, permissions.MANAGE_MESSAGES)
        )
          return fail(403, "Only owner can bulk delete");
        if (
          !channel.guild_id &&
          messageList(channel.id).some(
            (message) =>
              (body.messages ?? []).includes(message.id) &&
              message.author.id !== state.user.id,
          )
        )
          return fail(403, "Cannot delete another user messages");
        const ids = body.messages ?? [];
        state.messages[channel.id] = messageList(channel.id).filter(
          (message) => !ids.includes(message.id),
        );
        updateLastMessage(channel);
        commit("MESSAGE_DELETE_BULK", {
          ids,
          channel_id: channel.id,
          guild_id: channel.guild_id,
        });
        return empty();
      }
      if ((match = suffix.match(/^messages\/(\d+)(?:\/(.*))?$/))) {
        const message = messageList(channel.id).find(
          (item) => item.id === match[1],
        );
        if (!message) return fail(404, "Unknown message", 10008);
        const tail = match[2] ?? "";
        if (!tail) {
          if (
            ["PATCH", "DELETE"].includes(method) &&
            message.author.id !== state.user.id &&
            (method === "PATCH" ||
              !channel.guild_id ||
              !context.accounts.hasPermission(
                channel,
                permissions.MANAGE_MESSAGES,
              ))
          )
            return fail(403, "Cannot change another user message");
          if (method === "DELETE") {
            state.messages[channel.id] = messageList(channel.id).filter(
              (item) => item.id !== message.id,
            );
            updateLastMessage(channel);
            commit("MESSAGE_DELETE", {
              id: message.id,
              channel_id: channel.id,
              guild_id: channel.guild_id,
            });
            return empty();
          }
          if (method === "PATCH") {
            if (String(body.content ?? message.content).length > 4000)
              return fail(400, "Message too long");
            Object.assign(message, allowed(body, ["content", "flags"]));
            message.edited_timestamp = new Date().toISOString();
            commit("MESSAGE_UPDATE", message);
          }
          return ok(context.viewMessage(message));
        }
        if (tail === "ack") {
          const entry = {
            id: channel.id,
            last_message_id: message.id,
            mention_count: 0,
          };
          state.readStates = state.readStates.filter(
            (item) => item.id !== channel.id,
          );
          state.readStates.push(entry);
          commit("MESSAGE_ACK", {
            channel_id: channel.id,
            message_id: message.id,
            mention_count: 0,
          });
          return ok({ token: null });
        }
        if (tail.startsWith("reactions/")) {
          const emojiText = decodeURIComponent(tail.split("/")[1]);
          const [name, emojiId] = emojiText.split(":");
          const emoji = { id: emojiId ?? null, name };
          message.reactions ??= [];
          let reaction = message.reactions.find(
            (item) => item.emoji.name === name && item.emoji.id === emoji.id,
          );
          if (reaction && !reaction.user_ids)
            reaction.user_ids = reaction.me ? [message.author.id] : [];
          if (method === "PUT") {
            if (
              channel.guild_id &&
              !context.accounts.hasPermission(
                channel,
                permissions.ADD_REACTIONS,
              )
            )
              return fail(403, "Missing permissions", 50013);
            if (!reaction) {
              reaction = { emoji, count: 0, user_ids: [], burst_count: 0 };
              message.reactions.push(reaction);
            }
            if (!reaction.user_ids.includes(state.user.id)) {
              reaction.count++;
              reaction.user_ids.push(state.user.id);
            }
            commit("MESSAGE_REACTION_ADD", {
              user_id: state.user.id,
              channel_id: channel.id,
              message_id: message.id,
              guild_id: channel.guild_id,
              emoji,
              burst: false,
              type: 0,
            });
            return empty();
          }
          if (method === "DELETE") {
            if (reaction?.user_ids.includes(state.user.id)) {
              reaction.count--;
              reaction.user_ids = reaction.user_ids.filter(
                (value) => value !== state.user.id,
              );
            }
            message.reactions = message.reactions.filter(
              (item) => item.count > 0,
            );
            commit("MESSAGE_REACTION_REMOVE", {
              user_id: state.user.id,
              channel_id: channel.id,
              message_id: message.id,
              guild_id: channel.guild_id,
              emoji,
              burst: false,
              type: 0,
            });
            return empty();
          }
          return ok(
            (reaction?.user_ids ?? [])
              .map((value) => publicUser({ id: value }))
              .filter(Boolean),
          );
        }
      }
      if (suffix === "pins")
        return ok(
          messageList(channel.id)
            .filter((message) => message.pinned)
            .map((message) => context.viewMessage(message)),
        );
      if (suffix.startsWith("pins/")) {
        const message = messageList(channel.id).find(
          (item) => item.id === suffix.split("/")[1],
        );
        if (!message) return fail(404, "Unknown message", 10008);
        if (method === "GET") return ok(message);
        if (!["PUT", "DELETE"].includes(method))
          return fail(405, "Method not allowed");
        message.pinned = method === "PUT";
        save();
        emit("MESSAGE_UPDATE", message);
        emit("CHANNEL_PINS_UPDATE", {
          channel_id: channel.id,
          guild_id: channel.guild_id,
          last_pin_timestamp: new Date().toISOString(),
        });
        return empty();
      }
      if (suffix === "typing") {
        emit("TYPING_START", {
          channel_id: channel.id,
          guild_id: channel.guild_id,
          user_id: state.user.id,
          timestamp: Math.floor(Date.now() / 1000),
          member: channel.guild_id
            ? member(guildById(channel.guild_id))
            : undefined,
        });
        return empty();
      }
      if (suffix === "invites") {
        if (method === "POST") {
          const invite = {
            code: randomBytes(4).toString("hex"),
            guild_id: channel.guild_id,
            channel_id: channel.id,
            inviter: state.user,
            uses: 0,
            max_uses: Number(body.max_uses ?? 0),
            max_age: Number(body.max_age ?? 86400),
            temporary: false,
            created_at: new Date().toISOString(),
          };
          state.invites.push(invite);
          commit("INVITE_CREATE", invite);
          return ok(invite);
        }
        return ok(
          state.invites.filter((item) => item.channel_id === channel.id),
        );
      }
      if (suffix.startsWith("permissions/")) {
        const roleId = suffix.split("/")[1];
        if (!["PUT", "DELETE"].includes(method))
          return fail(405, "Method not allowed");
        if (
          method === "PUT" &&
          (!validPermissions(body.allow ?? "0") ||
            !validPermissions(body.deny ?? "0") ||
            ![0, 1].includes(Number(body.type ?? 0)))
        )
          return fail(400, "Invalid permission overwrite");
        channel.permission_overwrites = channel.permission_overwrites.filter(
          (item) => item.id !== roleId,
        );
        if (method === "PUT")
          channel.permission_overwrites.push({
            id: roleId,
            type: body.type ?? 0,
            allow: body.allow ?? "0",
            deny: body.deny ?? "0",
          });
        context.voice?.revalidate();
        commit("CHANNEL_UPDATE", channel);
        return empty();
      }
    }
    return false;
  };
}
