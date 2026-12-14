import {
  adminClient,
  authenticatedUser,
  corsHeaders,
  decryptSecret,
  encryptSecret,
  errorMessage,
  json,
  createOAuthState,
  consumeOAuthState,
} from "../_shared/common.ts";
import { S3Client, PutObjectCommand, DeleteObjectCommand } from "npm:@aws-sdk/client-s3";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner";

const scopes = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
];

class ReauthRequiredError extends Error {}

function required(name: string) {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing Edge Function secret: ${name}`);
  return value;
}

function oauthRedirectUri() {
  return `${required("SUPABASE_URL")}/functions/v1/api/youtube/oauth/callback`;
}

function r2Client() {
  const accountId = required("R2_ACCOUNT_ID");
  return new S3Client({
    region: Deno.env.get("R2_REGION") ?? "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: required("R2_ACCESS_KEY_ID"),
      secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
    },
  });
}

async function syncChannels(db: ReturnType<typeof adminClient>, userId: string, accessToken: string) {
  const response = await fetch(
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true&maxResults=50",
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? "Could not load YouTube channels");
  const records = (result.items ?? []).map((channel: Record<string, any>) => ({
    user_id: userId,
    channel_id: channel.id,
    channel_title: channel.snippet?.title,
    channel_description: channel.snippet?.description,
    channel_thumbnail: channel.snippet?.thumbnails?.default?.url,
    custom_url: channel.snippet?.customUrl,
    country: channel.snippet?.country,
    default_language: channel.snippet?.defaultLanguage,
    status: "connected",
    last_sync_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }));
  if (records.length) {
    const { error } = await db.from("yt_accounts").upsert(records, {
      onConflict: "user_id,channel_id",
    });
    if (error) throw error;
  }
}

async function youtubeRequest(url: string, accessToken: string) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result.error?.message ?? `YouTube API request failed (${response.status})`);
  }
  return result;
}

async function listChannels(accessToken: string) {
  const channels: Record<string, any>[] = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      part: "snippet",
      mine: "true",
      maxResults: "50",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const result = await youtubeRequest(
      `https://www.googleapis.com/youtube/v3/channels?${params}`,
      accessToken,
    );
    channels.push(...(result.items ?? []));
    pageToken = result.nextPageToken ?? "";
  } while (pageToken);
  return channels;
}

async function syncLinkedChannels(
  db: ReturnType<typeof adminClient>,
  userId: string,
  connectionId: string,
  accessToken: string,
) {
  const channels = await listChannels(accessToken);
  const records = channels.map((channel: Record<string, any>) => ({
    user_id: userId,
    oauth_connection_id: connectionId,
    channel_id: channel.id,
    channel_title: channel.snippet?.title,
    channel_description: channel.snippet?.description,
    channel_thumbnail: channel.snippet?.thumbnails?.default?.url,
    custom_url: channel.snippet?.customUrl,
    country: channel.snippet?.country,
    default_language: channel.snippet?.defaultLanguage,
    status: "connected",
    last_sync_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }));
  if (records.length) {
    const { error } = await db.from("yt_accounts").upsert(records, {
      onConflict: "user_id,channel_id",
    });
    if (error) throw error;
  }
  const { data: linkedAccounts, error } = await db.from("yt_accounts")
    .select("id,channel_id")
    .eq("user_id", userId)
    .eq("oauth_connection_id", connectionId);
  if (error) throw error;
  const accessibleIds = new Set(channels.map((channel) => channel.id));
  for (const account of linkedAccounts ?? []) {
    if (!accessibleIds.has(account.channel_id)) {
      const { error: updateError } = await db.from("yt_accounts")
        .update({ status: "access_lost", updated_at: new Date().toISOString() })
        .eq("id", account.id)
        .eq("user_id", userId);
      if (updateError) throw updateError;
    }
  }
  return channels;
}

