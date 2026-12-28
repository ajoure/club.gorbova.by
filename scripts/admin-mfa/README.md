# Server-side MFA boundary (stage B)

Stage B is released separately from voluntary TOTP setup. The proposed boundary
requires both a signed aal2 JWT and a live session bound to an externally approved
verified TOTP factor. A bare factor enrolment must never approve itself.

The database gate must apply before all Data API RPCs, including SECURITY DEFINER
functions and views; restrictive RLS covers direct table, Storage and Realtime
access. Edge handlers must check the same actor JWT before any service-role work.
Cron, webhook and service credentials retain their existing authentication.
Role membership queries about target users are not actor authentication.

Enable one account only after owner enrolment, external approval, a reserve
factor, complete deployment inventory, native validation and recovery rehearsal.
An operator outside the application must be able to disable the per-user flag.
No runtime code, session or user metadata may grant factor trust.

Direct Auth API operations require separate native verification. Application RLS
cannot prohibit Auth enrolment, email/password changes or factor deletion. Do not
claim that an application gate changes the Auth service's own requirements.
