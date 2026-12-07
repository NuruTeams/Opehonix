export function createRoutes(core) {
  const handoffs = new Map();
  return async function handle(request, response, url, path, body, json) {
    if (path === "/auth/handoff" && request.method === "POST") {
      const userId = core.accounts.authenticate(request.headers.authorization);
      if (!userId) {
        json(response, 401, { message: "Unauthorized" });
        return true;
      }
      const key = core.id();
      handoffs.set(key, { userId, expires: Date.now() + 60000 });
      json(response, 200, { key, handoff_token: key });
      return true;
    }
    if (path === "/auth/handoff/exchange" && request.method === "POST") {
      const key = body.key ?? body.handoff_token;
      const handoff = handoffs.get(key);
      handoffs.delete(key);
      if (!handoff || handoff.expires < Date.now()) {
        json(response, 400, { message: "Invalid or expired local handoff" });
        return true;
      }
      const token = Object.keys(core.accounts.database.tokens).find(
        (value) => core.accounts.database.tokens[value] === handoff.userId,
      );
      json(response, 200, { token, user_id: handoff.userId });
      return true;
    }
    if (path === "/auth/login" || path === "/auth/register") {
      if (request.method !== "POST") {
        json(response, 405, { message: "Method not allowed" });
        return true;
      }
      const result = path.endsWith("register")
        ? core.accounts.register(body)
        : core.accounts.login(body.login, body.password);
      if (!result || result.error)
        json(response, 400, {
          message: result?.error ?? "Invalid login or password",
          code: 50035,
        });
      else json(response, 200, result);
      return true;
    }
    if (path === "/auth/logout") {
      core.accounts.revoke(request.headers.authorization);
      json(response, 204, null);
      return true;
    }
    return false;
  };
}
