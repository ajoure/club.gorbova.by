import { EmailAPIError, type AuthEmailDefinition, type AuthEmailDefinitions } from 'npm:@lovable.dev/email-js@0.1.0'
import { reserveAuthEmail, normalizeAuthEmail } from '../_shared/auth-email-policy.ts'
import { findAuthUserByEmail, isPrivilegedAuthUser, type AuthEmailUserClient } from '../_shared/auth-email-user.ts'

// Called by the pinned SDK only AFTER signature/version/run_id verification.
// This suppresses delivery; it does not assert upstream token rollback.
export function guardAuthEmailDefinitions(
  emails: AuthEmailDefinitions, supabase: AuthEmailUserClient, secret: string,
): AuthEmailDefinitions {
  const guarded = Object.entries(emails).map(([type, definition]) => {
    const render: AuthEmailDefinition = async (data) => {
      const email = normalizeAuthEmail(data.email);
      if (!email) throw new EmailAPIError(403, 'Email delivery unavailable', null);
      // Hook traffic originates at Lovable: its proxy IP is NOT the end user's IP.
      if (!await reserveAuthEmail(supabase, email, null, secret)) {
        throw new EmailAPIError(403, 'Email delivery unavailable', null);
      }
      // email_change may target a new mailbox; also check the existing identity.
      const identities = new Set([email]);
      if (data.old_email) {
        const oldEmail = normalizeAuthEmail(data.old_email);
        if (!oldEmail) throw new EmailAPIError(403, 'Email delivery unavailable', null);
        identities.add(oldEmail);
      }
      for (const identity of identities) {
        const user = await findAuthUserByEmail(supabase, identity);
        if (user && await isPrivilegedAuthUser(supabase, user.id)) {
          // Recovery/signup/invite links can establish sessions too. All email
          // access paths are disabled for this role; password grants are untouched.
          throw new EmailAPIError(403, 'Email delivery unavailable', null);
        }
      }
      return typeof definition === 'function' ? definition(data) : {
        subject: definition.subject, element: await definition.render(data),
      };
    };
    return [type, render];
  });
  return Object.fromEntries(guarded) as AuthEmailDefinitions;
}
