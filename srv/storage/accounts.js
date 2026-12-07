import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { effectivePermissions, permissions } from "../config/permissions.js";

export function createAccounts(database, seed, id, save) {
  const scope = new AsyncLocalStorage();
  const privateKeys = [
    "settings",
    "settingsProto",
    "guildSettings",
    "readStates",
    "relationships",
  ];
  function passwordHash(password, salt) {
    return scryptSync(password, salt, 32).toString("hex");
  }
  function credentials(password) {
    const salt = randomBytes(16).toString("hex");
    return { salt, passwordHash: passwordHash(password, salt) };
  }
  if (!database.accounts) {
    database.accounts = [
      {
        user: database.user,
        ...credentials("local-test"),
        ...Object.fromEntries(privateKeys.map((key) => [key, database[key]])),
        billing: {
          subscriptions: [],
          payments: [],
          paymentSources: [],
          boosts: [],
          endedBoosts: [],
          purchases: {},
        },
      },
    ];
    database.tokens = { [seed.token]: database.user.id };
  }
  const currentId = () => scope.getStore() ?? seed.user.id;
  const find = (value) =>
    database.accounts.find((account) => account.user.id === value);
  const actor = () => find(currentId());
  for (const account of database.accounts) {
    account.notes ??= {};
    account.savedMessages ??= [];
    account.scheduledMessages ??= [];
    account.userProfile ??= { bio: account.user.bio ?? "", pronouns: "" };
  }
  function hasPermission(entity, permission, userId = currentId()) {
    const guild = entity.guild_id
      ? database.guilds.find((item) => item.id === entity.guild_id)
      : entity;
    if (!guild?.members)
      return !entity.guild_id && channelAccess(entity, userId);
    return (
      (effectivePermissions(
        guild,
        userId,
        entity.guild_id ? entity : undefined,
      ) &
        permission) ===
      permission
    );
  }
  function memberOf(guild, userId = currentId()) {
    return guild.members.some((member) => member.user.id === userId);
  }
  function channelAccess(channel, userId = currentId()) {
    if (channel.guild_id) {
      const guild = database.guilds.find(
        (item) => item.id === channel.guild_id,
      );
      return (
        !!guild &&
        memberOf(guild, userId) &&
        hasPermission(channel, permissions.VIEW_CHANNEL, userId)
      );
    }
    return (
      channel.owner_id === userId ||
      channel.recipients.some((user) => user.id === userId)
    );
  }
  const state = new Proxy(database, {
    get(target, key) {
      if (key === "user") return actor().user;
      if (privateKeys.includes(key)) return actor()[key];
      if (key === "guilds")
        return target.guilds.filter((guild) => memberOf(guild));
      if (key === "privateChannels")
        return target.privateChannels.filter((channel) =>
          channelAccess(channel),
        );
      return target[key];
    },
    set(target, key, value) {
      if (key === "user") {
        actor().user = value;
        return true;
      }
      if (privateKeys.includes(key)) {
        actor()[key] = value;
        return true;
      }
      if (key === "guilds") {
        target.guilds = [
          ...target.guilds.filter((guild) => !memberOf(guild)),
          ...value,
        ];
        return true;
      }
      if (key === "privateChannels") {
        target.privateChannels = [
          ...target.privateChannels.filter(
            (channel) => !channelAccess(channel),
          ),
          ...value,
        ];
        return true;
      }
      target[key] = value;
      return true;
    },
  });
  return {
    state,
    database,
    currentId,
    actor,
    find,
    memberOf,
    channelAccess,
    hasPermission,
    viewGuild(guild, userId = currentId()) {
      return {
        ...guild,
        voice_states: (this.voiceStates?.(guild.id) ?? []).filter((voice) => {
          const channel = guild.channels.find(
            (item) => item.id === voice.channel_id,
          );
          return channel && channelAccess(channel, userId);
        }),
        channels: guild.channels.filter((channel) =>
          channelAccess(channel, userId),
        ),
      };
    },
    run(userId, operation) {
      return scope.run(userId, operation);
    },
    authenticate(token) {
      return typeof token === "string" &&
        Object.hasOwn(database.tokens, token) &&
        find(database.tokens[token])
        ? database.tokens[token]
        : undefined;
    },
    revoke(token) {
      delete database.tokens[token];
      save();
    },
    login(login, password) {
      const account = database.accounts.find(
        (item) => item.user.email.toLowerCase() === String(login).toLowerCase(),
      );
      if (!account || typeof password !== "string") return null;
      const actual = Buffer.from(passwordHash(password, account.salt), "hex");
      if (!timingSafeEqual(actual, Buffer.from(account.passwordHash, "hex")))
        return null;
      const token =
        account.user.id === seed.user.id
          ? seed.token
          : randomBytes(32).toString("hex");
      database.tokens[token] = account.user.id;
      save();
      return { token, user_id: account.user.id, mfa: false };
    },
    register(body) {
      const email = String(body.email ?? "")
        .trim()
        .toLowerCase();
      const username = String(body.username ?? "").trim();
      if (
        !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
        username.length < 2 ||
        username.length > 32 ||
        typeof body.password !== "string" ||
        body.password.length < 8
      )
        return {
          error: "Invalid email, username or password (minimum 8 characters)",
        };
      if (
        database.accounts.some(
          (item) =>
            item.user.email === email ||
            item.user.username.toLowerCase() === username.toLowerCase(),
        )
      )
        return { error: "Account already exists" };
      const user = {
        ...structuredClone(seed.user),
        id: id(),
        email,
        username,
        global_name: username,
        premium_type: 0,
        flags: 0,
        public_flags: 0,
      };
      database.accounts.push({
        user,
        ...credentials(body.password),
        settings: {
          locale: "en-US",
          theme: "dark",
          status: "online",
          guild_positions: [],
          guild_folders: [],
          restricted_guilds: [],
        },
        settingsProto: {},
        guildSettings: [],
        readStates: [],
        relationships: [],
        billing: {
          subscriptions: [],
          payments: [],
          paymentSources: [],
          boosts: [],
          endedBoosts: [],
          purchases: {},
        },
      });
      const account = database.accounts.at(-1);
      account.notes = {};
      account.savedMessages = [];
      account.scheduledMessages = [];
      account.userProfile = { bio: "", pronouns: "" };
      save();
      return this.login(email, body.password);
    },
    viewChannel(channel, userId = currentId()) {
      if (channel.guild_id) return channel;
      const ids = [
        ...new Set([
          channel.owner_id,
          ...channel.recipients.map((item) => item.id),
        ]),
      ];
      return {
        ...channel,
        recipients: ids
          .filter((value) => value !== userId)
          .map((value) => find(value)?.user)
          .filter(Boolean)
          .map(({ email, ...user }) => user),
      };
    },
    audience(event, data, userId) {
      if (data._audience) return data._audience.includes(userId);
      if (event.startsWith("USER_") || event === "MESSAGE_ACK")
        return userId === currentId();
      if (event === "RELATIONSHIP_ADD" || event === "RELATIONSHIP_REMOVE")
        return userId === currentId();
      if (event === "GUILD_DELETE")
        return data._members?.includes(userId) ?? userId === currentId();
      if (event.startsWith("GUILD_")) {
        const guild = database.guilds.find(
          (item) => item.id === (data.guild_id ?? data.id),
        );
        return !!guild && memberOf(guild, userId);
      }
      if (data.channel_id || event.startsWith("CHANNEL_")) {
        const channel =
          database.privateChannels.find(
            (item) => item.id === (data.channel_id ?? data.id),
          ) ??
          database.guilds
            .flatMap((guild) => guild.channels)
            .find((item) => item.id === (data.channel_id ?? data.id)) ??
          (event === "CHANNEL_DELETE" ? data : null);
        return !!channel && channelAccess(channel, userId);
      }
      return userId === currentId();
    },
  };
}
