import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import handler from "./handler.tsx";

Deno.serve(withAdminMfaGate(handler));
