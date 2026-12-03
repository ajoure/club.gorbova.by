import { BroadcastSmtpError } from './manualEmailQueue.ts';
import { prepareBroadcastUnsubscribe, appendBroadcastUnsubscribe, assertBroadcastEmailAllowed, SuppressedBroadcastRecipient } from './unsubscribePolicy.ts';

export interface EmailAccount {
  id: string;
  email: string;
  smtp_host: string;
  smtp_port: number;
  smtp_password: string;
  smtp_encryption: string;
  from_name: string;
  from_email: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function b64Utf8(value: string): string {
  const bytes = encoder.encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function wrapBase64(value: string, lineLength = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < value.length; i += lineLength) {
    lines.push(value.slice(i, i + lineLength));
  }
  return lines.join("\r\n");
}

function parseSmtpCode(response: string): number {
  const m = response.match(/^(\d{3})/m);
  return m ? Number(m[1]) : 0;
}

export async function sendEmailViaSMTP(params: {
  to: string;
  subject: string;
  html: string;
  account: EmailAccount;
  db: any;
  apiBase: string;
}): Promise<boolean> {
  const { account } = params;
  let unsubscribe: { pageUrl: string; oneClickUrl: string };
  try { unsubscribe = await prepareBroadcastUnsubscribe(params.db, params.to, params.apiBase); }
  catch (error) {
    if (error instanceof SuppressedBroadcastRecipient) throw error;
    throw new BroadcastSmtpError(0, false); // policy lookup failed BEFORE any SMTP attempt
  }
  const html = appendBroadcastUnsubscribe(params.html, unsubscribe.pageUrl);

  let smtpHost = account.smtp_host;
  let smtpPort = account.smtp_port || 465;
  const username = account.email;
  let password = account.smtp_password;
  const fromName = account.from_name || "Gorbova.by";
  const fromEmail = account.from_email || account.email;

  if (!smtpHost) {
    const domain = username.split("@")[1]?.toLowerCase();
    const smtpSettings: Record<string, { host: string; port: number }> = {
      "yandex.ru": { host: "smtp.yandex.ru", port: 465 },
      "yandex.com": { host: "smtp.yandex.ru", port: 465 },
      "gmail.com": { host: "smtp.gmail.com", port: 465 },
      "mail.ru": { host: "smtp.mail.ru", port: 465 },
    };
    const detected = smtpSettings[domain] || { host: "smtp.yandex.ru", port: 465 };
    smtpHost = detected.host;
    smtpPort = detected.port;
  }

  if (!password && smtpHost.includes("yandex")) {
    password = Deno.env.get("YANDEX_SMTP_PASSWORD") || "";
  }

  if (!password) {
    throw new Error(`SMTP password not set for ${username}`);
  }

  let conn: Deno.TlsConn | undefined;
  let dataSubmitted = false;
  const timeout = setTimeout(() => { try { conn?.close(); } catch { /* closed */ } }, 20_000);
  try {
    conn = await Deno.connectTls({ hostname: smtpHost, port: smtpPort });

  async function readResponse(): Promise<string> {
    let out = "";
    const buf = new Uint8Array(4096);
    while (!out.includes("\n")) {
      const n = await conn!.read(buf);
      if (n === null) break;
      out += decoder.decode(buf.subarray(0, n));
      if (n < buf.length) break;
    }
    return out;
  }

  async function sendCommand(cmd: string, expectCodes?: number[]): Promise<string> {
    await conn!.write(encoder.encode(cmd + "\r\n"));
    const response = await readResponse();
    if (expectCodes && expectCodes.length) {
      const code = parseSmtpCode(response);
      if (!expectCodes.includes(code)) {
        throw new BroadcastSmtpError(code, false);
      }
    }
    return response;
  }

  try {
    const greeting = await readResponse();
    if (parseSmtpCode(greeting) !== 220) throw new Error(`SMTP greeting failed`);

    const domain = username.split("@")[1] || "gorbova.by";
    await sendCommand(`EHLO ${domain}`, [250]);
    await sendCommand("AUTH LOGIN", [334]);
    await sendCommand(b64Utf8(username), [334]);
    
    const passResp = await sendCommand(b64Utf8(password));
    if (parseSmtpCode(passResp) !== 235) throw new BroadcastSmtpError(parseSmtpCode(passResp), false);

    await assertBroadcastEmailAllowed(params.db, params.to); // recheck after auth, before envelope/data
    await sendCommand(`MAIL FROM:<${fromEmail}>`, [250]);
    await sendCommand(`RCPT TO:<${params.to}>`, [250, 251]);
    await sendCommand("DATA", [354]);

    const boundary = `boundary_${crypto.randomUUID()}`;
    const subjectEncoded = `=?UTF-8?B?${b64Utf8(params.subject)}?=`;
    const htmlPart = wrapBase64(b64Utf8(html));

    const dataLines = [
      `From: "${fromName}" <${fromEmail}>`,
      `To: ${params.to}`,
      `Subject: ${subjectEncoded}`,
      `List-Unsubscribe: <${unsubscribe.oneClickUrl}>`,
      `List-Unsubscribe-Post: List-Unsubscribe=One-Click`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      `Content-Type: text/html; charset=UTF-8`,
      `Content-Transfer-Encoding: base64`,
      "",
      htmlPart,
      "",
      `--${boundary}--`,
      "",
      ".",
    ].join("\r\n");

    dataSubmitted = true;
    await conn!.write(encoder.encode(dataLines + "\r\n"));
    const dataResp = await readResponse();
    if (parseSmtpCode(dataResp) !== 250) throw new BroadcastSmtpError(parseSmtpCode(dataResp), parseSmtpCode(dataResp) === 0);

    try { await sendCommand("QUIT"); } catch { /* ignore */ }
    return true;
  } finally {
    clearTimeout(timeout);
    try { conn?.close(); } catch { /* ignore */ }
  }
  } catch (error) {
    clearTimeout(timeout);
    if (error instanceof BroadcastSmtpError || error instanceof SuppressedBroadcastRecipient) throw error;
    throw new BroadcastSmtpError(0, dataSubmitted);
  }
}

