import { createAccounts } from "./accounts.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const clone = (value) => structuredClone(value);
const allowed = (body, keys) =>
  Object.fromEntries(
    keys.filter((key) => key in body).map((key) => [key, body[key]]),
  );
const MAX_FILE = 25 * 1024 * 1024;

export function createStore(directory, seed, emit) {
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(directory, "uploads"), { recursive: true });
  const file = join(directory, "state.json");
  const database = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
    : {
        version: 1,
        nextId: "100000000000001000",
        user: clone(seed.user),
        guilds: [clone(seed.guild)],
        privateChannels: [],
        messages: {},
        relationships: [],
        settings: {
          locale: "en-US",
          theme: "dark",
          status: "online",
          restricted_guilds: [],
          guild_positions: [seed.guild.id],
          guild_folders: [],
        },
        settingsProto: {},
        guildSettings: [],
        readStates: [],
        invites: [],
        uploads: {},
      };
  if (database.version !== 1) return { error: "Unsupported database version" };
  const tickets = new Map();

  function save() {
    writeFileSync(`${file}.tmp`, JSON.stringify(database, null, 2));
    renameSync(`${file}.tmp`, file);
  }
  const accounts = createAccounts(database, seed, id, save);
  const state = accounts.state;
  function id() {
    const next = BigInt(database.nextId);
    database.nextId = String(next + 1n);
    return String(next);
  }
  function guildById(value) {
    return state.guilds.find((guild) => guild.id === value);
  }
  function channelById(value) {
    return (
      state.privateChannels.find((channel) => channel.id === value) ??
      state.guilds
        .flatMap((guild) => guild.channels)
        .find(
          (channel) => channel.id === value && accounts.channelAccess(channel),
        )
    );
  }
  function member(guild) {
    return guild.members.find((entry) => entry.user.id === state.user.id);
  }
  function commit(event, data) {
    save();
    if (event) emit(event, data);
  }
  function messageList(channelId) {
    return (state.messages[channelId] ??= []);
  }
  function publicUser(value) {
    const user = accounts.find(value.id)?.user;
    if (!user) return null;
    const { email, ...profile } = user;
    return profile;
  }
  function updateLastMessage(channel) {
    channel.last_message_id = messageList(channel.id).at(-1)?.id ?? null;
  }
  function removeChannel(channel) {
    core.voice?.removeChannel(channel.id);
    if (channel.guild_id) {
      const guild = guildById(channel.guild_id);
      for (const child of guild.channels.filter(
        (item) => item.parent_id === channel.id,
      )) {
        child.parent_id = null;
        emit("CHANNEL_UPDATE", child);
      }
      guild.channels = guild.channels.filter((item) => item.id !== channel.id);
    } else
      state.privateChannels = state.privateChannels.filter(
        (item) => item.id !== channel.id,
      );
    delete state.messages[channel.id];
    state.invites = state.invites.filter(
      (item) => item.channel_id !== channel.id,
    );
    state.readStates = state.readStates.filter(
      (item) => item.id !== channel.id,
    );
    commit("CHANNEL_DELETE", channel);
  }
  function makeMessage(channel, body) {
    if (body.nonce != null) {
      const existing = messageList(channel.id).find(
        (message) =>
          message.nonce === body.nonce && message.author.id === state.user.id,
      );
      if (existing) return existing;
    }
    const attachments = (body.attachments ?? []).map((item) => {
      const upload = Object.values(state.uploads).find(
        (value) => value.uploaded_filename === item.uploaded_filename,
      );
      if (!upload || upload.channel_id !== channel.id) return null;
      return {
        id: upload.id,
        filename: upload.filename,
        size: upload.size,
        url: `http://127.0.0.1/files/${upload.id}/${encodeURIComponent(upload.filename)}`,
        proxy_url: `http://127.0.0.1/files/${upload.id}/${encodeURIComponent(upload.filename)}`,
        content_type: upload.content_type,
        ...allowed(item, ["description"]),
      };
    });
    if (attachments.some((item) => item === null))
      return { error: "Unknown attachment" };
    if (!String(body.content ?? "").trim() && !attachments.length)
      return { error: "Empty message" };
    if (String(body.content ?? "").length > 4000)
      return { error: "Message too long" };
    let referenced = null;
    if (body.message_reference?.message_id) {
      const referenceChannel = channelById(
        body.message_reference.channel_id ?? channel.id,
      );
      if (!referenceChannel || !accounts.channelAccess(referenceChannel))
        return { error: "Unknown referenced channel" };
      referenced =
        messageList(body.message_reference.channel_id ?? channel.id).find(
          (item) => item.id === body.message_reference.message_id,
        ) ?? null;
      if (!referenced) return { error: "Unknown referenced message" };
    }
    const mentions = [
      ...new Set(
        [...String(body.content ?? "").matchAll(/<@!?(\d+)>/g)].map(
          (match) => match[1],
        ),
      ),
    ]
      .map((value) => publicUser({ id: value }))
      .filter(Boolean);
    const message = {
      id: id(),
      channel_id: channel.id,
      ...(channel.guild_id ? { guild_id: channel.guild_id } : {}),
      author: clone(publicUser({ id: state.user.id })),
      content: String(body.content ?? ""),
      timestamp: new Date().toISOString(),
      edited_timestamp: null,
      tts: false,
      mention_everyone: /@(everyone|here)/.test(body.content ?? ""),
      mentions,
      mention_roles: [...String(body.content ?? "").matchAll(/<@&(\d+)>/g)].map(
        (match) => match[1],
      ),
      attachments,
      embeds: [],
      reactions: [],
      pinned: false,
      type: referenced ? 19 : 0,
      flags: body.flags ?? 0,
      nonce: body.nonce ?? null,
      ...(referenced
        ? {
            message_reference: body.message_reference,
            referenced_message: clone(referenced),
          }
        : {}),
    };
    messageList(channel.id).push(message);
    updateLastMessage(channel);
    commit("MESSAGE_CREATE", message);
    return message;
  }

  save();
  const core = {
    get state() {
      return state;
    },
    error: null,
    accounts,
    directory,
    seed,
    emit,
    tickets,
    id,
    save,
    commit,
    guildById,
    channelById,
    member,
    publicUser,
    messageList,
    updateLastMessage,
    removeChannel,
    makeMessage,
    allowed,
    clone,
    MAX_FILE,
    viewMessage(message, userId = accounts.currentId()) {
      return {
        ...message,
        reactions: (message.reactions ?? []).map(
          ({ user_ids, ...reaction }) => ({
            ...reaction,
            me: user_ids ? user_ids.includes(userId) : reaction.me,
          }),
        ),
      };
    },
    importMessages(messages) {
      for (const message of messages) {
        const list = messageList(message.channel_id);
        if (!list.some((item) => item.id === message.id)) list.push(message);
      }
      for (const channel of state.guilds.flatMap((guild) => guild.channels))
        updateLastMessage(channel);
      save();
    },
  };
  return core;
}