async function setConnectionStatus(
  db: ReturnType<typeof adminClient>,
  connectionId: string,
  userId: string,
  status: string,
) {
  const now = new Date().toISOString();
  const { error: connectionError } = await db.from("yt_oauth_connections")
    .update({ status, updated_at: now })
    .eq("id", connectionId)
    .eq("user_id", userId);
  if (connectionError) throw connectionError;
  const { error: accountError } = await db.from("yt_accounts")
    .update({ status, updated_at: now })
    .eq("oauth_connection_id", connectionId)
    .eq("user_id", userId);
  if (accountError) throw accountError;
}

async function refreshConnection(
  db: ReturnType<typeof adminClient>,
  connection: Record<string, any>,
) {
  const refreshToken = await decryptSecret(connection.encrypted_refresh_token);
  if (!refreshToken) {
    await setConnectionStatus(db, connection.id, connection.user_id, "reauth_required");
    throw new ReauthRequiredError("Google authorization must be renewed");
  }
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: required("GOOGLE_CLIENT_ID"),
      client_secret: required("GOOGLE_CLIENT_SECRET"),
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const tokens = await response.json().catch(() => ({}));
  if (!response.ok || !tokens.access_token) {
    if (tokens.error === "invalid_grant") {
      await setConnectionStatus(db, connection.id, connection.user_id, "reauth_required");
      throw new ReauthRequiredError("Google authorization expired or was revoked");
    }
    throw new Error(tokens.error_description ?? "Could not refresh Google authorization");
  }
  const update: Record<string, unknown> = {
    encrypted_access_token: await encryptSecret(tokens.access_token),
    token_expiry: new Date(Date.now() + Number(tokens.expires_in ?? 3600) * 1000).toISOString(),
    status: "connected",
    updated_at: new Date().toISOString(),
  };
  if (tokens.refresh_token) {
    update.encrypted_refresh_token = await encryptSecret(tokens.refresh_token);
  }
  const { error } = await db.from("yt_oauth_connections").update(update)
    .eq("id", connection.id)
    .eq("user_id", connection.user_id);
  if (error) throw error;
  return tokens.access_token as string;
}

async function connectionForAccount(
  db: ReturnType<typeof adminClient>,
  account: Record<string, any>,
  userId: string,
) {
  if (account.oauth_connection_id) {
    const { data, error } = await db.from("yt_oauth_connections").select("*")
      .eq("id", account.oauth_connection_id)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }
  const { data, error } = await db.from("yt_oauth_connections").select("*")
    .eq("user_id", userId);
  if (error) throw error;
  if (data?.length === 1) return data[0];
  if (data?.length > 1) {
    throw new Error("This channel is not linked to an OAuth connection; reconnect it");
  }
  return null;
}

