/* 15.1.0 XRing 会员 */
export const MEMBERSHIP_TIERS = {
    xsuper: { id: "xsuper", name: "XSuper", price: "20.00", priceCents: 2000, quotaGb: 20, xosDiscount: 0.5, aiDiscount: 0.5, days: 30 },
    xplus: { id: "xplus", name: "XPlus", price: "50.00", priceCents: 5000, quotaGb: 100, xosDiscount: 0.2, aiDiscount: 0.2, days: 30 },
    xpro: { id: "xpro", name: "XPro", price: "100.00", priceCents: 10000, quotaGb: 500, xosDiscount: 0.1, aiDiscount: 0, days: 30 }
};

export function membershipTier(account) {
    const membership = account && account.membership;
    if (!membership || typeof membership !== "object") return null;
    if (!MEMBERSHIP_TIERS[membership.tier]) return null;
    if (Number(membership.expiresAt) <= Date.now()) return null;
    return MEMBERSHIP_TIERS[membership.tier];
}

export function membershipView(account) {
    const membership = account && account.membership && typeof account.membership === "object" ? account.membership : null;
    const tier = membershipTier(account);
    return {
        active: Boolean(tier),
        tier: tier ? tier.id : (membership ? String(membership.tier || "") : ""),
        name: tier ? tier.name : "",
        expiresAt: tier ? Number(membership.expiresAt) || 0 : 0,
        quotaGb: tier ? tier.quotaGb : 0,
        xosDiscount: tier ? tier.xosDiscount : 0,
        aiDiscount: tier ? tier.aiDiscount : 0
    };
}

export function membershipPrice(tierId) {
    return MEMBERSHIP_TIERS[tierId] || null;
}

export function grantMembership(account, tierId, days = 30) {
    const tier = MEMBERSHIP_TIERS[tierId];
    if (!tier) return null;
    const now = Date.now();
    const current = account.membership && Number(account.membership.expiresAt) > now && account.membership.tier === tierId
        ? Number(account.membership.expiresAt) : now;
    account.membership = {
        tier: tierId,
        since: account.membership && account.membership.tier === tierId ? Number(account.membership.since) || now : now,
        expiresAt: current + Math.max(1, Number(days) || tier.days) * 24 * 60 * 60 * 1000
    };
    return account.membership;
}
