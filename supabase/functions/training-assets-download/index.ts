import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const TRAINING_ASSETS_BUCKET = "training-assets";
const STUDENT_SUBMISSIONS_BUCKET = "student-submissions";
const STUDENT_SUBMISSION_SIGNED_URL_TTL_SECONDS = 60;
// Строгий allowlist префиксов — только наши папки в training-assets
const ALLOWED_PREFIXES = ["lesson-audio/", "lesson-files/", "lesson-images/", "student-uploads/", "form-uploads/"];

function isPathAllowed(path: string, bucket: string): boolean {
  if (!path || typeof path !== "string") return false;
  // Запрет path traversal
  if (path.includes("..") || path.includes("//")) return false;
  // Запрет leading slash
  if (path.startsWith("/")) return false;
  if (bucket === STUDENT_SUBMISSIONS_BUCKET) {
    const segments = path.split("/");
    return segments.length >= 5 && segments.every(Boolean) && segments[0] === "student-uploads";
  }
  return bucket === TRAINING_ASSETS_BUCKET && ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

Deno.serve(async (req: Request) => {
if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
return withAdminMfaGate(async (req: Request) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  if (req.method !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const url = new URL(req.url);
    const path = url.searchParams.get("path") || "";
    const name = url.searchParams.get("name") || "file";
    const bucket = url.searchParams.get("bucket") || TRAINING_ASSETS_BUCKET;

    // Guard: проверяем path
    if (!isPathAllowed(path, bucket)) {
      return new Response(
        JSON.stringify({ error: "Invalid or forbidden path" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Аутентификация обязательна и для legacy-файлов, и для private student submissions.
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "Unauthorized" }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Верификация JWT через anon клиент
    const anonClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
    );
    const { data: { user }, error: authError } = await anonClient.auth.getUser(
      authHeader.replace("Bearer ", "")
    );
    if (authError || !user) {
      return new Response(
        JSON.stringify({ error: "Unauthorized" }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // service_role клиент для скачивания и проверок
    const adminClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // form-uploads/* — только admin/superadmin (гостевые загрузки из форм сайта)
    if (path.startsWith("form-uploads/")) {
      const { data: isAdm } = await adminClient.rpc("has_role_v2", {
        _user_id: user.id,
        _role_code: "admin",
      });
      const { data: isSuperAdm } = await adminClient.rpc("has_role_v2", {
        _user_id: user.id,
        _role_code: "super_admin",
      });
      if (!isAdm && !isSuperAdm) {
        return new Response(
          JSON.stringify({ error: "Forbidden" }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    // Для student-uploads — строгая проверка owner/admin по сегментам пути
    if (path.startsWith("student-uploads/")) {
      const segments = path.split("/");
      // Минимум: ["student-uploads", userId, lessonId, blockId, filename]
      if (segments.length < 5 || segments.some(s => s === "")) {
        return new Response(
          JSON.stringify({ error: "Invalid student-uploads path structure" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      const pathUserId = segments[1];
      if (user.id !== pathUserId) {
        // Проверяем admin/superadmin роль через has_role_v2
        const { data: isAdm } = await adminClient.rpc("has_role_v2", {
          _user_id: user.id,
          _role_code: "admin",
        });
        const { data: isSuperAdm } = await adminClient.rpc("has_role_v2", {
          _user_id: user.id,
          _role_code: "super_admin",
        });
        if (!isAdm && !isSuperAdm) {
          return new Response(
            JSON.stringify({ error: "Forbidden" }),
            { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      }
    }

    // Безопасное имя для Content-Disposition
    const safeName = name
      .replace(/[^\w.\-_а-яёА-ЯЁ\s]/g, "_")
      .replace(/_{2,}/g, "_")
      .substring(0, 200);

    // Private student work is handed off only after the owner/admin check
    // above.  The temporary signed URL keeps the storage object private and
    // avoids proxying large video or archive files through the Edge Function.
    if (bucket === STUDENT_SUBMISSIONS_BUCKET) {
      const { data: signed, error: signedError } = await adminClient.storage
        .from(bucket)
        .createSignedUrl(path, STUDENT_SUBMISSION_SIGNED_URL_TTL_SECONDS, {
          download: safeName,
        });
      if (signedError || !signed?.signedUrl) {
        console.error("Signed URL error:", signedError);
        return new Response(
          JSON.stringify({ error: "File not found or download failed" }),
          { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      return new Response(null, {
        status: 302,
        headers: { ...corsHeaders, Location: signed.signedUrl, "Cache-Control": "no-store" },
      });
    }

    const { data: fileData, error: downloadError } = await adminClient.storage
      .from(bucket)
      .download(path);

    if (downloadError || !fileData) {
      console.error("Download error:", downloadError);
      return new Response(
        JSON.stringify({ error: "File not found or download failed" }),
        {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Определяем Content-Type из blob
    const contentType = fileData.type || "application/octet-stream";

    return new Response(fileData, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="${encodeURIComponent(safeName)}"`,
        "Cache-Control": "private, no-cache",
      },
    });
  } catch (err) {
    console.error("Unexpected error in training-assets-download:", err);
    return new Response(
      JSON.stringify({ error: "Internal server error" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
})(req);
});
