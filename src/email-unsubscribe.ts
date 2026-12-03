import { mountEmailUnsubscribe } from './lib/emailUnsubscribePage';

// Standalone entry: no auth session, app telemetry, third-party scripts or URL logs.
void mountEmailUnsubscribe(document, window, fetch, {
  apiBase: import.meta.env.VITE_SUPABASE_URL,
  publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
});
