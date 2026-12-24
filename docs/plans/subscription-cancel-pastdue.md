# q5a6335: cancellation and same-tariff replacement

This draft implements cancellation visibility for past_due/failed_attempt without changing access, expiry, Stripe routing, provider detection, or completed cancellation guards. PR840 normalizes provider failed_attempt to local past_due; failed_attempt is also accepted defensively by the UI helper.

Overdue cancellation is restricted server-side to provider rows directly linked to the selected subscription. It must not use the existing same-product fallback: an old overdue purchase can coexist with a newer active purchase of that product. Missing/contradictory provider linkage fails closed and directs the customer to support. Active/trial cancellation keeps the existing resolver behavior. Confirmation and success messages distinguish future paid access from an already-ended period.

## Blocking finding for checkout

The existing replacement flow is cancel-before-checkout, not pay-before-cancel:
- src/lib/subscriptionReplacement.ts cancels the provider then marks the old local row superseded.
- PaymentDialog and PublicPayPage call that helper before creating a new checkout.
- subscription-conflict.ts accepts only terminal replacement targets.
- replacement_of_subscription_v2_id is stored in checkout metadata and audit; no post-success consumer was found in the webhook/access path.

Changing only classification and the allowed replacement statuses is insufficient. Checkout guards remain unchanged in this draft.

The requested alternative (cancel the old bank mandate first while preserving paid access if the new checkout fails) can reuse the existing flow: remove the premature browser superseded write and validate confirmed cancellation server-side, keeping the old local status/access intact until successful payment. However, the existing flow has no durable hold for an unknown cancellation or competing replacement requests. Repeating the button can dispatch another cancel, and parallel checkouts cannot guarantee a single mandate. A safe implementation therefore still needs server-owned durable exclusivity, an unknown-outcome hold and an audit. Provider cancellation cannot be atomic with PostgreSQL.

Official read-only Lovable reviews confirmed these findings. The coordinator's reply on 2026-12-24 (agent-bridge job 348c263b1df2) directs completion of A as draft and keeps B blocked pending a separate decision on a durable replacement/cancel hold. No checkout or RLS check is weakened as a workaround. There is no migration SHA to approve yet.

No migration has been prepared or applied. No merge, deployment, Publish, live checkout, cancellation, charge, replay or customer message is authorized by this draft. PR840 reminder text and the closed ZG27 gate/Vault hold remain unchanged.

## Updated decision: ordinary checkout after self-cancel

The coordinator narrowed B: no replacement flow, migration or durable hold. The customer first explicitly cancels using A, waits for confirmed success, then starts ordinary checkout without replacement_of_subscription_v2_id. Existing server classifySameProductState/checkSubscriptionConflict already return no_existing/no_conflict once the linked provider row is terminal. They still block live failed_attempt/pending/processing and fail closed on provider-read errors, regardless of canceled_at/auto_renew flags. No production guard change is needed. Added regression tests prove this path with canceled_at set and auto_renew=false, and prove that another live subscription still blocks. PaymentDialog/PublicPayPage, the cancel-first helper, access dates/statuses and replacement validation remain unchanged. The earlier replacement design is superseded by this narrower decision; it is not part of PR841.

No new guarantee is claimed about all concurrent ordinary checkouts; existing pending/claim guards remain in force. There is no old live mandate to overlap after confirmed self-cancellation. Rebase against the separate ZG27 task is required at eventual merge if main moved; do not touch its worktree.
