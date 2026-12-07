import test from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lab } from "./helpers.js";
import { permissions } from "../config/permissions.js";
import { mode, encryptAudio, decryptAudio } from "../voice/transport.js";

test(
  "voice handshake, encrypted Opus relay, mute, replay rejection, permissions and cleanup",
  { timeout: 15000 },
  async (t) => {
    const { api, connect, core, directory } = await lab(t);
    const guild = (await api("/users/@me/guilds"))[0];
    const channel = await api(`/guilds/${guild.id}/channels`, "POST", {
      name: "Voice",
      type: 2,
      user_limit: 2,
    });
    const other = await api("/auth/register", "POST", {
      email: "voice@example.invalid",
      username: "voice_peer",
      password: "local-test",
    });
    const invite = await api(
      `/channels/${guild.channels[0].id}/invites`,
      "POST",
      {},
    );
    await api(`/invites/${invite.code}`, "POST", {}, 200, other.token);
    const owner = await connect();
    const peer = await connect(other.token);
    async function joinVoice(gateway, userId, auth) {
      gateway.send(4, {
        guild_id: guild.id,
        channel_id: channel.id,
        self_mute: false,
        self_deaf: false,
      });
      const state = await gateway.wait(
        (packet) =>
          packet.t === "VOICE_STATE_UPDATE" &&
          packet.d.user_id === userId &&
          packet.d.channel_id === channel.id,
      );
      const update = await gateway.wait(
        (packet) => packet.t === "VOICE_SERVER_UPDATE",
      );
      const voice = await connect(auth, update.d.endpoint);
      await voice.wait((packet) => packet.op === 8);
      voice.send(0, {
        server_id: guild.id,
        user_id: userId,
        session_id: state.d.session_id,
        token: update.d.token,
        max_dave_protocol_version: 1,
      });
      const ready = (await voice.wait((packet) => packet.op === 2)).d;
      const udp = dgram.createSocket("udp4");
      t.after(() => udp.close());
      const packets = [];
      udp.on("message", (packet) => packets.push(packet));
      udp.bind(0, "127.0.0.1");
      await once(udp, "listening");
      const discovery = Buffer.alloc(74);
      discovery.writeUInt16BE(1);
      discovery.writeUInt16BE(70, 2);
      discovery.writeUInt32BE(ready.ssrc, 4);
      const discovered = once(udp, "message");
      udp.send(discovery, ready.port, ready.ip);
      const [reply] = await discovered;
      assert.equal(reply.readUInt16BE(0), 2);
      voice.send(1, {
        protocol: "udp",
        data: { address: "127.0.0.1", port: reply.readUInt16BE(72), mode },
      });
      const description = (await voice.wait((packet) => packet.op === 4)).d;
      assert.equal(description.dave_protocol_version, 0);
      assert.equal(description.audio_codec, "opus");
      const key = Buffer.from(description.secret_key);
      voice.send(3, 123456);
      assert.equal((await voice.wait((packet) => packet.op === 6)).d, 123456);
      return { voice, udp, ready, key, packets };
    }
    const sender = await joinVoice(owner, "100000000000000001");
    const receiver = await joinVoice(peer, other.user_id, other.token);
    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = 120;
    header.writeUInt16BE(1, 2);
    header.writeUInt32BE(sender.ready.ssrc, 8);
    const opus = Buffer.from([0xf8, 0xff, 0xfe]);
    const encrypted = encryptAudio(header, opus, sender.key, 1);
    const delivered = once(receiver.udp, "message");
    sender.udp.send(encrypted, sender.ready.port, sender.ready.ip);
    const [packet] = await delivered;
    assert.deepEqual(decryptAudio(packet, receiver.key).payload, opus);
    assert.equal(packet.readUInt32BE(8), sender.ready.ssrc);
    const reverseHeader = Buffer.from(header);
    reverseHeader.writeUInt32BE(receiver.ready.ssrc, 8);
    const reverseDelivery = once(sender.udp, "message");
    receiver.udp.send(
      encryptAudio(reverseHeader, opus, receiver.key, 1),
      receiver.ready.port,
      receiver.ready.ip,
    );
    const [reversePacket] = await reverseDelivery;
    assert.deepEqual(decryptAudio(reversePacket, sender.key).payload, opus);
    const count = receiver.packets.length;
    sender.udp.send(encrypted, sender.ready.port, sender.ready.ip);
    const tampered = Buffer.from(encryptAudio(header, opus, sender.key, 2));
    tampered[12] ^= 1;
    sender.udp.send(tampered, sender.ready.port, sender.ready.ip);
    await delay(50);
    assert.equal(receiver.packets.length, count);
    await api(`/guilds/${guild.id}/members/@me`, "PATCH", { deaf: true });
    const senderCount = sender.packets.length;
    receiver.udp.send(
      encryptAudio(reverseHeader, opus, receiver.key, 2),
      receiver.ready.port,
      receiver.ready.ip,
    );
    await delay(50);
    assert.equal(sender.packets.length, senderCount);
    await api(
      `/guilds/${guild.id}/voice-states/@me`,
      "PATCH",
      { deaf: false },
      204,
    );
    assert.equal(
      core()
        .voice.states(guild.id)
        .find((item) => item.user_id === "100000000000000001").deaf,
      true,
    );
    owner.send(4, {
      guild_id: guild.id,
      channel_id: channel.id,
      self_mute: true,
    });
    await owner.wait(
      (value) => value.t === "VOICE_STATE_UPDATE" && value.d.self_mute === true,
    );
    sender.udp.send(
      encryptAudio(header, opus, sender.key, 3),
      sender.ready.port,
      sender.ready.ip,
    );
    await delay(50);
    assert.equal(receiver.packets.length, count);
    await api(
      `/channels/${channel.id}/permissions/${other.user_id}`,
      "PUT",
      {
        type: 1,
        allow: "0",
        deny: permissions.CONNECT.toString(),
      },
      204,
    );
    await peer.wait(
      (value) =>
        value.t === "VOICE_STATE_UPDATE" &&
        value.d.user_id === other.user_id &&
        value.d.channel_id === null,
    );
    assert.equal(core().voice.states(guild.id).length, 1);
    const persisted = readFileSync(join(directory, "state.json"), "utf8");
    assert.ok(!persisted.includes(sender.key.toString("hex")));
    assert.ok(!persisted.includes(sender.key.toString("base64")));
    assert.deepEqual(JSON.parse(persisted).guilds[0].voice_states, []);
    await api(`/channels/${channel.id}`, "DELETE");
    assert.equal(core().voice.states(guild.id).length, 0);
  },
);
