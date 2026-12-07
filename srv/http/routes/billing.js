import { plans, applicationId } from "../../config/catalog.js";
import { BOOST_COOLDOWN } from "../../storage/billing.js";
import { tagListing } from "../../config/powerups.js";

export function createRoutes(core) {
  const { accounts, id, save } = core;
  const premium = core.billing;
  const subscriptionEvent = () =>
    premium.privateEvent("USER_SUBSCRIPTIONS_UPDATE", {
      subscriptions: accounts.actor().billing.subscriptions,
    });
  const sourceEvent = () =>
    premium.privateEvent("USER_PAYMENT_SOURCES_UPDATE", {
      payment_sources: accounts.actor().billing.paymentSources,
    });

  function validatePurchase(requested, body, exceptId) {
    const billing = accounts.actor().billing;
    if (
      body.payment_source_id &&
      !billing.paymentSources.some(
        (source) => source.id === body.payment_source_id && !source.invalid,
      )
    )
      return "Unknown payment source";
    if (
      requested.some(
        (item) => plans.find((plan) => plan.id === item.plan_id)?.premium_type,
      ) &&
      billing.subscriptions.some(
        (subscription) =>
          subscription.id !== exceptId &&
          premium.active(subscription) &&
          premium.premiumPlan(subscription),
      )
    )
      return "Nitro subscription already active";
    return null;
  }

  function paymentFor(subscription, amount) {
    const billing = accounts.actor().billing;
    const plan = plans.find(
      (item) => item.id === subscription.items[0].plan_id,
    );
    const payment = {
      id: id(),
      amount,
      currency: "usd",
      status: 1,
      description: plan.name,
      created_at: new Date(premium.now()).toISOString(),
      subscription_id: subscription.id,
      payment_source:
        billing.paymentSources.find(
          (item) => item.id === subscription.payment_source_id,
        ) ?? null,
      sku_id: plan.sku_id,
      flags: 0,
      refundable: true,
      local_test: true,
    };
    billing.payments.push(payment);
    premium.privateEvent("PAYMENT_UPDATE", payment);
    return payment;
  }

  function buy(body) {
    const billing = accounts.actor().billing;
    const parsed = premium.items(body);
    if (parsed.error) return parsed;
    const key = body.idempotency_key ?? body.purchase_token;
    if (
      key !== undefined &&
      (typeof key !== "string" || !key.length || key.length > 200)
    )
      return { error: "Invalid idempotency key" };
    if (key && Object.hasOwn(billing.purchases, key)) {
      const previous = billing.purchases[key];
      const signature = (items) =>
        JSON.stringify(
          items
            .map(({ plan_id, quantity }) => ({ plan_id, quantity }))
            .sort((left, right) => left.plan_id.localeCompare(right.plan_id)),
        );
      return signature(previous.items) === signature(parsed.items)
        ? previous
        : { error: "Idempotency key was used for a different purchase" };
    }
    const invalid = validatePurchase(parsed.items, body);
    if (invalid) return { error: invalid };
    const quote = premium.invoice(parsed.items);
    const timestamp = new Date(premium.now()).toISOString();
    const subscription = {
      id: id(),
      user_id: accounts.currentId(),
      type: 1,
      status: 1,
      currency: "usd",
      items: parsed.items.map((item) => ({ id: id(), ...item })),
      plan_id: parsed.items[0].plan_id,
      payment_source_id:
        body.payment_source_id ??
        billing.paymentSources.find((source) => source.default)?.id ??
        billing.paymentSources[0]?.id ??
        null,
      payment_gateway: null,
      current_period_start: timestamp,
      current_period_end: quote.subscription_period_end,
      canceled_at: null,
      cancel_at_period_end: false,
      created_at: timestamp,
      renewal_mutations: null,
      trial_id: null,
      trial_ends_at: null,
      streak_started_at: timestamp,
      pause_ends_at: null,
      price: null,
      billed_amount: quote.total,
      metadata: { local_test: true },
    };
    billing.subscriptions.push(subscription);
    const payment = paymentFor(subscription, quote.total);
    premium.sync();
    const result = {
      ...structuredClone(subscription),
      payment,
      test_mode: true,
    };
    if (key)
      Object.defineProperty(billing.purchases, key, {
        value: result,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    save();
    subscriptionEvent();
    return result;
  }

  return async function handle(request, response, url, path, body, json) {
    const billing = accounts.actor().billing;
    const method = request.method;
    const ok = (data) => {
      json(response, 200, data);
      return true;
    };
    const empty = () => {
      json(response, 204, null);
      return true;
    };
    const fail = (message) => {
      json(response, 400, { message, code: 50035 });
      return true;
    };
    let match;

    if (
      path === "/store/published-listings/skus" ||
      path === `/store/published-listings/applications/${applicationId}`
    ) {
      return ok(
        [...new Set(plans.map((plan) => plan.sku_id))]
          .map((skuId) => {
            const plan = plans.find((item) => item.sku_id === skuId);
            return {
              id: skuId,
              name: plan.name,
              type: 5,
              application_id: applicationId,
              price: { amount: plan.price, currency: "usd" },
              flags: 0,
            };
          })
          .concat(tagListing()),
      );
    }
    if (
      (match = path.match(
        /^\/(?:store\/skus|store\/published-listings\/skus)\/(\d+)(?:\/subscription-plans)?$/,
      ))
    ) {
      const result = plans.filter((plan) => plan.sku_id === match[1]);
      if (!result.length) return fail("Unknown test SKU");
      return ok(
        path.endsWith("subscription-plans")
          ? result
          : {
              id: match[1],
              name: result[0].name,
              application_id: applicationId,
              type: 5,
              subscription_plans: result,
            },
      );
    }
    if (path === "/billing/subscription-plans") return ok(plans);
    if (path === "/users/@me/billing/payment-sources") {
      if (method === "POST") {
        const paymentToken = body.token ?? body.payment_method_id;
        const metadata = core.paymentTokens.get(paymentToken);
        if (
          typeof paymentToken === "string" &&
          paymentToken.startsWith("pm_local_") &&
          (!metadata || metadata.expires < Date.now())
        )
          return fail("Local card token expired; reopen the form");
        const existing =
          metadata?.source_id &&
          billing.paymentSources.find(
            (source) => source.id === metadata.source_id,
          );
        if (existing) return ok(existing);
        // Сохраняем только вымышленный источник, без карточных данных.
        const source = {
          id: id(),
          type: 1,
          invalid: false,
          flags: 0,
          brand: metadata?.brand ?? "visa",
          last_4: metadata?.last_4 ?? "4242",
          expires_month: metadata?.expires_month ?? 12,
          expires_year: metadata?.expires_year ?? 2099,
          default: billing.paymentSources.length === 0,
          billing_address: { name: "Local Test", country: "US" },
          local_test: true,
        };
        billing.paymentSources.push(source);
        if (metadata) metadata.source_id = source.id;
        save();
        sourceEvent();
        return ok(source);
      }
      return method === "GET"
        ? ok(billing.paymentSources)
        : fail("Unsupported method");
    }
    if (
      (match = path.match(/^\/users\/@me\/billing\/payment-sources\/(\d+)$/))
    ) {
      const source = billing.paymentSources.find(
        (item) => item.id === match[1],
      );
      if (!source) return fail("Unknown test source");
      if (method === "DELETE") {
        if (
          billing.subscriptions.some(
            (subscription) =>
              premium.active(subscription) &&
              subscription.payment_source_id === source.id,
          )
        )
          return fail("Payment source is used by an active subscription");
        billing.paymentSources = billing.paymentSources.filter(
          (item) => item !== source,
        );
        if (source.default && billing.paymentSources[0])
          billing.paymentSources[0].default = true;
        save();
        sourceEvent();
        return empty();
      }
      if (method === "PATCH") {
        if (body.default === true)
          for (const item of billing.paymentSources)
            item.default = item === source;
        save();
        sourceEvent();
        return ok(source);
      }
      return method === "GET" ? ok(source) : fail("Unsupported method");
    }
    if (
      path === "/users/@me/billing/subscriptions/preview" ||
      path === "/users/@me/billing/subscriptions/preview/invoice"
    ) {
      const parsed = premium.items(body);
      return parsed.error
        ? fail(parsed.error)
        : ok(premium.invoice(parsed.items));
    }
    if (path === "/users/@me/billing/subscriptions") {
      if (method === "POST") {
        const result = buy(body);
        return result.error ? fail(result.error) : ok(result);
      }
      return method === "GET"
        ? ok(billing.subscriptions)
        : fail("Unsupported method");
    }
    if (
      (match = path.match(
        /^\/users\/@me\/billing\/subscriptions\/(\d+)(?:\/(preview|invoices))?$/,
      ))
    ) {
      const subscription = billing.subscriptions.find(
        (item) => item.id === match[1],
      );
      if (!subscription) return fail("Unknown subscription");
      if (match[2] === "preview") {
        const parsed = premium.items(body, subscription.items);
        return parsed.error
          ? fail(parsed.error)
          : ok(premium.invoice(parsed.items, subscription.id));
      }
      if (match[2] === "invoices")
        return ok(
          billing.payments.filter(
            (payment) => payment.subscription_id === subscription.id,
          ),
        );
      if (method === "DELETE") {
        if (!premium.active(subscription))
          return fail("Subscription has ended");
        subscription.cancel_at_period_end = true;
        subscription.canceled_at = new Date(premium.now()).toISOString();
      } else if (method === "PATCH") {
        if (!premium.active(subscription))
          return fail("Subscription has ended");
        const parsed = premium.items(body, subscription.items);
        if (parsed.error) return fail(parsed.error);
        const invalid = validatePurchase(parsed.items, body, subscription.id);
        if (invalid) return fail(invalid);
        if (
          body.items !== undefined ||
          body.plan_id ||
          body.subscription_plan_id ||
          body.sku_id
        ) {
          const quote = premium.invoice(parsed.items, subscription.id);
          const difference = Math.max(
            0,
            quote.total - (subscription.billed_amount ?? 0),
          );
          subscription.items = parsed.items.map((item) => ({
            id:
              subscription.items.find(
                (previous) => previous.plan_id === item.plan_id,
              )?.id ?? id(),
            ...item,
          }));
          subscription.plan_id = parsed.items[0].plan_id;
          subscription.billed_amount = quote.total;
          subscription.current_period_end = premium.periodEnd(
            Date.parse(subscription.current_period_start),
            plans.find((plan) => plan.id === subscription.plan_id),
          );
          if (difference) paymentFor(subscription, difference);
        }
        if (body.payment_source_id !== undefined)
          subscription.payment_source_id = body.payment_source_id;
        if (
          body.cancel_at_period_end === true ||
          typeof body.canceled_at === "string"
        ) {
          subscription.cancel_at_period_end = true;
          subscription.canceled_at = new Date(premium.now()).toISOString();
        } else if (
          body.cancel_at_period_end === false ||
          body.canceled_at === null
        ) {
          subscription.cancel_at_period_end = false;
          subscription.canceled_at = null;
        }
      } else
        return method === "GET" ? ok(subscription) : fail("Unsupported method");
      premium.sync();
      save();
      subscriptionEvent();
      return ok(subscription);
    }
    if (path === "/users/@me/billing/history")
      return ok({ payments: billing.payments, total: billing.payments.length });
    if (path === "/users/@me/billing/location-info")
      return ok({ country_code: "US", currency: "usd" });
    if (path === "/users/@me/billing/country-code")
      return ok({ country_code: "US" });
    if (path === "/users/@me/billing/payment-source-creation-context")
      return ok({ test_mode: true, country_code: "US" });
    if (path === "/users/@me/billing/payment-sources/validate-billing-address")
      return ok({ valid: true });
    if (
      path === "/users/@me/billing/stripe/setup-intents" ||
      path === "/users/@me/billing/stripe/payment-elements/setup-intents"
    )
      return ok({ client_secret: "local_test_setup", test_mode: true });
    if (path === "/users/@me/billing/payments") return ok(billing.payments);
    if (
      (match = path.match(
        /^\/users\/@me\/billing\/payments\/(\d+)(?:\/(refund))?$/,
      ))
    ) {
      const payment = billing.payments.find((item) => item.id === match[1]);
      if (!payment) return fail("Unknown payment");
      if (match[2]) {
        if (method !== "POST") return fail("Refund requires POST");
        if (payment.status === 2) return ok(payment);
        payment.status = 2;
        payment.refundable = false;
        payment.refunded_amount = payment.amount;
        const subscription = billing.subscriptions.find(
          (item) => item.id === payment.subscription_id,
        );
        if (subscription) {
          subscription.status = 3;
          subscription.canceled_at = new Date(premium.now()).toISOString();
        }
        premium.sync();
        save();
        premium.privateEvent("PAYMENT_UPDATE", payment);
        subscriptionEvent();
      }
      return ok(payment);
    }
    if (path === "/users/@me/billing/checkout") {
      if (method !== "POST") return fail("Checkout requires POST");
      const result = buy(body);
      return result.error ? fail(result.error) : ok(result);
    }
    if (
      path === "/users/@me/entitlements" ||
      (match = path.match(/^\/users\/@me\/applications\/(\d+)\/entitlements$/))
    ) {
      const result = premium.entitlements();
      return ok(
        match
          ? result.filter((item) => item.application_id === match[1])
          : result,
      );
    }
    if (path === "/users/@me/guilds/premium/subscription-slots")
      return ok(billing.boosts);
    if (path === "/users/@me/guilds/premium/subscriptions") {
      const assignments = billing.boosts
        .filter(
          (slot) => slot.guild_id && premium.slotActive(accounts.actor(), slot),
        )
        .map((slot) => slot.premium_guild_subscription);
      return ok(
        url.searchParams.get("include_ended") === "true"
          ? [...assignments, ...billing.endedBoosts]
          : assignments,
      );
    }
    if (path === "/users/@me/guilds/premium/subscriptions/cooldown") {
      const ends = billing.boosts
        .map((slot) => slot.cooldown_ends_at)
        .filter((value) => Date.parse(value) > premium.now())
        .sort();
      return ok({ ends_at: ends[0] ?? null });
    }
    if (
      (match = path.match(
        /^\/users\/@me\/guilds\/premium\/subscription-slots\/(\d+)(?:\/(cancel|uncancel))?$/,
      ))
    ) {
      const slot = billing.boosts.find((item) => item.id === match[1]);
      if (!slot) return fail("Unknown boost");
      if (match[2]) {
        if (method !== "POST") return fail("Slot cancellation requires POST");
        if (!premium.slotActive(accounts.actor(), slot))
          return fail("Boost subscription has ended");
        slot.canceled = match[2] === "cancel";
        save();
        premium.privateEvent(
          "USER_PREMIUM_GUILD_SUBSCRIPTION_SLOT_UPDATE",
          slot,
        );
      }
      return ok(slot);
    }
    if (
      (match = path.match(
        /^\/guilds\/(\d+)\/premium\/subscriptions(?:\/(\d+))?$/,
      ))
    ) {
      const guild = core.guildById(match[1]);
      if (!guild) return fail("Unknown guild");
      if ((method === "PUT" || method === "POST") && !match[2]) {
        const slotIds =
          body.user_premium_guild_subscription_slot_ids ??
          body.slot_ids ??
          (body.slot_id ? [body.slot_id] : undefined);
        if (
          !Array.isArray(slotIds) ||
          !slotIds.length ||
          slotIds.length > 100 ||
          new Set(slotIds).size !== slotIds.length
        )
          return fail("A nonempty list of unique boost slots is required");
        const selected = slotIds.map((value) =>
          billing.boosts.find((slot) => slot.id === value),
        );
        if (
          selected.some(
            (slot) =>
              !slot ||
              slot.canceled ||
              slot.guild_id ||
              !premium.slotActive(accounts.actor(), slot) ||
              Date.parse(slot.cooldown_ends_at) > premium.now(),
          )
        )
          return fail("Invalid, used or cooling down boost");
        const timestamp = new Date(premium.now()).toISOString();
        for (const slot of selected) {
          slot.guild_id = guild.id;
          slot.cooldown_ends_at = new Date(
            premium.now() + BOOST_COOLDOWN,
          ).toISOString();
          slot.premium_guild_subscription = {
            id: id(),
            guild_id: guild.id,
            user_id: accounts.currentId(),
            user: core.publicUser({ id: accounts.currentId() }),
            ended: false,
            ends_at: null,
            pause_ends_at: null,
            created_at: timestamp,
          };
        }
        premium.recalculate();
        save();
        for (const slot of selected)
          premium.privateEvent(
            "USER_PREMIUM_GUILD_SUBSCRIPTION_SLOT_UPDATE",
            slot,
          );
        return ok(selected.map((slot) => slot.premium_guild_subscription));
      }
      if (method === "DELETE" || method === "PATCH") {
        const slot = billing.boosts.find(
          (item) =>
            item.guild_id === guild.id &&
            item.premium_guild_subscription?.id === match[2],
        );
        if (!slot) return fail("Unknown boost assignment");
        if (method === "DELETE") premium.endBoost(accounts.actor(), slot);
        else {
          if (typeof body.paused !== "boolean")
            return fail("paused must be boolean");
          slot.premium_guild_subscription.pause_ends_at = body.paused
            ? new Date(premium.now() + BOOST_COOLDOWN).toISOString()
            : null;
        }
        premium.recalculate();
        save();
        premium.privateEvent(
          "USER_PREMIUM_GUILD_SUBSCRIPTION_SLOT_UPDATE",
          slot,
        );
        return method === "DELETE"
          ? empty()
          : ok(slot.premium_guild_subscription);
      }
      if (method !== "GET") return fail("Unsupported method");
      const assignments = accounts.database.accounts.flatMap((account) =>
        account.billing.boosts
          .filter(
            (slot) =>
              slot.guild_id === guild.id && premium.slotActive(account, slot),
          )
          .map((slot) => slot.premium_guild_subscription),
      );
      return match[2]
        ? ok(
            assignments.find((assignment) => assignment.id === match[2]) ??
              null,
          )
        : ok(assignments);
    }
    return false;
  };
}
