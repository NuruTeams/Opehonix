import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRoutes as billingRoutes } from "./routes/billing.js";
import { createRoutes as authRoutes } from "./routes/auth.js";
import { createRoutes as socialRoutes } from "./routes/social.js";
import { record } from "../storage/journal.js";
import { json } from "./response.js";
import { token, experiments } from "../config/seed.js";
import { createRoutes as uploadsRoutes } from "./routes/uploads.js";
import { createRoutes as usersRoutes } from "./routes/users.js";
import { createRoutes as guildsRoutes } from "./routes/guilds.js";
import { createRoutes as channelsRoutes } from "./routes/channels.js";
import { createRoutes as extrasRoutes } from "./routes/extras.js";
import { createRoutes as searchRoutes } from "./routes/search.js";
import { createRoutes as scheduledRoutes } from "./routes/scheduled.js";
import { createRoutes as communityRoutes } from "./routes/community.js";
import { createRoutes as voiceRoutes } from "./routes/voice.js";
import { createRoutes as powerupsRoutes } from "./routes/powerups.js";

const factories = [
  authRoutes,
  socialRoutes,
  powerupsRoutes,
  billingRoutes,
  scheduledRoutes,
  searchRoutes,
  uploadsRoutes,
  usersRoutes,
  voiceRoutes,
  communityRoutes,
  guildsRoutes,
  channelsRoutes,
  extrasRoutes,
];

export function createHttpHandler(core) {
  core.paymentTokens = new Map();
  const routes = factories.map((factory) => factory(core));
  const operate = async (request, response, url, path, body, raw) => {
    for (const route of routes)
      if (await route(request, response, url, path, body, json, raw))
        return true;
    return false;
  };
  return async function handleRequest(request, response) {
    const url = new URL(request.url, "http://127.0.0.1");
    const path = url.pathname.replace(/^\/(?:api\/v\d+|v\d+)/, "") || "/";
    record({ transport: "http", method: request.method, path: url.pathname });
    if (request.method === "GET" && path === "/desktop-payment-entry/v1") {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'",
      });
      response.end(
        readFileSync(new URL("./payment-entry.html", import.meta.url)),
      );
      return;
    }
    if (request.method === "GET" && path === "/desktop-payment-entry/app.js") {
      response.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(
        readFileSync(new URL("./payment-entry.js", import.meta.url)),
      );
      return;
    }
    if (request.method === "GET" && path === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (
      request.method === "GET" &&
      (path === "/lab" || path === "/" || url.pathname.startsWith("/billing/"))
    ) {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(readFileSync(new URL("./lab.html", import.meta.url)));
      return;
    }
    if (request.method === "OPTIONS") {
      json(response, 204, null);
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 25 * 1024 * 1024) {
        json(response, 413, { message: "Request too large" });
        return;
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    const body = path.startsWith("/upload/")
      ? {}
      : raw.length
        ? JSON.parse(raw.toString("utf8"))
        : {};
    if (
      path === "/desktop-payment-entry/tokenize" &&
      request.method === "POST"
    ) {
      if (
        Object.keys(body).some(
          (key) =>
            !["last_4", "brand", "expires_month", "expires_year"].includes(key),
        ) ||
        !/^\d{4}$/.test(body.last_4) ||
        !["visa", "mastercard", "amex", "unknown"].includes(body.brand) ||
        !Number.isInteger(body.expires_month) ||
        body.expires_month < 1 ||
        body.expires_month > 12 ||
        !Number.isInteger(body.expires_year) ||
        body.expires_year < 2000 ||
        body.expires_year > 2199
      )
        return json(response, 400, { message: "Invalid local card metadata" });
      for (const [key, value] of core.paymentTokens)
        if (value.expires < Date.now()) core.paymentTokens.delete(key);
      const key = `pm_local_${randomUUID().replaceAll("-", "")}`;
      core.paymentTokens.set(key, { ...body, expires: Date.now() + 300000 });
      return json(response, 200, { id: key, test_mode: true });
    }
    if (
      path === "/desktop-payment-entry/diagnostics" &&
      request.method === "POST"
    ) {
      if (["init", "next", "confirm", "confirmed"].includes(body.event))
        record({ transport: "payment-entry", event: body.event });
      return json(response, 204, null);
    }
    if (
      !path.startsWith("/auth/") &&
      !path.startsWith("/upload/") &&
      !path.startsWith("/files/") &&
      ![
        "/health",
        "/gateway",
        "/gateway/bot",
        "/experiments",
        "/billing/subscription-plans",
      ].includes(path) &&
      !core.accounts.authenticate(request.headers.authorization)
    ) {
      json(response, 401, { message: "Unauthorized", code: 0 });
      return;
    }
    const userId =
      core.accounts.authenticate(request.headers.authorization) ??
      core.seed.user.id;
    if (
      await core.accounts.run(userId, () => {
        core.billing.sync();
        return operate(request, response, url, path, body, raw);
      })
    )
      return;
    if (path === "/health")
      return json(response, 200, { ok: true, mode: "local" });
    if (/^\/auth\/(login|register)$/.test(path)) {
      if (body.login && body.login !== "local@example.invalid") {
        return json(response, 400, {
          message: "Use local@example.invalid for this local test server",
        });
      }
      return json(response, 200, {
        token,
        user_id: core.state.user.id,
        mfa: false,
      });
    }
    if (path === "/auth/logout") return json(response, 204, null);
    if (path === "/gateway" || path === "/gateway/bot") {
      return json(response, 200, { url: "ws://127.0.0.1:3004", shards: 1 });
    }
    if (/^\/(experiments|science|track)$/.test(path)) {
      return json(response, 200, {
        fingerprint: "local",
        assignments: experiments,
        guild_experiments: [],
        experiments: [],
      });
    }
    if (
      /^\/users\/@me\/(channels|relationships|connections|affinities\/users|affinities\/guilds)$/.test(
        path,
      )
    ) {
      return json(response, 200, []);
    }
    if (path === "/users/@me/consent")
      return json(response, 200, { personalization: { consented: false } });
    if (path === "/auth/location-metadata")
      return json(response, 200, { country_code: "US" });
    if (path === "/apex/experiments")
      return json(response, 200, { assignments: [], apex_experiments: [] });
    if (path === "/quests/@me")
      return json(response, 200, { quests: [], user_quest_enrollments: [] });
    if (path === "/quests/get-decisions")
      return json(response, 200, { quest_decisions: [] });
    if (path === "/users/@me/survey")
      return json(response, 200, { survey: null });
    if (path === "/users/@me/billing/user-offer")
      return json(response, 200, {
        user_trial_offer: null,
        user_discount_offer: null,
      });
    if (path === "/users/@me/billing/checkout-recovery")
      return json(response, 200, { checkout_recovery: null });
    if (path === "/users/@me/saved-messages")
      return json(response, 200, { saved_messages: [], has_more: false });
    if (
      /^\/(promotions|collectibles-collection-sequenced-offers|games\/detectable\/exclusions|users\/@me\/(library|entitlements|mfa\/webauthn\/credentials)|users\/@me\/applications\/\d+\/entitlements)$/.test(
        path,
      )
    ) {
      return json(response, 200, []);
    }
    if (path === "/content-inventory/users/@me")
      return json(response, 200, { entries: [] });
    if (path === "/users/@me/collectibles-marketing")
      return json(response, 200, { categories: [] });
    if (path === "/partner-sdk/storefront-config")
      return json(response, 200, {});
    record({ unsupported: true, method: request.method, path: url.pathname });
    json(response, 404, {
      code: 0,
      message: "Local emulator: endpoint not implemented",
    });
  };
}
