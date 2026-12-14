import { adminClient, decryptSecret, encryptSecret } from "../_shared/common.ts";
import { GetObjectCommand, S3Client } from "npm:@aws-sdk/client-s3";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner";

function required(name: string) {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing Edge Function secret: ${name}`);
  return value;
}

function r2Client() {
  return new S3Client({
    region: Deno.env.get("R2_REGION") ?? "auto",
    endpoint: `https://${required("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: required("R2_ACCESS_KEY_ID"),
      secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
    },
  });
}

async function writeLog(db: ReturnType<typeof adminClient>, task: Record<string, any>, level: string, message: string, details = {}) {
  const { error } = await db.from("yt_upload_logs").insert({
    user_id: task.user_id,
    task_id: task.id,
    account_id: task.account_id,
    level,
    message,
    details,
  });
  if (error) console.error("Could not write upload log:", error.message);
}

async function uploadTask(db: ReturnType<typeof adminClient>, task: Record<string, any>) {
  const [{ data: video, error: videoError }, { data: account, error: accountError }] = await Promise.all([
    db.from("yt_videos").select("*").eq("id", task.video_id).eq("user_id", task.user_id).single(),
    db.from("yt_accounts").select("*").eq("id", task.account_id).eq("user_id", task.user_id).single(),
  ]);
  if (videoError || accountError || !video?.file_path || !account) {
    throw new Error("Task ownership or required upload data is missing");
  }

  let connection;
  if (account.oauth_connection_id) {
    const result = await db.from("yt_oauth_connections").select("*")
      .eq("id", account.oauth_connection_id).eq("user_id", task.user_id).maybeSingle();
    if (result.error) throw result.error;
    connection = result.data;
  } else {
    const result = await db.from("yt_oauth_connections").select("*").eq("user_id", task.user_id);
    if (result.error) throw result.error;
    if (result.data?.length === 1) connection = result.data[0];
  }
  if (!connection) throw new Error("OAuth connection for the selected channel is missing");

  const refreshToken = await decryptSecret(connection.encrypted_refresh_token);
  if (!refreshToken) {
    const { error: connectionError } = await db.from("yt_oauth_connections")
      .update({ status: "reauth_required" })
      .eq("id", connection.id).eq("user_id", task.user_id);
    if (connectionError) throw connectionError;
    const { error: accountError } = await db.from("yt_accounts")
      .update({ status: "reauth_required" })
      .eq("oauth_connection_id", connection.id).eq("user_id", task.user_id);
    if (accountError) throw accountError;
    throw new Error("Google refresh token is missing");
  }
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: required("GOOGLE_CLIENT_ID"),
      client_secret: required("GOOGLE_CLIENT_SECRET"),
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok || !tokenData.access_token) {
    if (tokenData.error === "invalid_grant") {
      const { error: connectionError } = await db.from("yt_oauth_connections").update({ status: "reauth_required" })
        .eq("id", connection.id).eq("user_id", task.user_id);
      if (connectionError) throw connectionError;
      const { error: accountError } = await db.from("yt_accounts").update({ status: "reauth_required" })
        .eq("oauth_connection_id", connection.id).eq("user_id", task.user_id);
      if (accountError) throw accountError;
    }
    throw new Error(tokenData.error_description ?? "Could not refresh Google token");
  }
  const tokenUpdate: Record<string, unknown> = {
    encrypted_access_token: await encryptSecret(tokenData.access_token),
    token_expiry: new Date(Date.now() + Number(tokenData.expires_in ?? 3600) * 1000).toISOString(),
    status: "connected",
    updated_at: new Date().toISOString(),
  };
  if (tokenData.refresh_token) {
    tokenUpdate.encrypted_refresh_token = await encryptSecret(tokenData.refresh_token);
  }
  const { error: tokenUpdateError } = await db.from("yt_oauth_connections")
    .update(tokenUpdate).eq("id", connection.id).eq("user_id", task.user_id);
  if (tokenUpdateError) throw tokenUpdateError;
  const { error: accountStatusError } = await db.from("yt_accounts")
    .update({ status: "connected" })
    .eq("id", account.id)
    .eq("user_id", task.user_id);
  if (accountStatusError) throw accountStatusError;

  const r2 = r2Client();
  const downloadUrl = await getSignedUrl(r2, new GetObjectCommand({
    Bucket: required("R2_BUCKET_NAME"),
    Key: video.file_path,
  }), { expiresIn: 900 });
  const source = await fetch(downloadUrl);
  if (!source.ok || !source.body) throw new Error(`Could not read video from R2 (${source.status})`);
  const contentLength = source.headers.get("content-length");
  if (!contentLength) throw new Error("R2 response did not include content length");

  const initResponse = await fetch(
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": video.mime_type || "application/octet-stream",
        "X-Upload-Content-Length": contentLength,
      },
      body: JSON.stringify({
        snippet: {
          title: task.title,
          description: task.description ?? "",
          tags: task.tags ?? [],
          categoryId: task.category_id ?? "22",
        },
        status: {
          privacyStatus: "public",
          selfDeclaredMadeForKids: false,
        },
      }),
    },
  );
  const uploadUrl = initResponse.headers.get("location");
  if (!initResponse.ok || !uploadUrl) {
    throw new Error(`Could not initiate YouTube upload (${initResponse.status})`);
  }

  const uploadResponse = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": video.mime_type || "application/octet-stream",
      "Content-Length": contentLength,
    },
    body: source.body,
  });
  const result = await uploadResponse.json().catch(() => ({}));
  if (!uploadResponse.ok || !result.id) {
    throw new Error(result.error?.message ?? `YouTube upload failed (${uploadResponse.status})`);
  }
  const { error: finishError } = await db.from("yt_upload_tasks").update({
    status: "completed",
    youtube_video_id: result.id,
    uploaded_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    last_error: null,
  }).eq("id", task.id).eq("status", "uploading");
  if (finishError) throw finishError;
  await writeLog(db, task, "info", "YouTube upload completed", { youtubeVideoId: result.id });
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const expectedSecret = required("WORKER_SECRET");
  if (request.headers.get("x-worker-secret") !== expectedSecret) {
    return new Response("Unauthorized", { status: 401 });
  }

  const db = adminClient();
  const now = new Date().toISOString();
  const { data: dueTasks, error } = await db.from("yt_upload_tasks")
    .select("*")
    .eq("status", "pending")
    .or(`scheduled_at.is.null,scheduled_at.lte.${now}`)
    .order("scheduled_at", { ascending: true })
    .limit(5);
  if (error) {
    console.error("Could not read due upload tasks:", error.message);
    return Response.json({ error: "Could not read due upload tasks" }, { status: 500 });
  }

  const results: Array<{ id: string; status: string }> = [];
  for (const task of dueTasks ?? []) {
    const { data: claimed, error: claimError } = await db.from("yt_upload_tasks").update({
      status: "processing",
      updated_at: new Date().toISOString(),
    }).eq("id", task.id).eq("status", "pending").select("*").maybeSingle();
    if (claimError) {
      console.error(`Could not claim task ${task.id}:`, claimError.message);
      results.push({ id: task.id, status: "claim_failed" });
      continue;
    }
    if (!claimed) continue;

    await writeLog(db, claimed, "info", "Upload task claimed by Edge Function worker");
    try {
      const { error: uploadingError } = await db.from("yt_upload_tasks").update({
        status: "uploading",
        updated_at: new Date().toISOString(),
      }).eq("id", claimed.id).eq("status", "processing");
      if (uploadingError) throw uploadingError;
      await uploadTask(db, claimed);
      results.push({ id: claimed.id, status: "completed" });
    } catch (error) {
      const retryCount = Number(claimed.retry_count ?? 0) + 1;
      const message = error instanceof Error ? error.message : "Unexpected upload error";
      const status = retryCount >= 3 ? "failed" : "pending";
      await db.from("yt_upload_tasks").update({
        status,
        retry_count: retryCount,
        last_error: message,
        updated_at: new Date().toISOString(),
      }).eq("id", claimed.id);
      await writeLog(db, claimed, "error", "Upload failed", { message, retryCount });
      results.push({ id: claimed.id, status });
    }
  }

  return Response.json({ processed: results.length, results });
});
