// A tablet device secret authorizes connect/backup. OAuth callbacks use a one-time state and PKCE.
class Failure extends Error {
  constructor(readonly status: number) {
    super("Backup request failed");
  }
}

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const serviceRole = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
type DriveConfig = { client_id: string; client_secret: string; encryption_key: string };
const envConfig = {
  client_id: Deno.env.get("GOOGLE_DRIVE_CLIENT_ID"),
  client_secret: Deno.env.get("GOOGLE_DRIVE_CLIENT_SECRET"),
  encryption_key: Deno.env.get("BABA_DRIVE_ENCRYPTION_KEY"),
};

function configured(value: Partial<DriveConfig> | null | undefined): value is DriveConfig {
  return Boolean(value?.client_id && value?.client_secret && value?.encryption_key);
}

async function driveConfig(): Promise<DriveConfig> {
  if (configured(envConfig)) return envConfig;
  const config = await rpc("config", {});
  if (!configured(config)) throw new Failure(503);
  return config;
}
const redirectUri = `${supabaseUrl}/functions/v1/baba-drive/callback`;
const driveScope = "https://www.googleapis.com/auth/drive.file";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function unpack(value: string): Uint8Array<ArrayBuffer> {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
  return Uint8Array.from(decoded, char => char.charCodeAt(0));
}

async function encryptionKey(config: DriveConfig): Promise<CryptoKey> {
  const bytes = unpack(config.encryption_key);
  if (bytes.byteLength !== 32) throw new Failure(503);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(secret: string, config: DriveConfig): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await encryptionKey(config), encoder.encode(secret));
  return `${base64url(nonce)}.${base64url(new Uint8Array(ciphertext))}`;
}

async function unseal(secret: string, config: DriveConfig): Promise<string> {
  const [nonce, payload] = secret.split(".");
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unpack(nonce) }, await encryptionKey(config), unpack(payload));
  return decoder.decode(plaintext);
}

async function rpc(name: string, body: Record<string, unknown>) {
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/baba_mobile_drive_${name}`, {
    method: "POST",
    headers: { apikey: serviceRole!, Authorization: `Bearer ${serviceRole}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    console.warn(`[baba-drive] database ${name} returned ${response.status}`);
    throw new Failure(response.status === 403 ? 403 : 502);
  }
  return response.status === 204 ? null : response.json();
}

const googleErrorReasons = new Set([
  "invalid_client", "invalid_grant", "invalid_scope", "SERVICE_DISABLED",
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT", "accessNotConfigured", "insufficientPermissions",
  "storageQuotaExceeded", "rateLimitExceeded", "userRateLimitExceeded", "notFound",
]);

async function verifyGoogleResponse(response: Response, operation: string) {
  if (response.ok) return;
  const body = await response.json().catch(() => null);
  const error = body?.error;
  const details: Array<{ reason?: unknown } | null> = Array.isArray(error?.details) ? error.details : [];
  const reasons = [error, error?.errors?.[0]?.reason, ...details.map(detail => detail?.reason)];
  const reason = reasons.find(value => typeof value === "string" && googleErrorReasons.has(value));
  console.warn(`[baba-drive] Google ${operation} returned ${response.status}${reason ? ` (${reason})` : ""}`);
  throw new Failure(502);
}

async function exchange(fields: Record<string, string>, config: DriveConfig) {
  const reply = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ ...fields, client_id: config.client_id, client_secret: config.client_secret }),
  });
  await verifyGoogleResponse(reply, fields.grant_type);
  return await reply.json();
}

async function connect(device: string, config: DriveConfig) {
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
  await rpc("prepare", { device_secret: device, state_code: state, verifier_value: verifier });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({ client_id: config.client_id, redirect_uri: redirectUri, scope: `openid email ${driveScope}`,
    response_type: "code", access_type: "offline", prompt: "consent select_account", code_challenge: challenge,
    code_challenge_method: "S256", state }).toString();
  return Response.json({ url: url.href });
}

async function callback(url: URL, config: DriveConfig) {
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state || !code) return plainMessage("الحساب ما اتربطش. ارجع للتطبيق وحاول تاني.", 400);
  const verifier = await rpc("claim", { state_code: state });
  if (!verifier) return plainMessage("الرابط انتهى. افتح ربط Google Drive من التطبيق تاني.", 400);
  const tokens = await exchange({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri }, config);
  if (!tokens.refresh_token || !tokens.access_token) throw new Failure(502);
  if (typeof tokens.scope !== "string" || !tokens.scope.split(/\s+/).includes(driveScope)) {
    return plainMessage("إذن حفظ النسخ على Google Drive لسه محتاج موافقتك. ارجع للتطبيق واربط Google Drive تاني، وعلّم على إذن ملفات Google Drive قبل ما تدوس «متابعة».", 403);
  }
  const identity = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  await verifyGoogleResponse(identity, "account lookup");
  const user = await identity.json();
  if (typeof user.email !== "string") throw new Failure(502);
  await rpc("set", { account_name: user.email, encrypted_credential: await seal(tokens.refresh_token, config) });
  return plainMessage("Google Drive اتربط. تقدر ترجع لتطبيق بابا عبده.");
}

