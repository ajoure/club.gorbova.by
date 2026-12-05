import { BROADCAST_EMAIL_IMAGE_UPLOAD_RELEASED } from "@/lib/featureFlags";
import { useId, useRef, useState } from "react";
import { Copy, ImagePlus, Loader2 } from "lucide-react";
import { usePermissions } from "@/hooks/usePermissions";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  BROADCAST_EMAIL_IMAGE_ACCEPT,
  BROADCAST_EMAIL_IMAGE_BUCKET,
  broadcastEmailImageUrl,
  decodeBroadcastEmailImage,
  validateBroadcastEmailImage,
} from "@/lib/broadcastEmailImage";

export function BroadcastEmailImageUpload() {
  return BROADCAST_EMAIL_IMAGE_UPLOAD_RELEASED ? <EnabledBroadcastEmailImageUpload /> : null;
}

function EnabledBroadcastEmailImageUpload() {
  const { isAdmin, loading } = usePermissions();
  const inputRef = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  // Storage RLS independently enforces this role check.
  if (loading || !isAdmin()) return null;

  const upload = async (file?: File) => {
    if (!file || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setCopied(false);
    setUrl("");
    let uploading = false;
    try {
      const { contentType, extension } = await validateBroadcastEmailImage(file);
      await decodeBroadcastEmailImage(file);
      // Do not publish original filenames or user IDs. Never overwrite an email's existing image.
      const path = `${crypto.randomUUID()}.${extension}`;
      // Validate the configured address before uploading: no orphan upload on bad config.
      const imageUrl = broadcastEmailImageUrl(path, import.meta.env.VITE_SUPABASE_URL);
      const bucket = supabase.storage.from(BROADCAST_EMAIL_IMAGE_BUCKET);
      uploading = true;
      const { error: uploadError } = await bucket.upload(path, file, {
        contentType,
        upsert: false,
        cacheControl: "31536000",
      });
      if (uploadError) throw uploadError;
      setUrl(imageUrl);
    } catch (cause) {
      setError(uploading
        ? "Не удалось подтвердить загрузку. Ссылка не получена. Проверьте соединение и хранилище перед повторной загрузкой."
        : cause instanceof Error ? cause.message : "Не удалось прочитать картинку.");
    } finally {
      inFlight.current = false;
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setError("");
    } catch {
      setCopied(false);
      setError("Не удалось скопировать автоматически. Выделите ссылку и скопируйте вручную.");
    }
  };

  return (
    <div className="min-w-0 space-y-2 rounded-md border p-3" data-testid="broadcast-email-image-upload">
      <input ref={inputRef} type="file" accept={BROADCAST_EMAIL_IMAGE_ACCEPT} className="hidden"
        aria-label="Выбрать картинку для письма" disabled={busy}
        onChange={(event) => void upload(event.target.files?.[0])} />
      <Button type="button" variant="outline" size="sm" disabled={busy}
        onClick={() => inputRef.current?.click()}>
        {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ImagePlus className="mr-2 h-4 w-4" />}
        {busy ? "Загружаем картинку…" : "Загрузить картинку"}
      </Button>
      <p className="text-xs text-muted-foreground">
        PNG, JPG, GIF или WebP · до 5 МБ. Картинка будет доступна всем по ссылке.
        Не загружайте личные документы и конфиденциальные данные.
      </p>
      {url && <div className="min-w-0 space-y-2">
        <Label htmlFor={id}>Публичная ссылка на картинку</Label>
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
          <Input id={id} value={url} readOnly className="min-w-0 flex-1"
            onFocus={(event) => event.target.select()} />
          <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => void copy()}>
            <Copy className="mr-2 h-4 w-4" />{copied ? "Скопировано" : "Скопировать"}
          </Button>
        </div>
        <p role="status" className="text-xs text-muted-foreground">
          Картинка загружена. Вставьте ссылку в атрибут src тега &lt;img&gt; в HTML письма.
        </p>
      </div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
