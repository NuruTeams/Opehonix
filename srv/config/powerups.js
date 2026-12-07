export const serverTag = {
  id: "100000000000009001",
  feature: "GUILD_TAGS",
  cost: 3,
};

export function tagListing() {
  return {
    id: serverTag.id,
    category_type: "powerup",
    store_removal_date: null,
    deactivation_cooldown_period_days: 0,
    sku: {
      id: serverTag.id,
      dependent_sku_id: null,
      powerup_metadata: {
        boost_price: serverTag.cost,
        guild_features: [serverTag.feature],
        purchase_limit: 1,
        static_image_url: null,
        animated_image_url: null,
      },
    },
    summary: "Server Tag",
    description:
      "Unlock a server tag with 3 boosts, allocated separately from server levels.",
  };
}