const driveFiles = "https://www.googleapis.com/drive/v3/files";
const folderType = "application/vnd.google-apps.folder";
const folderMarker = "baba_3bdo_mobile";

function driveFileId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Failure(502);
  return value;
}

async function findFile(authorization: Record<string, string>, query: string, operation: string): Promise<string | undefined> {
  const search = new URL(driveFiles);
  search.search = new URLSearchParams({ q: `trashed = false and ${query}`, fields: "files(id)", pageSize: "1" }).toString();
  const response = await fetch(search, { headers: authorization });
  await verifyGoogleResponse(response, operation);
  const { files } = await response.json();
  if (!Array.isArray(files)) throw new Failure(502);
  return files.length ? driveFileId(files[0].id) : undefined;
}

async function backupFolder(authorization: Record<string, string>): Promise<string> {
  const existing = await findFile(authorization,
    `mimeType = '${folderType}' and appProperties has { key='baba_backup_folder' and value='${folderMarker}' }`, "folder lookup");
  if (existing) return existing;

  const folder = await fetch(`${driveFiles}?fields=id`, {
    method: "POST",
    headers: { ...authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "بابا عبده - النسخ الاحتياطية", mimeType: folderType,
      appProperties: { baba_backup_folder: folderMarker } }),
  });
  await verifyGoogleResponse(folder, "folder creation");
  return driveFileId((await folder.json()).id);
}

async function backup(device: string, config: DriveConfig) {
  const job = await rpc("job", { device_secret: device });
  if (!job.connected || !job.snapshot || !job.credential) {
    return Response.json({ connected: job.connected, account: job.account, uploaded_at: job.uploaded_at });
  }
  const jobId = `baba-${job.day}`;
  const tokens = await exchange({ grant_type: "refresh_token", refresh_token: await unseal(job.credential, config) }, config);
  const authorization = { Authorization: `Bearer ${tokens.access_token}` };
  const folderId = await backupFolder(authorization);
  const existing = await findFile(authorization,
    `'${folderId}' in parents and appProperties has { key='baba_backup_day' and value='${jobId}' }`, "backup lookup");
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
    await verifyGoogleResponse(upload, "backup upload");
  }
  const uploadedAt = await rpc("done", { link_id: job.generation, backup_day: job.day });
  return Response.json({ connected: true, account: job.account, uploaded_at: uploadedAt });
}

function plainMessage(message: string, status = 200) {
  return new Response(message, { status, headers: {
    "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  } });
}

async function setup(request: Request): Promise<Response> {
  if (configured(envConfig)) return plainMessage("إعداد Google اتحفظ بالفعل.", 409);
  if (!request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded")) {
    return plainMessage("افتح ملف إعداد بابا عبده واملأ الخانات.", 415);
  }
  const input = await request.text();
  if (input.length > 2048) return plainMessage("بيانات الإعداد أكبر من المطلوب.", 413);
  const fields = new URLSearchParams(input);
  const code = fields.get("setup_code") ?? "";
  const id = fields.get("client_id")?.trim() ?? "";
  const secret = fields.get("client_secret")?.trim() ?? "";
  if (!/^[a-f0-9]{64}$/.test(code)) return plainMessage("ملف الإعداد مش صالح.", 403);
  if (!/^[a-zA-Z0-9_-]{10,210}\.apps\.googleusercontent\.com$/.test(id)
    || !/^GOCSPX-[a-zA-Z0-9_-]{10,120}$/.test(secret)) {
    return plainMessage("راجع Client ID وClient Secret من صفحة Google.", 400);
  }
  try {
    await rpc("install", { setup_secret: code, oauth_client_id: id, oauth_client_secret: secret });
    return plainMessage("إعداد Google اتحفظ. ارجع لبابا عبده على التابلت واختار «اربط Google Drive».");
  } catch (error) {
    const status = error instanceof Failure ? error.status : 502;
    return status === 403
      ? plainMessage("ملف الإعداد انتهى أو اتستخدم بالفعل.", status)
      : plainMessage("إعداد Google ما اتحفظش. جرّب تاني.", status);
  }
}

Deno.serve(async (request) => {
  const url = new URL(request.url);
  const isCallback = request.method === "GET" && url.pathname.endsWith("/callback");
  try {
    if (!supabaseUrl || !serviceRole) throw new Failure(503);
    if (isCallback) return await callback(url, await driveConfig());
    if (request.method !== "POST") throw new Failure(405);
    if (url.pathname.endsWith("/setup")) return await setup(request);
    if (!url.pathname.endsWith("/connect") && !url.pathname.endsWith("/backup")) throw new Failure(404);
    const body = await request.json();
    const device = body.device_secret;
    if (typeof device !== "string" || !/^[0-9a-f]{64}$/.test(device)) throw new Failure(403);
    if (url.pathname.endsWith("/connect")) return await connect(device, await driveConfig());
    if (url.pathname.endsWith("/backup")) return await backup(device, await driveConfig());
    throw new Failure(404);
  } catch (error) {
    const status = error instanceof Failure ? error.status : 502;
    return isCallback ? plainMessage("ربط Drive ما كملش. ارجع للتطبيق وحاول تاني.", status)
      : Response.json({ error: "Backup request failed" }, { status });
  }
});