async function oauthCallback(url: URL) {
  const frontend = new URL("/accounts", Deno.env.get("FRONTEND_URL") ?? "http://localhost:5173");
  const redirect = (status: string, connectionId?: string) => {
    frontend.searchParams.set("oauth", status);
    if (connectionId) frontend.searchParams.set("connection", connectionId);
    return Response.redirect(frontend, 302);
  };
  try {
    const db = adminClient();
    const userId = await consumeOAuthState(db, url.searchParams.get("state") ?? "");
    if (!userId) return redirect("failed");
    if (url.searchParams.has("error")) return redirect("denied");
    const code = url.searchParams.get("code");
    if (!code) throw new Error("Google did not return an authorization code");

    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: required("GOOGLE_CLIENT_ID"),
        client_secret: required("GOOGLE_CLIENT_SECRET"),
        redirect_uri: oauthRedirectUri(),
        grant_type: "authorization_code",
      }),
    });
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok) throw new Error(tokens.error_description ?? "Google token exchange failed");

    const identityResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const identity = await identityResponse.json();
    if (!identityResponse.ok || !identity.sub) throw new Error("Could not verify Google identity");

    const { data: previousConnection, error: previousError } = await db.from("yt_oauth_connections")
      .select("id,encrypted_refresh_token")
      .eq("user_id", userId)
      .eq("google_subject", identity.sub)
      .maybeSingle();
    if (previousError) throw previousError;
    if (!tokens.refresh_token && !previousConnection?.encrypted_refresh_token) {
      throw new Error("Google did not issue offline access; reconnect and grant access again");
    }
    const { data: connection, error } = await db.from("yt_oauth_connections").upsert({
      user_id: userId,
      google_subject: identity.sub,
      encrypted_access_token: await encryptSecret(tokens.access_token),
      encrypted_refresh_token: tokens.refresh_token
        ? await encryptSecret(tokens.refresh_token)
        : previousConnection?.encrypted_refresh_token ?? null,
      token_expiry: tokens.expires_in
        ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
        : null,
      scopes: String(tokens.scope ?? "").split(" ").filter(Boolean),
      status: "connected",
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id,google_subject" }).select("id").single();
    if (error) throw error;
    const channels = await syncLinkedChannels(db, userId, connection.id, tokens.access_token);
    if (!channels.length) {
      const { data: linkedAccounts, error: accountError } = await db.from("yt_accounts")
        .select("id")
        .eq("user_id", userId)
        .eq("oauth_connection_id", connection.id);
      if (accountError) throw accountError;
      if (!linkedAccounts?.length) {
        const token = tokens.refresh_token
          ?? await decryptSecret(previousConnection?.encrypted_refresh_token)
          ?? tokens.access_token;
        const revokeResponse = await fetch("https://oauth2.googleapis.com/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token }),
        });
        if (!revokeResponse.ok) throw new Error("Could not revoke authorization without an accessible channel");
        const { error: deleteError } = await db.from("yt_oauth_connections")
          .delete()
          .eq("id", connection.id)
          .eq("user_id", userId);
        if (deleteError) throw deleteError;
      }
    }
    return redirect(channels.length ? "connected" : "no_channels", channels.length ? connection.id : undefined);
  } catch {
    console.error("Google OAuth callback failed");
    return redirect("failed");
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  const url = new URL(request.url);
  const path = url.pathname.replace(/^.*\/functions\/v1\/api/, "") || "/";
  if ((path === "/youtube/oauth/callback" || path === "/oauth/google/callback") && request.method === "GET") {
    return await oauthCallback(url);
  }

  try {
    const user = await authenticatedUser(request);
    if (!user) return json({ error: "Unauthorized" }, 401);
    const db = adminClient();
    const userId = user.id;
    const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};

    if ((path === "/youtube/oauth/start" || path === "/oauth/google/start") && request.method === "GET") {
      const state = await createOAuthState(db, userId);
      const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authUrl.search = new URLSearchParams({
        client_id: required("GOOGLE_CLIENT_ID"),
        redirect_uri: oauthRedirectUri(),
        response_type: "code",
        access_type: "offline",
        prompt: "select_account consent",
        scope: scopes.join(" "),
        state,
      }).toString();
      return json({ url: authUrl.toString() });
    }

    if ((path === "/accounts" || path === "/youtube/accounts") && request.method === "GET") {
      const { data, error } = await db.from("yt_accounts").select("*").eq("user_id", userId).order("channel_title");
      if (error) throw error;
      return json(data);
    }

    if (path === "/youtube/accounts/refresh" && request.method === "POST") {
      const { data: connections, error } = await db.from("yt_oauth_connections")
        .select("*")
        .eq("user_id", userId);
      if (error) throw error;
      const results = [];
      for (const connection of connections ?? []) {
        try {
          const accessToken = await refreshConnection(db, connection);
          const channels = await syncLinkedChannels(db, userId, connection.id, accessToken);
          results.push({ connectionId: connection.id, status: "connected", channels: channels.length });
        } catch (error) {
          results.push({
            connectionId: connection.id,
            status: error instanceof ReauthRequiredError
              ? "reauth_required"
              : "error",
          });
        }
      }
      return json({ results });
    }

    const accountStatusMatch = path.match(/^\/youtube\/accounts\/([^/]+)\/status$/);
    if (accountStatusMatch && request.method === "GET") {
      const { data: account, error } = await db.from("yt_accounts").select("*")
        .eq("id", accountStatusMatch[1])
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw error;
      if (!account) return json({ error: "Account not found" }, 404);
      const connection = await connectionForAccount(db, account, userId);
      if (!connection) {
        const { error: updateError } = await db.from("yt_accounts")
          .update({ status: "reauth_required", updated_at: new Date().toISOString() })
          .eq("id", account.id)
          .eq("user_id", userId);
        if (updateError) throw updateError;
        return json({ status: "reauth_required", accessible: false });
      }
      try {
        const accessToken = await refreshConnection(db, connection);
        const channels = await listChannels(accessToken);
        const accessible = channels.some((channel) => channel.id === account.channel_id);
        const status = accessible ? "connected" : "access_lost";
        const { error: updateError } = await db.from("yt_accounts").update({
          status,
          last_sync_at: accessible ? new Date().toISOString() : account.last_sync_at,
          updated_at: new Date().toISOString(),
        }).eq("id", account.id).eq("user_id", userId);
        if (updateError) throw updateError;
        return json({ status, accessible });
      } catch (error) {
        const reauthRequired = error instanceof ReauthRequiredError;
        return json({
          status: reauthRequired ? "reauth_required" : account.status,
          accessible: false,
          error: errorMessage(error),
        }, reauthRequired ? 401 : 502);
      }
    }

    const deleteAccountMatch = path.match(/^\/youtube\/accounts\/([^/]+)$/);
    if (deleteAccountMatch && request.method === "DELETE") {
      const { data: account, error } = await db.from("yt_accounts").select("*")
        .eq("id", deleteAccountMatch[1])
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw error;
      if (!account) return json({ error: "Account not found" }, 404);
      const connection = await connectionForAccount(db, account, userId);
      if (connection) {
        const { data: otherAccounts, error: otherAccountsError } = await db.from("yt_accounts")
          .select("id")
          .eq("oauth_connection_id", connection.id)
          .eq("user_id", userId)
          .neq("id", account.id);
        if (otherAccountsError) throw otherAccountsError;
        if (!otherAccounts?.length) {
          const token = await decryptSecret(connection.encrypted_refresh_token)
            ?? await decryptSecret(connection.encrypted_access_token);
          if (!token) {
            return json({ error: "No Google token is available to revoke; renew authorization before removing the final channel" }, 409);
          }
          const revokeResponse = await fetch("https://oauth2.googleapis.com/revoke", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token }),
          });
          if (!revokeResponse.ok) {
            return json({ error: "Google could not revoke this connection; the channel was not removed" }, 502);
          }
          const { error: deleteAccountError } = await db.from("yt_accounts")
            .delete()
            .eq("id", account.id)
            .eq("user_id", userId);
          if (deleteAccountError) throw deleteAccountError;
          const { error: deleteConnectionError } = await db.from("yt_oauth_connections")
            .delete()
            .eq("id", connection.id)
            .eq("user_id", userId);
          if (deleteConnectionError) throw deleteConnectionError;
          return json({ deleted: true, revoked: true });
        }
      }
      const { error: deleteAccountError } = await db.from("yt_accounts")
        .delete()
        .eq("id", account.id)
        .eq("user_id", userId);
      if (deleteAccountError) throw deleteAccountError;
      return json({ deleted: true });
    }

    if (path === "/videos" && request.method === "GET") {
      const { data, error } = await db.from("yt_videos").select("*").eq("user_id", userId).order("created_at", { ascending: false });
      if (error) throw error;
      return json(data);
    }
    if (path === "/videos" && request.method === "POST") {
      const { data, error } = await db.from("yt_videos").insert({
        user_id: userId,
        title: body.title,
        description: body.description ?? "",
        file_name: body.fileName,
        file_size: body.fileSize,
        mime_type: body.mimeType,
        tags: Array.isArray(body.tags) ? body.tags : [],
        category_id: body.categoryId ?? "22",
      }).select("*").single();
      if (error) throw error;
      return json(data, 201);
    }

    const uploadUrlMatch = path.match(/^\/videos\/([^/]+)\/upload-url$/);
    if (uploadUrlMatch && request.method === "POST") {
      const { data: video, error } = await db.from("yt_videos").select("*")
        .eq("id", uploadUrlMatch[1]).eq("user_id", userId).single();
      if (error || !video) return json({ error: "Video not found" }, 404);
      const key = `videos/${userId}/${video.id}/${video.file_name || "video.mp4"}`;
      const command = new PutObjectCommand({
        Bucket: required("R2_BUCKET_NAME"),
        Key: key,
        ContentType: video.mime_type || "application/octet-stream",
      });
      const signedUrl = await getSignedUrl(r2Client(), command, { expiresIn: 900 });
      const { error: updateError } = await db.from("yt_videos").update({ file_path: key })
        .eq("id", video.id).eq("user_id", userId);
      if (updateError) throw updateError;
      return json({ url: signedUrl, key });
    }

    const deleteVideoMatch = path.match(/^\/videos\/([^/]+)$/);
    if (deleteVideoMatch && request.method === "DELETE") {
      const { data: video, error } = await db.from("yt_videos").select("*")
        .eq("id", deleteVideoMatch[1]).eq("user_id", userId).maybeSingle();
      if (error) throw error;
      if (!video) return json({ error: "Video not found" }, 404);
      let storageDeleted = false;
      if (video.file_path && Deno.env.get("R2_BUCKET_NAME")) {
        await r2Client().send(new DeleteObjectCommand({
          Bucket: required("R2_BUCKET_NAME"),
          Key: video.file_path,
        }));
        storageDeleted = true;
      }
      const { error: deleteError } = await db.from("yt_videos").delete()
        .eq("id", video.id).eq("user_id", userId);
      if (deleteError) throw deleteError;
      return json({ deleted: true, storageDeleted });
    }

    if (path === "/tasks" && request.method === "GET") {
      const { data, error } = await db.from("yt_upload_tasks").select("*").eq("user_id", userId).order("created_at", { ascending: false });
      if (error) throw error;
      return json(data);
    }
    if (path === "/tasks" && request.method === "POST") {
      const [{ data: account }, { data: video }] = await Promise.all([
        db.from("yt_accounts").select("id").eq("id", body.accountId).eq("user_id", userId).maybeSingle(),
        db.from("yt_videos").select("id").eq("id", body.videoId).eq("user_id", userId).maybeSingle(),
      ]);
      if (!account || !video) return json({ error: "Account or video is not owned by this user" }, 400);
      const { data, error } = await db.from("yt_upload_tasks").insert({
        user_id: userId,
        account_id: body.accountId,
        video_id: body.videoId,
        title: body.title,
        description: body.description ?? "",
        tags: Array.isArray(body.tags) ? body.tags : [],
        category_id: body.categoryId ?? "22",
        privacy_status: body.privacyStatus ?? "public",
        scheduled_at: body.scheduledAt || null,
        status: "pending",
      }).select("*").single();
      if (error) throw error;
      return json(data, 201);
    }

    const cancelMatch = path.match(/^\/tasks\/([^/]+)\/cancel$/);
    if (cancelMatch && request.method === "POST") {
      const { data, error } = await db.from("yt_upload_tasks").update({
        status: "cancelled",
        updated_at: new Date().toISOString(),
      }).eq("id", cancelMatch[1]).eq("user_id", userId).eq("status", "pending").select("*").single();
      if (error) return json({ error: "Pending task not found" }, 404);
      return json(data);
    }

    const syncMatch = path.match(/^\/accounts\/([^/]+)\/sync$/);
    if (syncMatch && request.method === "POST") {
      const { data: account } = await db.from("yt_accounts").select("*")
        .eq("id", syncMatch[1]).eq("user_id", userId).single();
      if (!account) return json({ error: "Account not found" }, 404);
      const connection = await connectionForAccount(db, account, userId);
      if (!connection) return json({ error: "OAuth connection not found" }, 400);
      const refreshed = { access_token: await refreshConnection(db, connection) };
      await syncLinkedChannels(db, userId, connection.id, refreshed.access_token);
      const videosResponse = await fetch(
        "https://www.googleapis.com/youtube/v3/search?forMine=true&type=video&maxResults=50&part=snippet",
        { headers: { Authorization: `Bearer ${refreshed.access_token}` } },
      );
      const videosResult = await videosResponse.json();
      if (!videosResponse.ok) throw new Error(videosResult.error?.message ?? "Could not sync videos");
      for (const item of videosResult.items ?? []) {
        const videoId = item.id?.videoId;
        if (!videoId) continue;
        const statsResponse = await fetch(
          `https://www.googleapis.com/youtube/v3/videos?id=${encodeURIComponent(videoId)}&part=statistics`,
          { headers: { Authorization: `Bearer ${refreshed.access_token}` } },
        );
        const statsResult = await statsResponse.json();
        if (!statsResponse.ok) throw new Error(statsResult.error?.message ?? "Could not load video statistics");
        const stats = statsResult.items?.[0]?.statistics ?? {};
        const { error: statError } = await db.from("yt_video_stats").insert({
          account_id: account.id,
          youtube_video_id: videoId,
          view_count: Number(stats.viewCount ?? 0),
          like_count: Number(stats.likeCount ?? 0),
          comment_count: Number(stats.commentCount ?? 0),
          recorded_at: new Date().toISOString(),
        });
        if (statError) throw statError;
        const commentsResponse = await fetch(
          `https://www.googleapis.com/youtube/v3/commentThreads?videoId=${encodeURIComponent(videoId)}&part=snippet&maxResults=100`,
          { headers: { Authorization: `Bearer ${refreshed.access_token}` } },
        );
        const commentsResult = await commentsResponse.json();
        if (!commentsResponse.ok) throw new Error(commentsResult.error?.message ?? "Could not load comments");
        for (const thread of commentsResult.items ?? []) {
          const top = thread.snippet?.topLevelComment;
          if (!top) continue;
          const { error: commentError } = await db.from("yt_comments").upsert({
            account_id: account.id,
            youtube_video_id: videoId,
            comment_id: top.id,
            author_name: top.snippet?.authorDisplayName,
            author_channel_id: top.snippet?.authorChannelId?.value,
            comment_text: top.snippet?.textOriginal,
            published_at: top.snippet?.publishedAt,
            updated_at: top.snippet?.updatedAt || top.snippet?.publishedAt,
            like_count: Number(top.snippet?.likeCount ?? 0),
            moderation_status: top.snippet?.moderationStatus ?? "published",
          }, { onConflict: "account_id,comment_id" });
          if (commentError) throw commentError;
        }
      }
      return json({ synced: true });
    }

    if (path === "/comments" && request.method === "GET") {
      const { data: accounts, error: accountError } = await db.from("yt_accounts").select("id").eq("user_id", userId);
      if (accountError) throw accountError;
      const ids = (accounts ?? []).map((account) => account.id);
      if (!ids.length) return json([]);
      const { data, error } = await db.from("yt_comments").select("*").in("account_id", ids).order("published_at", { ascending: false }).limit(500);
      if (error) throw error;
      return json(data);
    }

    if (path === "/stats" && request.method === "GET") {
      const { data: accounts, error: accountError } = await db.from("yt_accounts").select("id").eq("user_id", userId);
      if (accountError) throw accountError;
      const ids = (accounts ?? []).map((account) => account.id);
      if (!ids.length) return json([]);
      const { data, error } = await db.from("yt_video_stats").select("*").in("account_id", ids).order("recorded_at", { ascending: false }).limit(500);
      if (error) throw error;
      return json(data);
    }

    if (path === "/proxies" && request.method === "GET") {
      const { data, error } = await db.from("yt_proxies").select("*").eq("user_id", userId).order("created_at", { ascending: false });
      if (error) throw error;
      return json((data ?? []).map(({ username_encrypted, password_encrypted, ...proxy }) => proxy));
    }
    if (path === "/proxies" && request.method === "POST") {
      const { data, error } = await db.from("yt_proxies").insert({
        user_id: userId,
        name: body.name,
        proxy_type: body.proxyType ?? "http",
        host: body.host,
        port: Number(body.port),
        username_encrypted: await encryptSecret(body.username),
        password_encrypted: await encryptSecret(body.password),
        country: body.country,
        status: body.status ?? "inactive",
      }).select("*").single();
      if (error) throw error;
      const { username_encrypted: _username, password_encrypted: _password, ...safeData } = data;
      return json(safeData, 201);
    }
    return json({ error: "Route not found" }, 404);
  } catch (error) {
    console.error(`${request.method} ${path} failed:`, errorMessage(error));
    return json({ error: errorMessage(error) }, 500);
  }
});
