import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { startServers } from "../index.js";
import { token } from "../config/seed.js";

test(
  "persistent guild/channel/role/message/DM/upload lifecycle and Gateway events",
  { timeout: 15000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "phoenix-core-"));
    let instance = await startServers([0], { dataDir: directory });
    assert.equal(instance.error, null);
    t.after(async () => instance.close());
    let base = `http://127.0.0.1:${instance.servers[0].address().port}`;
    async function api(path, method = "GET", body) {
      const response = await fetch(`${base}/api/v9${path}`, {
        method,
        headers: { authorization: token, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = response.status === 204 ? null : await response.json();
      assert.ok(
        response.ok,
        `${method} ${path}: ${response.status} ${JSON.stringify(data)}`,
      );
      return data;
    }
    const socket = new WebSocket(base.replace("http:", "ws:"));
    const events = [];
    socket.on("message", (bytes) => events.push(JSON.parse(bytes.toString())));
    await once(socket, "open");
    socket.send(JSON.stringify({ op: 2, d: { token } }));
    while (!events.some((event) => event.t === "READY"))
      await once(socket, "message");
    const guild = await api("/guilds", "POST", { name: "Persistent Test" });
    const category = await api(`/guilds/${guild.id}/channels`, "POST", {
      name: "Category",
      type: 4,
    });
    const channel = await api(`/guilds/${guild.id}/channels`, "POST", {
      name: "test-chat",
      parent_id: category.id,
      type: 0,
    });
    const role = await api(`/guilds/${guild.id}/roles`, "POST", {
      name: "Test role",
      permissions: "1024",
    });
    await api(`/guilds/${guild.id}/roles/${role.id}`, "PATCH", {
      name: "Edited role",
    });
    await api(`/guilds/${guild.id}/members/@me`, "PATCH", {
      nick: "Tester",
      roles: [role.id],
    });
    await api(`/channels/${channel.id}`, "PATCH", {
      topic: "Persistent topic",
    });
    const first = await api(`/channels/${channel.id}/messages`, "POST", {
      content: "First",
      nonce: "one",
    });
    const duplicate = await api(`/channels/${channel.id}/messages`, "POST", {
      content: "First",
      nonce: "one",
    });
    assert.equal(first.id, duplicate.id);
    const second = await api(`/channels/${channel.id}/messages`, "POST", {
      content: "Reply",
      message_reference: { channel_id: channel.id, message_id: first.id },
    });
    assert.equal(second.referenced_message.id, first.id);
    await api(`/channels/${channel.id}/messages/${first.id}`, "PATCH", {
      content: "Edited",
    });
    const search = await api(
      `/guilds/${guild.id}/messages/search?content=Edited`,
    );
    assert.equal(search.total_results, 1);
    assert.equal(search.messages[0][0].id, first.id);
    await api(
      `/channels/${channel.id}/messages/${first.id}/reactions/${encodeURIComponent("👍")}/@me`,
      "PUT",
    );
    await api(`/channels/${channel.id}/pins/${first.id}`, "PUT");
    assert.equal(
      (await api(`/channels/${channel.id}/pins`))[0].content,
      "Edited",
    );
    assert.equal(
      (await api(`/channels/${channel.id}/messages?before=${second.id}`))[0].id,
      first.id,
    );
    await api(`/channels/${channel.id}/messages/${second.id}/ack`, "POST", {});
    await api(`/channels/${channel.id}/typing`, "POST", {});
    const invite = await api(`/channels/${channel.id}/invites`, "POST", {
      max_age: 3600,
    });
    assert.equal((await api(`/invites/${invite.code}`)).guild.id, guild.id);
    const dm = await api("/users/@me/channels", "POST", {
      recipients: ["100000000000000001"],
    });
    await api(`/channels/${dm.id}/messages`, "POST", { content: "DM test" });

    const bytes = Buffer.from("attachment contents");
    const upload = (
      await api(`/channels/${channel.id}/attachments`, "POST", {
        files: [
          { id: "0", filename: "../../test.txt", file_size: bytes.length },
        ],
      })
    ).attachments[0];
    const uploadUrl = new URL(upload.upload_url);
    assert.equal(
      (
        await fetch(`${base}${uploadUrl.pathname}`, {
          method: "PUT",
          body: bytes,
          headers: { "content-type": "text/plain" },
        })
      ).status,
      204,
    );
    const attached = await api(`/channels/${channel.id}/messages`, "POST", {
      content: "",
      attachments: [{ id: "0", uploaded_filename: upload.upload_filename }],
    });
    const attachment = attached.attachments[0];
    assert.equal(attachment.filename, "test.txt");
    assert.equal(
      await (await fetch(`${base}${new URL(attachment.url).pathname}`)).text(),
      bytes.toString(),
    );
    const unauthorized = await fetch(`${base}/api/v9/channels/${channel.id}`, {
      method: "DELETE",
    });
    assert.equal(unauthorized.status, 401);
    assert.equal(
      (await api(`/channels/${channel.id}`)).topic,
      "Persistent topic",
    );
    await api(`/channels/${channel.id}/messages/${second.id}`, "DELETE");
    while (!events.some((event) => event.t === "MESSAGE_DELETE"))
      await once(socket, "message");
    for (const type of [
      "GUILD_CREATE",
      "CHANNEL_CREATE",
      "GUILD_ROLE_CREATE",
      "MESSAGE_UPDATE",
      "MESSAGE_REACTION_ADD",
      "CHANNEL_PINS_UPDATE",
      "TYPING_START",
    ]) {
      assert.ok(
        events.some((event) => event.t === type),
        `missing ${type}`,
      );
    }
    socket.close();
    await once(socket, "close");
    await instance.close();
    instance = await startServers([0], { dataDir: directory });
    base = `http://127.0.0.1:${instance.servers[0].address().port}`;
    assert.equal((await api(`/guilds/${guild.id}`)).name, "Persistent Test");
    const history = await api(`/channels/${channel.id}/messages`);
    assert.equal(history.length, 2);
    assert.equal(
      history.find((message) => message.id === first.id).content,
      "Edited",
    );
    assert.equal((await api("/users/@me/channels"))[0].id, dm.id);
    assert.equal(
      (await api(`/guilds/${guild.id}/roles`)).find(
        (item) => item.id === role.id,
      ).name,
      "Edited role",
    );
    assert.equal(
      await (await fetch(`${base}${new URL(attachment.url).pathname}`)).text(),
      bytes.toString(),
    );
    await api(`/guilds/${guild.id}/roles/${role.id}`, "DELETE");
    await api(`/channels/${channel.id}`, "DELETE");
    await api(`/guilds/${guild.id}`, "DELETE");
    assert.equal(
      (
        await fetch(`${base}/api/v9/guilds/${guild.id}`, {
          headers: { authorization: token },
        })
      ).status,
      404,
    );
  },
);
