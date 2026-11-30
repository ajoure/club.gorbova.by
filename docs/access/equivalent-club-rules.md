# Equivalent Club rule transitions

The existing BUSINESS and IDEOLOGY rules have three closed UUID families:

- nine existing CB products/modules: BUSINESS, IDEOLOGY tariff, dedicated IDEOLOGY product;
- CB2: BUSINESS and IDEOLOGY tariff only;
- personal income tax: all three sources.

This change does not edit access_rules or add target products. The dedicated
IDEOLOGY product still has no CB2 rule. Unrelated rule IDs remain conflicts.

A transition requires both live configurations to match their original product,
tariff, target and required-product sets, prior_purchase/per_product/bonus and
an aligned source window. Extra conditions fail closed. The exact source is
re-read for identity, current start/end, status and non-trial state; bonus sources
must carry a canonical Club origin. Purchase proof is re-read and refunded
payment evidence fails closed. Manual/admin/restricted/revoked rights and
incompatible historical scope cannot transition.

A successful transition changes only current source lineage, status if previously
expired, and the maximum finite end. An active unlimited entitlement stays
unlimited. Existing scope, purchase composition and other metadata are retained.
Every previously confirmed source is retained in equivalent_rule_lineage_history;
the runtime guard revalidates each exact source so a later shorter Club source
cannot hide a still-valid longer one. The previous lineage and purchase/source evidence are stored in rule_transition
and the existing ledger. Compare-and-set protects status, expiry and metadata
against a concurrent administrator change. Dry-run makes no helper writes.

The source-window migration retains the caller, paid-purchase, refund and
independent-source checks. Existing/new IDEOLOGY grants in the nine-product
family are scoped and require the exact currently valid Club source and active
canonical rule. Removing BUSINESS markers cannot turn the transition into an
unscoped grant. Frozen club correction verifiers are unchanged.

Deployment after exact-SHA merge/CI:

1. Apply 20261130105559_equivalent_club_rule_source_window.sql once.
2. Deploy access-rules-nightly-reconcile, grant-access-for-order,
   referral-redemption-worker and rules-retroapply from that SHA.
3. Nightly dry-run: one exact user_ids entry, product_ids for the current source,
   max_subscriptions bounded to that user's known sources. There is no rule_ids filter.
4. Expect one transitioned action with unchanged expiry for the known conflict;
   no unrelated grants/revocations. Run the same exact filtered execute only after
   matching counts. Repeat dry-run to prove no further transition.
5. Read entitlement/ledger/current source and authorized staff runtime RPC.
   Repeat full purchase-qualified cohort audit and compare the unrelated data.

The fresh 2026-11-30 preflight found 110 effective sources, 1210 evaluated pairs,
620 purchase-qualified pairs, zero missing/expired/short rights and one rule
mismatch. ACCESS_APPLY already supplied its independent May 2027 floor. Those
transactions and historical order links must not be replayed.

Other unlinked historical orders are review-only. Base-course evidence cannot
be inferred from paid status, import labels, a name match or a module purchase.
UI/Publish is outside this backend change; do not claim client video playback.
