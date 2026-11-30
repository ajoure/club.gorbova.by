"""Bind reviewed public fallback URLs only in the disposable copy function export."""
from pathlib import Path
import hashlib

APP_URL='https://new.gorbova.by'
BINDINGS=(
 ('_shared/public-app-host.ts',"export const PUBLIC_APP_HOST: string = readEnv() ?? DEFAULT_PUBLIC_APP_HOST;",f"export const PUBLIC_APP_HOST: string = '{APP_URL}';",1),
 ('bepaid-create-token/index.ts',"req.headers.get('origin') || 'https://lovable.app'",f"req.headers.get('origin') || '{APP_URL}'",2),
 ('live-event-notifications-cron/index.ts',"const siteUrl = Deno.env.get('SITE_URL') || 'https://gorbova.lovable.app';",f"const siteUrl = '{APP_URL}';",1),
 ('telegram-admin-chat/index.ts','const appUrl = Deno.env.get("APP_URL") || Deno.env.get("SITE_URL") || "https://gorbova.lovable.app";',f'const appUrl = "{APP_URL}";',1),
 ('telegram-ai-support/index.ts',"const siteUrl = Deno.env.get('SITE_URL') || 'https://gorbova.lovable.app';",f"const siteUrl = '{APP_URL}';",1),
 ('telegram-kick-violators/index.ts',"'https://gorbova.lovable.app/pricing'",repr(APP_URL+'/pricing'),1),
 ('telegram-mass-broadcast/index.ts',"const appOrigin = Deno.env.get('APP_URL') || Deno.env.get('SUPABASE_URL')?.replace('.supabase.co', '') || 'https://gorbova.lovable.app';",f"const appOrigin = '{APP_URL}';",1),
 ('telegram-webhook/index.ts',"'https://gorbova.lovable.app/images/club-logo.png'",repr(APP_URL+'/images/club-logo.png'),1),
)

def bind_copy_app_urls(scratch):
    root=Path(scratch)/'supabase/functions'
    prepared=[]
    # Validate every reviewed statement before writing even a disposable file.
    for relative,old,new,count in BINDINGS:
        path=root/relative
        content=path.read_text()
        if content.count(old)!=count:
            raise RuntimeError('STOP public app URL binding drift: '+relative)
        prepared.append((path,relative,content.replace(old,new),count))
    report=[]
    for path,relative,content,count in prepared:
        path.write_text(content)
        report.append({'file':relative,'substitutions':count,'sha256':hashlib.sha256(content.encode()).hexdigest()})
    return {'public_app_url':APP_URL,'files_changed':len(report),'substitutions':sum(x['substitutions'] for x in report),'files':report}
