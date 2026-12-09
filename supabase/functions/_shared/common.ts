import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

export const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("FRONTEND_URL") ?? "http://localhost:5173",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-worker-secret",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
};

export function adminClient(): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("Missing Supabase Edge Function secrets");
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "youtube_manager" },
  });
}

export async function authenticatedUser(
  request: Request,
): Promise<{ id: string } | null> {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  if (!token) return null;

  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("Missing Supabase Edge Function secrets");
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) return null;
  return { id: data.user.id };
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected server error";
}

export async function encryptSecret(value: string | null | undefined) {
  if (!value) return null;
  const raw = Deno.env.get("TOKEN_ENCRYPTION_KEY") ?? "";
  const bytes = /^[a-f\d]{64}$/i.test(raw)
    ? Uint8Array.from(raw.match(/.{2}/g)!.map((pair) => parseInt(pair, 16)))
    : Uint8Array.from(atob(raw), (char) => char.charCodeAt(0));
  if (bytes.length !== 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes (base64 or 64 hex characters)");
  }
  const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
    "encrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(value),
    ),
  );
  const tagStart = encrypted.length - 16;
  const ciphertext = encrypted.slice(0, tagStart);
  const tag = encrypted.slice(tagStart);
  return `${btoa(String.fromCharCode(...iv))}.${btoa(String.fromCharCode(...tag))}.${btoa(String.fromCharCode(...ciphertext))}`;
}

export async function decryptSecret(value: string | null | undefined) {
  if (!value) return null;
  const raw = Deno.env.get("TOKEN_ENCRYPTION_KEY") ?? "";
  const bytes = /^[a-f\d]{64}$/i.test(raw)
    ? Uint8Array.from(raw.match(/.{2}/g)!.map((pair) => parseInt(pair, 16)))
    : Uint8Array.from(atob(raw), (char) => char.charCodeAt(0));
  if (bytes.length !== 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes (base64 or 64 hex characters)");
  }
  const [ivPart, tagPart, encryptedPart] = value.split(".");
  if (!ivPart || !tagPart || !encryptedPart) {
    throw new Error("Invalid encrypted secret");
  }
  const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
    "decrypt",
  ]);
  const iv = Uint8Array.from(atob(ivPart), (char) => char.charCodeAt(0));
  const tag = Uint8Array.from(atob(tagPart), (char) => char.charCodeAt(0));
  const ciphertext = Uint8Array.from(atob(encryptedPart), (char) =>
    char.charCodeAt(0)
  );
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    combined,
  );
  return new TextDecoder().decode(plaintext);
}

async function oauthStateHash(state: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(state),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

export async function createOAuthState(
  db: SupabaseClient,
  userId: string,
) {
  const { error: cleanupError } = await db.from("yt_oauth_states")
    .delete()
    .lte("expires_at", new Date().toISOString());
  if (cleanupError) throw cleanupError;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const state = btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  const { error } = await db.from("yt_oauth_states").insert({
    state_hash: await oauthStateHash(state),
    user_id: userId,
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });
  if (error) throw error;
  return state;
}

export async function consumeOAuthState(
  db: SupabaseClient,
  state: string,
): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
  const { data, error } = await db.from("yt_oauth_states")
    .delete()
    .eq("state_hash", await oauthStateHash(state))
    .gt("expires_at", new Date().toISOString())
    .select("user_id")
    .maybeSingle();
  if (error) throw error;
  return data?.user_id ?? null;
}
