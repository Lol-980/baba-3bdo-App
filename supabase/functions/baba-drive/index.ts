// A tablet device secret authorizes connect/backup. OAuth callbacks use a one-time state and PKCE.
class Failure extends Error {
  constructor(readonly status: number) {
    super("Backup request failed");
  }
}

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const serviceRole = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const clientId = Deno.env.get("GOOGLE_DRIVE_CLIENT_ID");
const clientSecret = Deno.env.get("GOOGLE_DRIVE_CLIENT_SECRET");
const vaultKey = Deno.env.get("BABA_DRIVE_ENCRYPTION_KEY");
const redirectUri = `${supabaseUrl}/functions/v1/baba-drive/callback`;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function unpack(value: string): Uint8Array<ArrayBuffer> {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
  return Uint8Array.from(decoded, char => char.charCodeAt(0));
}

async function encryptionKey(): Promise<CryptoKey> {
  const bytes = unpack(vaultKey!);
  if (bytes.byteLength !== 32) throw new Failure(503);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(secret: string): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await encryptionKey(), encoder.encode(secret));
  return `${base64url(nonce)}.${base64url(new Uint8Array(ciphertext))}`;
}

async function unseal(secret: string): Promise<string> {
  const [nonce, payload] = secret.split(".");
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unpack(nonce) }, await encryptionKey(), unpack(payload));
  return decoder.decode(plaintext);
}

async function rpc(name: string, body: Record<string, unknown>) {
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/baba_mobile_drive_${name}`, {
    method: "POST",
    headers: { apikey: serviceRole!, Authorization: `Bearer ${serviceRole}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Failure(response.status === 403 ? 403 : 502);
  return response.status === 204 ? null : response.json();
}

async function exchange(fields: Record<string, string>) {
  const reply = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ ...fields, client_id: clientId!, client_secret: clientSecret! }),
  });
  if (!reply.ok) throw new Failure(502);
  return await reply.json();
}

function page(message: string, status = 200) {
  return new Response(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>بابا عبده</title><main><h1>بابا عبده</h1><p>${message}</p></main></html>`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" },
  });
}

async function connect(device: string) {
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
  await rpc("prepare", { device_secret: device, state_code: state, verifier_value: verifier });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({ client_id: clientId!, redirect_uri: redirectUri, scope: "openid email https://www.googleapis.com/auth/drive.file",
    response_type: "code", access_type: "offline", prompt: "consent select_account", code_challenge: challenge,
    code_challenge_method: "S256", state }).toString();
  return Response.json({ url: url.href });
}

async function callback(url: URL) {
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state || !code) return page("الحساب ما اتربطش. ارجع للتطبيق وحاول تاني.", 400);
  const verifier = await rpc("claim", { state_code: state });
  if (!verifier) return page("الرابط انتهى. افتح ربط Google Drive من التطبيق تاني.", 400);
  const tokens = await exchange({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri });
  if (!tokens.refresh_token || !tokens.access_token) throw new Failure(502);
  const identity = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  if (!identity.ok) throw new Failure(502);
  const user = await identity.json();
  if (typeof user.email !== "string") throw new Failure(502);
  await rpc("set", { account_name: user.email, encrypted_credential: await seal(tokens.refresh_token) });
  return page("Google Drive اتربط. تقدر ترجع لتطبيق بابا عبده.");
}

const driveFiles = "https://www.googleapis.com/drive/v3/files";
const folderType = "application/vnd.google-apps.folder";
const folderMarker = "baba_3bdo_mobile";

function driveFileId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Failure(502);
  return value;
}

async function findFile(authorization: Record<string, string>, query: string): Promise<string | undefined> {
  const search = new URL(driveFiles);
  search.search = new URLSearchParams({ q: `trashed = false and ${query}`, fields: "files(id)", pageSize: "1" }).toString();
  const response = await fetch(search, { headers: authorization });
  if (!response.ok) throw new Failure(502);
  const { files } = await response.json();
  if (!Array.isArray(files)) throw new Failure(502);
  return files.length ? driveFileId(files[0].id) : undefined;
}

async function backupFolder(authorization: Record<string, string>): Promise<string> {
  const existing = await findFile(authorization,
    `mimeType = '${folderType}' and appProperties has { key='baba_backup_folder' and value='${folderMarker}' }`);
  if (existing) return existing;

  const folder = await fetch(`${driveFiles}?fields=id`, {
    method: "POST",
    headers: { ...authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "بابا عبده - النسخ الاحتياطية", mimeType: folderType,
      appProperties: { baba_backup_folder: folderMarker } }),
  });
  if (!folder.ok) throw new Failure(502);
  return driveFileId((await folder.json()).id);
}

async function backup(device: string) {
  const job = await rpc("job", { device_secret: device });
  if (!job.connected || !job.snapshot || !job.credential) {
    return Response.json({ connected: job.connected, account: job.account, uploaded_at: job.uploaded_at });
  }
  const jobId = `baba-${job.day}`;
  const tokens = await exchange({ grant_type: "refresh_token", refresh_token: await unseal(job.credential) });
  const authorization = { Authorization: `Bearer ${tokens.access_token}` };
  const folderId = await backupFolder(authorization);
  const existing = await findFile(authorization,
    `'${folderId}' in parents and appProperties has { key='baba_backup_day' and value='${jobId}' }`);
  if (!existing) {
    const boundary = crypto.randomUUID();
    const at = new Date().toISOString();
    const metadata = JSON.stringify({ name: `BABA-3BDO-${job.day}.json`, mimeType: "application/json",
      parents: [folderId], appProperties: { baba_backup_day: jobId } });
    const body = JSON.stringify({ version: 1, saved_at: at, data: job.snapshot });
    const upload = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
      method: "POST",
      headers: { ...authorization, "Content-Type": `multipart/related; boundary=${boundary}` },
      body: `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${body}\r\n--${boundary}--\r\n`,
    });
    if (!upload.ok) throw new Failure(502);
  }
  const uploadedAt = await rpc("done", { link_id: job.generation, backup_day: job.day });
  return Response.json({ connected: true, account: job.account, uploaded_at: uploadedAt });
}

Deno.serve(async (request) => {
  const url = new URL(request.url);
  const isCallback = request.method === "GET" && url.pathname.endsWith("/callback");
  try {
    if (!supabaseUrl || !serviceRole || !clientId || !clientSecret || !vaultKey) throw new Failure(503);
    if (isCallback) return await callback(url);
    if (request.method !== "POST") throw new Failure(405);
    const body = await request.json();
    const device = body.device_secret;
    if (typeof device !== "string" || !/^[0-9a-f]{64}$/.test(device)) throw new Failure(403);
    if (url.pathname.endsWith("/connect")) return await connect(device);
    if (url.pathname.endsWith("/backup")) return await backup(device);
    throw new Failure(404);
  } catch (error) {
    const status = error instanceof Failure ? error.status : 502;
    return isCallback ? page("ربط Drive ما كملش. ارجع للتطبيق وحاول تاني.", status)
      : Response.json({ error: "Backup request failed" }, { status });
  }
});
