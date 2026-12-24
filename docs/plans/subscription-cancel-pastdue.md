# q5a6335: cancellation and same-tariff replacement

This draft implements cancellation visibility for past_due/failed_attempt without changing access, expiry, Stripe routing, provider detection, or completed cancellation guards.

## Blocking finding for checkout

The existing replacement flow is cancel-before-checkout, not pay-before-cancel:
- src/lib/subscriptionReplacement.ts cancels the provider then marks the old local row superseded.
- PaymentDialog and PublicPayPage call that helper before creating a new checkout.
- subscription-conflict.ts accepts only terminal replacement targets.
- replacement_of_subscription_v2_id is stored in checkout metadata and audit; no post-success consumer was found in the webhook/access path.

Therefore adding past_due to the allowed statuses or treating same-tariff as replaceable alone would permit two bank mandates or remove the old one before payment. Checkout guards remain unchanged in this draft.

A safe implementation needs a durable server-owned replacement intent, exclusivity for competing checkouts/webhooks, and an idempotent post-payment cancellation state machine. Provider cancellation cannot be atomic with PostgreSQL; unknown bank outcomes must hold rather than retry. A failed/unpaid new checkout must leave the old mandate and paid access intact. This is a material extension of the current flow and requires scope confirmation under the instruction to create nothing new. An official read-only Lovable architecture check is pending.

No migration has been prepared or applied. No merge, deployment, Publish, live checkout, cancellation, charge, replay or customer message is authorized by this draft. PR840 reminder text and the closed ZG27 gate/Vault hold remain unchanged.
