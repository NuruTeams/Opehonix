import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function createRoutes(context) {
  const { state, directory, tickets, id, save, MAX_FILE } = context;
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
    if ((match = path.match(/^\/upload\/([a-f0-9]{48})$/))) {
      const ticket = tickets.get(match[1]);
      if (method !== "PUT" || !ticket || ticket.expires < Date.now())
        return fail(404, "Unknown upload");
      if (raw.length !== ticket.size || raw.length > MAX_FILE)
        return fail(400, "Invalid upload size");
      writeFileSync(join(directory, "uploads", ticket.id), raw);
      state.uploads[ticket.id] = {
        ...ticket,
        content_type:
          request.headers["content-type"] ?? "application/octet-stream",
      };
      tickets.delete(match[1]);
      save();
      return empty();
    }
    if ((match = path.match(/^\/files\/(\d+)\/([^/]+)$/))) {
      const upload = state.uploads[match[1]];
      if (method !== "GET" || !upload) return fail(404, "Unknown file");
      const disk = join(directory, "uploads", upload.id);
      if (!existsSync(disk)) return fail(404, "Missing file");
      response.writeHead(200, {
        "content-type": upload.content_type,
        "x-content-type-options": "nosniff",
        "access-control-allow-origin": "*",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(upload.filename)}`,
      });
      response.end(readFileSync(disk));
      return true;
    }
    return false;
  };
}
