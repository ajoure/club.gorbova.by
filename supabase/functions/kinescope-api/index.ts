import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const KINESCOPE_API_V1 = "https://api.kinescope.io/v1";
const KINESCOPE_API_V2 = "https://api.kinescope.io/v2";

interface KinescopeRequest {
  action: string;
  api_token?: string;
  instance_id?: string;
  project_id?: string;
  folder_id?: string; // live folder ID for live events
  video_id?: string;
  live_event_id?: string;
  page?: number;
  per_page?: number;
  // For create_live_event
  name?: string;
}

async function makeRequest(
  baseUrl: string,
  endpoint: string,
  apiToken: string,
  method: string = "GET",
  body?: Record<string, unknown>
): Promise<{ success: boolean; data?: unknown; error?: string; details?: unknown; status_code?: number }> {
  try {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers: {
        "Authorization": `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    let data: unknown;
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      data = await response.json();
    } else {
      const text = await response.text();
      data = { raw: text };
    }

    if (response.ok) {
      return { success: true, data, status_code: response.status };
    }

    // Normalize error from various Kinescope response shapes
    const d = data as Record<string, unknown> | null;
    let errorMsg = `HTTP ${response.status}`;
    if (d) {
      if (typeof d.message === "string") errorMsg = d.message;
      else if (typeof d.error === "string") errorMsg = d.error;
      else if (typeof d.title === "string") errorMsg = d.title;
      else if (d.errors && Array.isArray(d.errors)) errorMsg = (d.errors as Array<{message?: string}>).map(e => e.message || JSON.stringify(e)).join("; ");
    }

    if (response.status === 401) errorMsg = "Неверный API токен Kinescope";
    else if (response.status === 403) errorMsg = "Доступ запрещён";
    else if (response.status === 404) errorMsg = "Ресурс не найден в Kinescope";

    console.error(`[kinescope-api] ${method} ${endpoint} → ${response.status}:`, JSON.stringify(data));

    return { 
      success: false, 
      error: errorMsg,
      details: data,
      status_code: response.status,
    };
  } catch (e) {
    console.error("[kinescope-api] Network error:", e);
    return { 
      success: false, 
      error: e instanceof Error ? e.message : "Ошибка подключения к Kinescope",
    };
  }
}

// Shorthand for v1 requests (existing flow)
function makeV1Request(endpoint: string, apiToken: string, method = "GET", body?: Record<string, unknown>) {
  return makeRequest(KINESCOPE_API_V1, endpoint, apiToken, method, body);
}

// v2 requests for live events
function makeV2Request(endpoint: string, apiToken: string, method = "GET", body?: Record<string, unknown>) {
  return makeRequest(KINESCOPE_API_V2, endpoint, apiToken, method, body);
}

async function getApiTokenFromDb(
  supabaseUrl: string,
  supabaseKey: string,
  instanceId: string
): Promise<string | null> {
  const supabaseClient = createClient(supabaseUrl, supabaseKey);
  const { data: instance } = await supabaseClient
    .from("integration_instances")
    .select("config")
    .eq("id", instanceId)
    .single();
  
  if (instance && instance.config) {
    const config = instance.config as Record<string, unknown>;
    return (config.api_token as string) || null;
  }
  return null;
}

serve(async (req) => {
if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
return withAdminMfaGate(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    // AuthZ: require admin/super_admin (Kinescope proxy can delete production assets)
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token) {
      return new Response(
        JSON.stringify({ success: false, error: "Unauthorized" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // PATCH KINESCOPE-INTERNAL-AUTH: internal service-to-service calls (e.g. live-event-lifecycle)
    // send SUPABASE_SERVICE_ROLE_KEY as Bearer. Treat that as trusted admin without user lookup.
    const isServiceRoleCall = token === supabaseKey;
    const adminSvc = createClient(supabaseUrl, supabaseKey);
    let isConnectionOwner = false;

    if (!isServiceRoleCall) {
      const userClient = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: `Bearer ${token}` } },
      });
      const { data: userData, error: userErr } = await userClient.auth.getUser();
      if (userErr || !userData?.user) {
        return new Response(
          JSON.stringify({ success: false, error: "Unauthorized" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      const { data: isAdmin } = await adminSvc.rpc("has_role_v2", {
        _user_id: userData.user.id, _role_code: "admin",
      });
      const { data: isSuper } = await adminSvc.rpc("has_role_v2", {
        _user_id: userData.user.id, _role_code: "super_admin",
      });
      isConnectionOwner = isSuper === true;
      if (!isAdmin && !isSuper) {
        return new Response(
          JSON.stringify({ success: false, error: "Forbidden" }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
    }


    const request: KinescopeRequest = await req.json();
    const { action, instance_id, api_token: directToken, project_id, folder_id, video_id, live_event_id, page = 1, per_page = 100 } = request;

    // Staff may use the existing connection for video operations. Supplying or
    // validating connection credentials is reserved for the configuration owner.
    if ((action === "validate_token" || directToken) && !isConnectionOwner) {
      return new Response(
        JSON.stringify({ success: false, error: "Superadmin access required" }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    console.log(`Kinescope API action: ${action} internal: ${isServiceRoleCall}`);

    // Get API token
    let apiToken = directToken || null;
    if (!apiToken && instance_id) {
      apiToken = await getApiTokenFromDb(supabaseUrl, supabaseKey, instance_id);
    }
    
    if (!apiToken) {
      return new Response(
        JSON.stringify({ success: false, error: "API токен не найден" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    let result: { success: boolean; data?: unknown; error?: string; projects?: unknown[]; videos?: unknown[] };

    switch (action) {
      // ==================== V1 ACTIONS (existing) ====================
      
      case "validate_token": {
        const projectsResult = await makeV1Request("/projects", apiToken);
        if (projectsResult.success) {
          const projectsData = projectsResult.data as { data?: { id: string; name: string }[] };
          const projects = projectsData.data || [];
          result = {
            success: true,
            projects: projects.map((p) => ({ id: p.id, name: p.name })),
          };
        } else {
          result = projectsResult;
        }
        break;
      }

      case "list_projects": {
        const projectsResult = await makeV1Request(`/projects?page=${page}&per_page=${per_page}`, apiToken);
        if (projectsResult.success) {
          const projectsData = projectsResult.data as { data?: unknown[]; pagination?: unknown };
          result = {
            success: true,
            projects: projectsData.data || [],
            data: { pagination: projectsData.pagination },
          };
        } else {
          result = projectsResult;
        }
        break;
      }

      case "list_videos": {
        const params = new URLSearchParams({ page: String(page), per_page: String(per_page) });
        if (project_id) params.set("project_id", project_id);
        const endpoint = `/videos?${params.toString()}`;
        const videosResult = await makeV1Request(endpoint, apiToken);
        if (videosResult.success) {
          const videosData = videosResult.data as { data?: unknown[]; pagination?: unknown };
          result = {
            success: true,
            videos: videosData.data || [],
            data: { pagination: videosData.pagination },
          };
        } else {
          result = videosResult;
        }
        break;
      }

      case "get_video": {
        if (!video_id) {
          result = { success: false, error: "video_id обязателен" };
          break;
        }
        result = await makeV1Request(`/videos/${video_id}`, apiToken);
        break;
      }

      case "get_embed_code": {
        if (!video_id) {
          result = { success: false, error: "video_id обязателен" };
          break;
        }
        const embedUrl = `https://kinescope.io/embed/${video_id}`;
        result = {
          success: true,
          data: {
            video_id,
            embed_url: embedUrl,
            iframe: `<iframe src="${embedUrl}" width="100%" height="100%" frameborder="0" allow="autoplay; fullscreen; picture-in-picture; encrypted-media; gyroscope; accelerometer; clipboard-write;" allowfullscreen></iframe>`,
          },
        };
        break;
      }

      // ==================== V2 LIVE ACTIONS (new) ====================

      case "list_live_folders": {
        const folderParams = new URLSearchParams({ page: String(page), per_page: String(per_page) });
        // Try v2 live folders endpoint
        const foldersResult = await makeV2Request(`/live/folders?${folderParams.toString()}`, apiToken);
        if (foldersResult.success) {
          result = foldersResult;
        } else {
          // Fallback: extract unique parent_ids from existing live events
          const eventsForFolders = await makeV2Request(`/live/events?per_page=50`, apiToken);
          if (eventsForFolders.success) {
            const evData = eventsForFolders.data as any;
            const events = evData?.data || [];
            const folderMap = new Map<string, string>();
            for (const ev of events) {
              if (ev.parent_id && !folderMap.has(ev.parent_id)) {
                folderMap.set(ev.parent_id, ev.parent_id);
              }
            }
            result = {
              success: true,
              data: { folders: Array.from(folderMap.keys()).map(id => ({ id, name: `Live Folder ${id.substring(0, 8)}...` })) },
            };
          } else {
            result = eventsForFolders;
          }
        }
        break;
      }

      case "create_live_event": {
        const liveFolderId = folder_id;
        if (!liveFolderId) {
          result = { success: false, error: "folder_id (live folder) обязателен" };
          break;
        }
        const recordParent = project_id || liveFolderId;
        // Kinescope API constraint: name.length <= 140
        const KINESCOPE_NAME_MAX = 140;
        const rawName = (request.name || "Новый эфир").trim();
        const safeName = rawName.length > KINESCOPE_NAME_MAX
          ? rawName.slice(0, KINESCOPE_NAME_MAX).trim()
          : rawName;
        if (rawName.length > KINESCOPE_NAME_MAX) {
          console.log(
            `[kinescope-api] create_live_event: name truncated ${rawName.length} -> ${safeName.length}`,
          );
        }
        const createBody: Record<string, unknown> = {
          name: safeName,
          parent_id: liveFolderId,
          type: "one-time",
          record: { parent_id: recordParent },
        };
        console.log("[kinescope-api] create_live_event payload:", JSON.stringify(createBody));
        const createResult = await makeV2Request("/live/events", apiToken, "POST", createBody);
        console.log("[kinescope-api] create_live_event response:", JSON.stringify(createResult));
        result = createResult;
        break;
      }

      case "get_live_event": {
        if (!live_event_id) {
          result = { success: false, error: "live_event_id обязателен" };
          break;
        }
        result = await makeV2Request(`/live/events/${live_event_id}`, apiToken);
        break;
      }

      case "list_live_events": {
        const params = new URLSearchParams({ page: String(page), per_page: String(per_page) });
        if (project_id) params.set("project_id", project_id);
        result = await makeV2Request(`/live/events?${params.toString()}`, apiToken);
        break;
      }

      case "enable_live_event": {
        if (!live_event_id) {
          result = { success: false, error: "live_event_id обязателен" };
          break;
        }
        result = await makeV2Request(`/live/events/${live_event_id}/enable`, apiToken, "PUT");
        break;
      }

      case "complete_live_event": {
        if (!live_event_id) {
          result = { success: false, error: "live_event_id обязателен" };
          break;
        }
        result = await makeV2Request(`/live/events/${live_event_id}/complete`, apiToken, "PUT");
        break;
      }

      case "get_live_event_videos": {
        if (!live_event_id) {
          result = { success: false, error: "live_event_id обязателен" };
          break;
        }
        result = await makeV2Request(`/live/events/${live_event_id}/videos`, apiToken);
        break;
      }

      // Final follow-up sprint PATCH F6: provider delete для live event.
      // 404 трактуется как success (already absent) — фиксируется в DoD контракта.
      case "delete_live_event": {
        if (!live_event_id) {
          result = { success: false, error: "live_event_id обязателен" };
          break;
        }
        const delResult = await makeV2Request(`/live/events/${live_event_id}`, apiToken, "DELETE");
        if (!delResult.success && delResult.status_code === 404) {
          // already absent → success
          result = { success: true, data: { already_absent: true, live_event_id }, status_code: 404 };
        } else {
          result = delResult;
        }
        break;
      }

      // Final follow-up sprint PATCH F6: provider delete для video (replay record).
      // 404 трактуется как success (already absent).
      case "delete_video": {
        if (!video_id) {
          result = { success: false, error: "video_id обязателен" };
          break;
        }
        const delResult = await makeV1Request(`/videos/${video_id}`, apiToken, "DELETE");
        if (!delResult.success && delResult.status_code === 404) {
          result = { success: true, data: { already_absent: true, video_id }, status_code: 404 };
        } else {
          result = delResult;
        }
        break;
      }

      case "sync_live_event": {
        // Sync provider status: get event details + videos (replay check)
        if (!live_event_id) {
          result = { success: false, error: "live_event_id обязателен" };
          break;
        }
        const eventResult = await makeV2Request(`/live/events/${live_event_id}`, apiToken);
        
        // Determine provider_source_status
        let provider_source_status: "ok" | "missing" | "broken" = "ok";
        let provider_error_message: string | null = null;
        let provider_stream_status: string | null = null;

        if (!eventResult.success) {
          if (eventResult.status_code === 404) {
            provider_source_status = "missing";
            provider_error_message = "Событие не найдено в Kinescope (удалено или недоступно)";
          } else {
            provider_source_status = "broken";
            provider_error_message = eventResult.error || `HTTP ${eventResult.status_code}`;
          }
          result = {
            success: false,
            data: {
              event: null,
              videos: null,
              error: provider_error_message,
              status_code: eventResult.status_code,
              provider_source_status,
              provider_error_message,
              provider_stream_status: null,
            },
          };
          break;
        }

        // Event exists — check stream health
        const evData = (eventResult.data as any)?.data || eventResult.data;
        provider_stream_status = evData?.stream?.status || null;
        const hasStream = !!evData?.stream?.id;
        const hasPlayLink = !!evData?.play_link;

        if (!hasStream && !hasPlayLink) {
          provider_source_status = "broken";
          provider_error_message = "Событие существует, но отсутствуют stream и play_link";
        }

        // Fetch videos for replay check
        const videosResult = await makeV2Request(`/live/events/${live_event_id}/videos`, apiToken);

        result = {
          success: true,
          data: {
            event: eventResult.data,
            videos: videosResult.success ? videosResult.data : null,
            error: null,
            status_code: eventResult.status_code,
            provider_source_status,
            provider_error_message,
            provider_stream_status,
          },
        };
        break;
      }

      default:
        result = { success: false, error: `Неизвестное действие: ${action}` };
    }

    return new Response(
      JSON.stringify(result),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
    );
  } catch (error) {
    console.error("Kinescope API error:", error);
    return new Response(
      JSON.stringify({ 
        success: false, 
        error: error instanceof Error ? error.message : "Внутренняя ошибка" 
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
    );
  }
})(req);
});
