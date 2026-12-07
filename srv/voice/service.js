import dgram from "node:dgram";
import { randomBytes, randomUUID } from "node:crypto";
import { permissions } from "../config/permissions.js";
import { mode, encryptAudio, decryptAudio } from "./transport.js";

export async function createVoice(core, options = {}) {
  const sessions = new Map();
  const udp = dgram.createSocket("udp4");
  let nextSsrc = 1000;
  let closing = false;
  const result = await new Promise((resolve) => {
    udp.once("error", (error) => resolve({ error }));
    udp.bind(options.port ?? 0, "127.0.0.1", () => resolve({ error: null }));
  });
  if (result.error) {
    udp.close();
    return result;
  }
  udp.on("error", () => {});
  const room = (channelId) =>
    [...sessions.values()].filter(
      (session) => session.state.channel_id === channelId,
    );
  function send(session, op, data) {
    if (session.socket?.readyState === 1)
      session.socket.send(
        JSON.stringify({ op, d: data, seq: ++session.sequence }),
      );
  }
  function audience(channelId, userId) {
    const channel =
      core.accounts.database.guilds
        .flatMap((guild) => guild.channels)
        .find((item) => item.id === channelId) ??
      core.accounts.database.privateChannels.find(
        (item) => item.id === channelId,
      );
    return core.accounts.database.accounts
      .filter(
        (account) =>
          account.user.id === userId ||
          (channel && core.accounts.channelAccess(channel, account.user.id)),
      )
      .map((account) => account.user.id);
  }
  function publish(session, channelId = session.state.channel_id) {
    core.emit("VOICE_STATE_UPDATE", {
      ...session.state,
      _audience: audience(channelId, session.state.user_id),
    });
  }
  function disconnectMedia(session) {
    for (const peer of room(session.state.channel_id))
      if (peer !== session) send(peer, 13, { user_id: session.state.user_id });
    const socket = session.socket;
    session.socket = null;
    session.address = null;
    session.key = null;
    session.selected = false;
    socket?.close(1000, "Voice session ended");
  }
  function leave(userId, owner) {
    const session = sessions.get(userId);
    if (!session || (owner && session.owner !== owner)) return;
    disconnectMedia(session);
    const channelId = session.state.channel_id;
    sessions.delete(userId);
    session.state.channel_id = null;
    publish(session, channelId);
  }
  function join(data, client) {
    if (
      !data ||
      (data.channel_id !== null && typeof data.channel_id !== "string")
    )
      return "Invalid voice channel";
    const userId = core.accounts.currentId();
    if (data.channel_id === null) {
      leave(userId);
      return null;
    }
    const channel = core.channelById(data.channel_id);
    if (!channel || ![1, 2, 3, 13].includes(channel.type))
      return "Unknown voice channel";
    if (
      channel.guild_id &&
      (data.guild_id !== channel.guild_id ||
        !core.accounts.hasPermission(channel, permissions.CONNECT))
    )
      return "Missing voice permissions";
    for (const key of ["self_mute", "self_deaf", "self_video", "self_stream"])
      if (data[key] !== undefined && typeof data[key] !== "boolean")
        return `Invalid ${key}`;
    const previous = sessions.get(userId);
    if (
      channel.user_limit &&
      room(channel.id).filter((item) => item !== previous).length >=
        channel.user_limit &&
      !core.accounts.hasPermission(channel, permissions.MOVE_MEMBERS)
    )
      return "Voice channel is full";
    if (previous?.state.channel_id === channel.id) {
      Object.assign(
        previous.state,
        core.allowed(data, [
          "self_mute",
          "self_deaf",
          "self_video",
          "self_stream",
        ]),
      );
      previous.owner = client;
      publish(previous);
      return null;
    }
    if (previous) leave(userId);
    const guild = channel.guild_id && core.guildById(channel.guild_id);
    const session = {
      owner: client,
      token: randomBytes(32).toString("hex"),
      socket: null,
      ssrc: nextSsrc++,
      sequence: 0,
      counter: 0,
      address: null,
      key: null,
      seen: new Set(),
      highestCounter: -1,
      state: {
        guild_id: channel.guild_id ?? null,
        channel_id: channel.id,
        user_id: userId,
        session_id: randomUUID(),
        deaf: guild ? !!core.member(guild).deaf : false,
        mute: guild ? !!core.member(guild).mute : false,
        self_deaf: data.self_deaf ?? false,
        self_mute: data.self_mute ?? false,
        self_video: false,
        self_stream: false,
        suppress: channel.type === 13,
        request_to_speak_timestamp: null,
        flags: 0,
        member: guild ? core.member(guild) : undefined,
      },
    };
    sessions.set(userId, session);
    publish(session);
    core.emit("VOICE_SERVER_UPDATE", {
      token: session.token,
      guild_id: channel.guild_id ?? null,
      channel_id: channel.id,
      endpoint: options.endpoint(),
      _audience: [userId],
    });
    return null;
  }
  function revalidate() {
    for (const session of sessions.values()) {
      const channel = core.accounts.run(session.state.user_id, () =>
        core.channelById(session.state.channel_id),
      );
      if (
        !channel ||
        !core.accounts.hasPermission(
          channel,
          permissions.CONNECT,
          session.state.user_id,
        )
      )
        leave(session.state.user_id);
    }
  }
  function connect(socket) {
    let session = null;
    socket.send(
      JSON.stringify({ op: 8, d: { v: 8, heartbeat_interval: 15000 } }),
    );
    socket.on("message", (bytes) => {
      Promise.resolve()
        .then(() => {
          const packet = JSON.parse(bytes.toString());
          if (packet.op === 0 || packet.op === 7) {
            const data = packet.d;
            const selected = sessions.get(data?.user_id);
            if (
              !selected ||
              selected.token !== data.token ||
              selected.state.session_id !== data.session_id ||
              data.server_id !==
                (selected.state.guild_id ?? selected.state.channel_id)
            ) {
              socket.close(4004, "Invalid voice session");
              return;
            }
            if (selected.socket && selected.socket !== socket)
              disconnectMedia(selected);
            session = selected;
            session.socket = socket;
            if (packet.op === 7 && session.key) {
              send(session, 9, null);
              return;
            }
            session.key = randomBytes(32);
            session.counter = 0;
            session.seen.clear();
            session.highestCounter = -1;
            send(session, 2, {
              ssrc: session.ssrc,
              ip: "127.0.0.1",
              port: udp.address().port,
              modes: [mode],
              streams: [],
              experiments: [],
              keyframe_interval: 0,
            });
            return;
          }
          if (!session || session.socket !== socket) {
            socket.close(4003, "Identify first");
            return;
          }
          if (packet.op === 3) {
            send(session, 6, packet.d);
            return;
          }
          if (packet.op === 1) {
            if (
              packet.d?.protocol !== "udp" ||
              packet.d?.data?.mode !== mode ||
              !session.address ||
              packet.d.data.address !== session.address.address ||
              packet.d.data.port !== session.address.port
            ) {
              socket.close(4012, "Unsupported voice transport");
              return;
            }
            session.selected = true;
            send(session, 4, {
              mode,
              secret_key: [...session.key],
              audio_codec: "opus",
              video_codec: "H264",
              media_session_id: randomUUID(),
              dave_protocol_version: 0,
              sdp: null,
            });
            for (const peer of room(session.state.channel_id)) {
              if (peer === session || !peer.selected) continue;
              send(session, 5, {
                user_id: peer.state.user_id,
                ssrc: peer.ssrc,
                speaking: 1,
                delay: 0,
              });
              send(peer, 5, {
                user_id: session.state.user_id,
                ssrc: session.ssrc,
                speaking: 1,
                delay: 0,
              });
              send(session, 12, {
                user_id: peer.state.user_id,
                audio_ssrc: peer.ssrc,
                video_ssrc: 0,
                rtx_ssrc: 0,
              });
              send(peer, 12, {
                user_id: session.state.user_id,
                audio_ssrc: session.ssrc,
                video_ssrc: 0,
                rtx_ssrc: 0,
              });
            }
          }
          if (packet.op === 5)
            for (const peer of room(session.state.channel_id))
              if (peer !== session)
                send(peer, 5, {
                  user_id: session.state.user_id,
                  ssrc: session.ssrc,
                  speaking: Number(packet.d?.speaking) & 1,
                  delay: 0,
                });
        })
        .then(undefined, () => socket.close(4002, "Invalid voice packet"));
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (session?.socket !== socket) return;
      disconnectMedia(session);
      session.selected = false;
    });
  }
  udp.on("message", (packet, remote) => {
    if (closing || remote.address !== "127.0.0.1") return;
    Promise.resolve()
      .then(() => {
        if (
          packet.length === 74 &&
          packet.readUInt16BE(0) === 1 &&
          packet.readUInt16BE(2) === 70
        ) {
          const session = [...sessions.values()].find(
            (item) =>
              item.ssrc === packet.readUInt32BE(4) && item.socket && item.key,
          );
          if (
            !session ||
            (session.address && session.address.port !== remote.port)
          )
            return;
          session.address = { address: remote.address, port: remote.port };
          const response = Buffer.alloc(74);
          response.writeUInt16BE(2);
          response.writeUInt16BE(70, 2);
          response.writeUInt32BE(session.ssrc, 4);
          response.write(remote.address, 8, "ascii");
          response.writeUInt16BE(remote.port, 72);
          udp.send(response, remote.port, remote.address);
          return;
        }
        if (packet.length < 32 || packet.length > 1500) return;
        const sender = [...sessions.values()].find(
          (item) =>
            item.ssrc === packet.readUInt32BE(8) &&
            item.selected &&
            item.address?.port === remote.port,
        );
        if (
          !sender ||
          sender.state.mute ||
          sender.state.self_mute ||
          sender.state.suppress
        )
          return;
        const channel = core.accounts.run(sender.state.user_id, () =>
          core.channelById(sender.state.channel_id),
        );
        if (
          !channel ||
          !core.accounts.hasPermission(
            channel,
            permissions.SPEAK,
            sender.state.user_id,
          )
        )
          return;
        const decoded = decryptAudio(packet, sender.key);
        if (
          !decoded ||
          sender.seen.has(decoded.counter) ||
          decoded.counter <= sender.highestCounter - 1024
        )
          return;
        sender.highestCounter = Math.max(
          sender.highestCounter,
          decoded.counter,
        );
        sender.seen.add(decoded.counter);
        if (sender.seen.size > 1024)
          sender.seen.delete(sender.seen.values().next().value);
        for (const peer of room(sender.state.channel_id)) {
          if (
            peer === sender ||
            !peer.selected ||
            !peer.address ||
            peer.state.deaf ||
            peer.state.self_deaf
          )
            continue;
          if (!core.accounts.channelAccess(channel, peer.state.user_id))
            continue;
          if (peer.counter >= 0xffffffff) {
            disconnectMedia(peer);
            continue;
          }
          const encrypted = encryptAudio(
            decoded.header,
            decoded.payload,
            peer.key,
            ++peer.counter,
          );
          udp.send(encrypted, peer.address.port, peer.address.address);
        }
      })
      .then(undefined, () => {});
  });
  return {
    error: null,
    join,
    leave,
    connect,
    revalidate,
    states: (guildId) =>
      [...sessions.values()]
        .filter((session) => session.state.guild_id === guildId)
        .map((session) => session.state),
    removeChannel: (channelId) =>
      room(channelId).forEach((session) => leave(session.state.user_id)),
    removeGuild: (guildId) =>
      [...sessions.values()]
        .filter((session) => session.state.guild_id === guildId)
        .forEach((session) => leave(session.state.user_id)),
    moderate(userId, body) {
      const session = sessions.get(userId);
      if (!session) return;
      Object.assign(
        session.state,
        core.allowed(body, [
          "mute",
          "deaf",
          "suppress",
          "request_to_speak_timestamp",
        ]),
      );
      publish(session);
    },
    close: () => {
      closing = true;
      for (const session of sessions.values()) disconnectMedia(session);
      sessions.clear();
      return new Promise((resolve) => udp.close(resolve));
    },
  };
}
