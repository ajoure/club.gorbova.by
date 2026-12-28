import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { TELEGRAM_BUSINESS_ALLOWED_UPDATES } from '../_shared/telegram-business.ts';
import { TELEGRAM_MONITORING_UPDATES } from '../_shared/telegram-monitoring.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface BotAction {
  action: 'check_connection' | 'set_webhook' | 'delete_webhook' | 'get_me' | 'check_chat_rights' | 'update_webhook';
  bot_id?: string;
  bot_token?: string;
  chat_id?: number;
  channel_id?: number;
}

// Telegram API helper
async function telegramRequest(botToken: string, method: string, params?: Record<string, unknown>) {
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  const options: RequestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  };
  if (params) {
    options.body = JSON.stringify(params);
  }
  const response = await fetch(url, options);
  return response.json();
}

Deno.serve(async (req) => {
if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }
return withAdminMfaGate(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    
    // Two-client pattern: anon for auth, service for DB operations
    const supabaseAuth = createClient(supabaseUrl, supabaseAnonKey);
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Verify auth
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authError } = await supabaseAuth.auth.getUser(token);
    
    if (authError || !user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Bot credentials and webhook configuration belong only to super_admin.
    // Operational messaging and member-management use separate endpoints.
    const { data: hasPermission, error: permissionError } = await supabase.rpc('has_role_v2', {
      _user_id: user.id,
      _role_code: 'super_admin',
    });

    if (permissionError || hasPermission !== true) {
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body: BotAction = await req.json();
    const { action, bot_id, bot_token: providedToken, chat_id, channel_id } = body;

    let botToken = providedToken;

    // Get bot token from database if bot_id provided
    if (bot_id && !botToken) {
      const { data: bot, error: botError } = await supabase
        .from('telegram_bots')
        .select('bot_token_encrypted')
        .eq('id', bot_id)
        .single();

      if (botError || !bot) {
        return new Response(JSON.stringify({ error: 'Bot not found' }), {
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      botToken = bot.bot_token_encrypted;
    }

    if (!botToken) {
      return new Response(JSON.stringify({ error: 'Bot token required' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    switch (action) {
      case 'get_me':
      case 'check_connection': {
        const result = await telegramRequest(botToken, 'getMe');
        
        if (result.ok) {
          // Update bot record if bot_id provided
          if (bot_id) {
            await supabase
              .from('telegram_bots')
              .update({
                bot_id: result.result.id,
                last_check_at: new Date().toISOString(),
                error_message: null,
              })
              .eq('id', bot_id);
          }
          
          // Log admin action
          await supabase.from('audit_logs').insert({
            action: 'telegram_bot_check',
            actor_user_id: user.id,
            meta: {
              bot_id,
              action: 'check_connection',
              result: 'success',
              bot_username: result.result.username,
            },
          });
          
          return new Response(JSON.stringify({
            success: true,
            bot: result.result,
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        } else {
          // Update error if bot_id provided
          if (bot_id) {
            await supabase
              .from('telegram_bots')
              .update({
                last_check_at: new Date().toISOString(),
                error_message: result.description || 'Unknown error',
              })
              .eq('id', bot_id);
          }
          
          // Log admin action
          await supabase.from('audit_logs').insert({
            action: 'telegram_bot_check',
            actor_user_id: user.id,
            meta: {
              bot_id,
              action: 'check_connection',
              result: 'error',
              error: result.description,
            },
          });
          
          return new Response(JSON.stringify({
            success: false,
            error: result.description || 'Failed to connect to Telegram',
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'set_webhook': {
        if (!bot_id) {
          return new Response(JSON.stringify({ error: 'bot_id required for webhook setup' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const webhookUrl = `${supabaseUrl}/functions/v1/telegram-webhook?bot_id=${bot_id}`;
        const webhookPayload: Record<string, unknown> = {
          url: webhookUrl,
          drop_pending_updates: false,
          allowed_updates: [
            'message', 'message_reaction', 'message_reaction_count', 'chat_member',
            'my_chat_member', 'chat_join_request', 'callback_query',
            ...TELEGRAM_BUSINESS_ALLOWED_UPDATES,
            ...TELEGRAM_MONITORING_UPDATES,
          ],
        };
        const webhookSecret = Deno.env.get('TELEGRAM_WEBHOOK_SECRET');
        if (!webhookSecret) {
          return new Response(JSON.stringify({
            success: false,
            error: 'telegram_webhook_secret_not_configured',
          }), {
            status: 503,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        webhookPayload.secret_token = webhookSecret;
        const result = await telegramRequest(botToken, 'setWebhook', webhookPayload);

        // Log admin action
        await supabase.from('audit_logs').insert({
          action: 'telegram_webhook_set',
          actor_user_id: user.id,
          meta: {
            bot_id,
            webhook_url: webhookUrl,
            result: result.ok ? 'success' : 'error',
          },
        });

        return new Response(JSON.stringify({
          success: result.ok,
          webhook_url: webhookUrl,
          result,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'delete_webhook': {
        const result = await telegramRequest(botToken, 'deleteWebhook');
        
        // Log admin action
        await supabase.from('audit_logs').insert({
          action: 'telegram_webhook_delete',
          actor_user_id: user.id,
          meta: {
            bot_id,
            result: result.ok ? 'success' : 'error',
          },
        });
        
        return new Response(JSON.stringify({
          success: result.ok,
          result,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'update_webhook': {
        if (!bot_id) {
          return new Response(JSON.stringify({ error: 'bot_id required for webhook update' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // Idempotent: check current webhook info first
        const webhookInfo = await telegramRequest(botToken, 'getWebhookInfo', {});
        const currentUpdates: string[] = webhookInfo.result?.allowed_updates || [];
        const businessRequiredUpdates = [
          'message', 'message_reaction', 'message_reaction_count', 'chat_member',
          'my_chat_member', 'chat_join_request', 'callback_query',
          ...TELEGRAM_BUSINESS_ALLOWED_UPDATES,
          ...TELEGRAM_MONITORING_UPDATES,
        ];
        const missingUpdates = businessRequiredUpdates.filter(u => !currentUpdates.includes(u));
        const requiredUpdates = [...new Set([...currentUpdates, ...businessRequiredUpdates])];
        const webhookSecret = Deno.env.get('TELEGRAM_WEBHOOK_SECRET');

        if (!webhookSecret) {
          return new Response(JSON.stringify({
            success: false,
            error: 'telegram_webhook_secret_not_configured',
          }), {
            status: 503,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // Telegram does not expose whether secret_token is already installed.
        // If a secret is configured, always re-apply setWebhook so enabling or
        // rotating it cannot leave Telegram sending unsigned requests.
        const currentUrl = webhookInfo.result?.url;
        if (!currentUrl) {
          return new Response(JSON.stringify({ error: 'No webhook URL set. Use set_webhook first.' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const updatePayload: Record<string, unknown> = {
          url: currentUrl,
          drop_pending_updates: false,
          allowed_updates: requiredUpdates,
        };
        if (webhookSecret) updatePayload.secret_token = webhookSecret;
        const updateResult = await telegramRequest(botToken, 'setWebhook', updatePayload);

        if (updateResult.ok) {
          await supabase.from('audit_logs').insert({
            action: 'telegram.webhook.updated',
            actor_user_id: user.id,
            meta: {
              bot_id,
              added_updates: missingUpdates,
              all_updates: requiredUpdates,
            },
          });
        }

        return new Response(JSON.stringify({
          success: updateResult.ok,
          added_updates: missingUpdates,
          all_updates: requiredUpdates,
          result: updateResult,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'check_chat_rights': {
        if (!chat_id && !channel_id) {
          return new Response(JSON.stringify({ error: 'chat_id or channel_id required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // Get bot info first
        const meResult = await telegramRequest(botToken, 'getMe');
        if (!meResult.ok) {
          return new Response(JSON.stringify({
            success: false,
            error: 'Failed to get bot info: ' + (meResult.description || 'Unknown error'),
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const botUserId = meResult.result.id;
        const results: { chat?: any; channel?: any } = {};

        // Check chat rights
        if (chat_id) {
          const memberResult = await telegramRequest(botToken, 'getChatMember', {
            chat_id,
            user_id: botUserId,
          });

          if (!memberResult.ok) {
            results.chat = {
              success: false,
              error: memberResult.description || 'Failed to check chat member',
              is_member: false,
              is_admin: false,
              can_invite_users: false,
              can_restrict_members: false,
            };
          } else {
            const member = memberResult.result;
            const isAdmin = member.status === 'administrator' || member.status === 'creator';
            results.chat = {
              success: true,
              status: member.status,
              is_admin: isAdmin,
              can_invite_users: member.can_invite_users || member.status === 'creator',
              can_restrict_members: member.can_restrict_members || member.status === 'creator',
              can_promote_members: member.can_promote_members || member.status === 'creator',
            };
          }
        }

        // Check channel rights
        if (channel_id) {
          const memberResult = await telegramRequest(botToken, 'getChatMember', {
            chat_id: channel_id,
            user_id: botUserId,
          });

          if (!memberResult.ok) {
            results.channel = {
              success: false,
              error: memberResult.description || 'Failed to check channel member',
              is_member: false,
              is_admin: false,
              can_invite_users: false,
              can_restrict_members: false,
            };
          } else {
            const member = memberResult.result;
            const isAdmin = member.status === 'administrator' || member.status === 'creator';
            results.channel = {
              success: true,
              status: member.status,
              is_admin: isAdmin,
              can_invite_users: member.can_invite_users || member.status === 'creator',
              can_restrict_members: member.can_restrict_members || member.status === 'creator',
              can_post_messages: member.can_post_messages || member.status === 'creator',
            };
          }
        }

        return new Response(JSON.stringify({
          success: true,
          ...results,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      default:
        return new Response(JSON.stringify({ error: 'Unknown action' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

  } catch (error) {
    console.error('Bot actions error:', error);
    return new Response(JSON.stringify({ error: error instanceof Error ? error.message : 'Unknown error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
})(req);
});
