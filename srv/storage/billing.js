import { plans, applicationId } from "../config/catalog.js";
import { tierBitrates } from "../config/guild-settings.js";

const DAY = 86400000;
export const BOOST_COOLDOWN = 7 * DAY;

export function createBilling(core, options = {}) {
  const { accounts, id, save, emit } = core;
  const now = options.now ?? Date.now;
  const planById = (value) => plans.find((plan) => plan.id === value);
  const active = (subscription) =>
    subscription.status === 1 &&
    Date.parse(subscription.current_period_end) > now();
  const privateEvent = (event, data, userId = accounts.currentId()) =>
    emit(event, { ...data, _audience: [userId] });

  for (const account of accounts.database.accounts) {
    account.billing.endedBoosts ??= [];
    for (const subscription of account.billing.subscriptions) {
      subscription.user_id ??= account.user.id;
      subscription.renewal_mutations = Array.isArray(
        subscription.renewal_mutations,
      )
        ? null
        : (subscription.renewal_mutations ?? null);
      subscription.trial_ends_at ??= null;
      subscription.streak_started_at ??= subscription.created_at;
      subscription.pause_ends_at ??= null;
      subscription.payment_gateway ??= null;
      for (const slot of account.billing.boosts) {
        if (slot.subscription_id !== subscription.id) continue;
        if (slot.premium_guild_subscription) {
          slot.premium_guild_subscription.ends_at ??= null;
          slot.premium_guild_subscription.created_at ??=
            subscription.current_period_start;
        }
      }
    }
  }

  function items(body, fallback) {
    let requested = body.items;
    if (requested === undefined) {
      const plan =
        planById(body.plan_id ?? body.subscription_plan_id) ??
        plans.find((item) => item.sku_id === body.sku_id);
      if (!plan && (body.plan_id || body.subscription_plan_id || body.sku_id))
        return { error: "Unknown test subscription plan" };
      requested = plan
        ? [{ plan_id: plan.id, quantity: body.quantity ?? 1 }]
        : fallback;
    }
    if (!Array.isArray(requested) || !requested.length || requested.length > 10)
      return { error: "Subscription items are required" };
    const result = requested.map((item) => ({
      plan_id: item?.plan_id,
      quantity: item?.quantity ?? 1,
    }));
    if (result.some((item) => !planById(item.plan_id)))
      return { error: "Unknown test subscription plan" };
    if (
      result.some(
        (item) =>
          !Number.isSafeInteger(item.quantity) ||
          item.quantity < 1 ||
          item.quantity > 100 ||
          (planById(item.plan_id).premium_type && item.quantity !== 1),
      ) ||
      new Set(result.map((item) => item.plan_id)).size !== result.length ||
      result.filter((item) => planById(item.plan_id).premium_type).length > 1 ||
      new Set(result.map((item) => planById(item.plan_id).interval)).size > 1
    )
      return { error: "Invalid subscription items or quantity" };
    return { items: result };
  }

  function premiumPlan(subscription) {
    return subscription.items
      .map((item) => planById(item.plan_id))
      .find((plan) => plan?.premium_type);
  }

  function periodEnd(timestamp, plan) {
    const date = new Date(timestamp);
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + (plan.interval === 2 ? 12 : 1));
    const lastDay = new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
    ).getUTCDate();
    date.setUTCDate(Math.min(day, lastDay));
    return date.toISOString();
  }

  function invoice(requested, exceptId) {
    const fullNitro =
      requested.some((item) => planById(item.plan_id).premium_type === 2) ||
      accounts
        .actor()
        .billing.subscriptions.some(
          (subscription) =>
            subscription.id !== exceptId &&
            active(subscription) &&
            premiumPlan(subscription)?.premium_type === 2,
        );
    const invoiceItems = requested.map((item) => {
      const plan = planById(item.plan_id);
      const price =
        plan.boosts && fullNitro ? Math.floor(plan.price * 0.7) : plan.price;
      return {
        id: plan.id,
        amount: price * item.quantity,
        quantity: item.quantity,
        subscription_plan_id: plan.id,
        subscription_plan_price: price,
      };
    });
    const total = invoiceItems.reduce((sum, item) => sum + item.amount, 0);
    return {
      currency: "usd",
      subtotal: total,
      total,
      tax: 0,
      tax_inclusive: true,
      subscription_period_start: new Date(now()).toISOString(),
      subscription_period_end: periodEnd(now(), planById(requested[0].plan_id)),
      invoice_items: invoiceItems,
      test_mode: true,
    };
  }

  function slotActive(account, slot) {
    return (
      account.billing.subscriptions.some(
        (subscription) =>
          subscription.id === slot.subscription_id && active(subscription),
      ) && !slot.expired
    );
  }

  function endBoost(account, slot) {
    const assignment = slot.premium_guild_subscription;
    if (assignment && !assignment.ended) {
      account.billing.endedBoosts.push({
        ...assignment,
        ended: true,
        ends_at: new Date(now()).toISOString(),
      });
    }
    slot.guild_id = null;
    slot.premium_guild_subscription = null;
  }

  function reconcileSlots(account, subscription, notify = true) {
    const desired = active(subscription)
      ? subscription.items.reduce((sum, item) => {
          const plan = planById(item.plan_id);
          return (
            sum + (plan?.included_boosts ?? plan?.boosts ?? 0) * item.quantity
          );
        }, 0)
      : 0;
    const slots = account.billing.boosts.filter(
      (slot) => slot.subscription_id === subscription.id && !slot.expired,
    );
    let changed = false;
    for (let index = slots.length; index < desired; index++) {
      const slot = {
        id: id(),
        subscription_id: subscription.id,
        canceled: false,
        cooldown_ends_at: null,
        guild_id: null,
        premium_guild_subscription: null,
      };
      account.billing.boosts.push(slot);
      if (notify)
        privateEvent(
          "USER_PREMIUM_GUILD_SUBSCRIPTION_SLOT_CREATE",
          slot,
          account.user.id,
        );
      changed = true;
    }
    // При уменьшении количества сначала освобождаем неиспользованные слоты.
    const removable = [...slots].sort(
      (left, right) => Number(!!left.guild_id) - Number(!!right.guild_id),
    );
    for (const slot of removable.slice(
      0,
      Math.max(0, slots.length - desired),
    )) {
      endBoost(account, slot);
      slot.canceled = true;
      slot.expired = true;
      if (notify)
        privateEvent(
          "USER_PREMIUM_GUILD_SUBSCRIPTION_SLOT_UPDATE",
          slot,
          account.user.id,
        );
      changed = true;
    }
    return changed;
  }

  function recalculate(notify = true) {
    let changed = false;
    for (const guild of accounts.database.guilds) {
      const applied = accounts.database.accounts.flatMap((account) =>
        account.billing.boosts
          .filter(
            (slot) =>
              slot.guild_id === guild.id &&
              slotActive(account, slot) &&
              !slot.premium_guild_subscription?.ended &&
              !slot.premium_guild_subscription?.pause_ends_at,
          )
          .map((slot) => slot.premium_guild_subscription),
      );
      const count = applied.length;
      const tagState = core.identity.boostState(guild, count);
      const levelCount = count - tagState.spent;
      const tier =
        levelCount >= 14 ? 3 : levelCount >= 7 ? 2 : levelCount >= 2 ? 1 : 0;
      const managed = [
        "INVITE_SPLASH",
        "ANIMATED_ICON",
        "BANNER",
        "ROLE_ICONS",
        "VANITY_URL",
        "ANIMATED_BANNER",
      ];
      const features = [
        ...(guild.features ?? []).filter(
          (feature) => !managed.includes(feature),
        ),
        ...(tier >= 1 ? managed.slice(0, 2) : []),
        ...(tier >= 2 ? managed.slice(2, 4) : []),
        ...(tier >= 3 ? managed.slice(4) : []),
      ].sort();
      const featuresChanged =
        JSON.stringify(guild.features) !== JSON.stringify(features);
      const guildChanged =
        guild.premium_subscription_count !== count ||
        guild.premium_tier !== tier ||
        featuresChanged ||
        guild.premium_boost_allocation?.tag !== tagState.spent;
      if (guildChanged) {
        guild.premium_subscription_count = count;
        guild.premium_tier = tier;
        guild.features = features;
        guild.premium_boost_allocation = {
          tag: tagState.spent,
          levels: levelCount,
        };
        guild.max_bitrate = tierBitrates[tier];
        guild.max_emojis = [50, 100, 150, 250][tier];
        guild.max_stickers = [5, 15, 30, 60][tier];
        guild.premium_progress_bar_enabled ??= false;
        for (const channel of guild.channels) {
          if (
            channel.bitrate <= guild.max_bitrate ||
            ![2, 13].includes(channel.type)
          )
            continue;
          channel.bitrate = guild.max_bitrate;
          if (notify) emit("CHANNEL_UPDATE", channel);
        }
        changed = true;
      }
      const identityChanged = core.identity.sync(guild, notify);
      if (identityChanged) changed = true;
      core.identity.notifyBoostState(guild, tagState.previous, notify);
      if (notify && (guildChanged || identityChanged)) {
        emit("GUILD_UPDATE", guild);
        emit("GUILD_APPLIED_BOOSTS_UPDATE", {
          guild_id: guild.id,
          applied_boosts: applied,
          boost_count: {
            available: levelCount,
            spent: tagState.spent,
            is_loading: false,
          },
        });
      }
      for (const member of guild.members) {
        const first =
          applied
            .filter((boost) => boost.user_id === member.user.id)
            .map((boost) => boost.created_at)
            .sort()[0] ?? null;
        if ((member.premium_since ?? null) !== first) {
          member.premium_since = first;
          if (notify)
            emit("GUILD_MEMBER_UPDATE", { ...member, guild_id: guild.id });
          changed = true;
        }
      }
    }
    return changed;
  }

  function sync(notify = true) {
    let changed = false;
    for (const account of accounts.database.accounts) {
      let subscriptionsChanged = false;
      for (const subscription of account.billing.subscriptions) {
        if (subscription.status === 1 && !active(subscription)) {
          subscription.status = 3;
          subscriptionsChanged = true;
          changed = true;
        }
        if (reconcileSlots(account, subscription, notify)) changed = true;
      }
      for (const slot of account.billing.boosts) {
        const assignment = slot.premium_guild_subscription;
        if (
          assignment?.pause_ends_at &&
          Date.parse(assignment.pause_ends_at) <= now()
        ) {
          assignment.pause_ends_at = null;
          if (notify)
            privateEvent(
              "USER_PREMIUM_GUILD_SUBSCRIPTION_SLOT_UPDATE",
              slot,
              account.user.id,
            );
          changed = true;
        }
      }
      const nitro = account.billing.subscriptions
        .filter(active)
        .map(premiumPlan)
        .filter(Boolean)
        .sort(
          (left, right) =>
            (right.premium_type === 2 ? 10 : right.premium_type) -
            (left.premium_type === 2 ? 10 : left.premium_type),
        )[0];
      const premiumType = nitro?.premium_type ?? 0;
      if (account.user.premium_type !== premiumType) {
        account.user.premium_type = premiumType;
        account.user.premium_since = premiumType
          ? (account.billing.subscriptions.filter(active).find(premiumPlan)
              ?.current_period_start ?? null)
          : null;
        for (const guild of accounts.database.guilds) {
          const member = guild.members.find(
            (item) => item.user.id === account.user.id,
          );
          if (member) member.user = core.publicUser({ id: account.user.id });
        }
        if (notify) privateEvent("USER_UPDATE", account.user, account.user.id);
        changed = true;
      }
      if (subscriptionsChanged && notify)
        privateEvent(
          "USER_SUBSCRIPTIONS_UPDATE",
          { subscriptions: account.billing.subscriptions },
          account.user.id,
        );
    }
    if (recalculate(notify)) changed = true;
    if (changed) save();
  }

  function entitlements(account = accounts.actor()) {
    return account.billing.subscriptions
      .filter(active)
      .flatMap((subscription) =>
        subscription.items.map((item) => ({
          id: item.id,
          sku_id: planById(item.plan_id)?.sku_id,
          user_id: account.user.id,
          application_id: applicationId,
          type: 1,
          starts_at: subscription.current_period_start,
          ends_at: subscription.current_period_end,
          deleted: false,
          consumed: false,
        })),
      );
  }

  return {
    now,
    active,
    items,
    premiumPlan,
    invoice,
    periodEnd,
    slotActive,
    privateEvent,
    endBoost,
    recalculate,
    reconcileSlots,
    sync,
    entitlements,
  };
}
