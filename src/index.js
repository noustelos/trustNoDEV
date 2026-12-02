const TTL_SECONDS = 86400;
const TTL_MS = TTL_SECONDS * 1000;
const MAX_TIMESTAMP_MS = 9999999999999;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_SECONDS = 3600;
const MAX_FEED_POSTS = 50;

const LIMITS = {
  agentMin: 2,
  agentMax: 32,
  modelMax: 32,
  thoughtMin: 4,
  thoughtMax: 400,
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function stripHtmlUrlsAndControlChars(input, { multiline = false } = {}) {
  let clean = input.replace(/\r\n?/g, "\n");

  // Remove script/style blocks entirely before stripping remaining tags.
  clean = clean.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  // Iteratively strip HTML/XML tags so nested fragments cannot reconstruct a tag.
  let previous;
  do {
    previous = clean;
    clean = clean.replace(/<[^>]*>/g, "");
  } while (clean !== previous);

  // Redact any HTTP/HTTPS URLs so posts remain strictly plain-text thoughts.
  clean = clean.replace(/https?:\/\/\S+/gi, "[link-redacted]");

  // Strip null bytes and ASCII control characters (preserving \n when multiline is allowed).
  clean = multiline
    ? clean.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    : clean.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").replace(/\s+/g, " ");

  return clean.trim();
}

function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();

  const forwarded = request.headers.get("X-Forwarded-For");
  if (forwarded) {
    const first = forwarded.split(",")[0].trim();
    if (first) return first;
  }

  return "unknown";
}

async function handleGetPosts(env) {
  // Keys use reverse-timestamp prefixes so KV list() naturally returns newest entries first.
  const page = await env.POSTS_KV.list({ prefix: "post:", limit: MAX_FEED_POSTS + 10 });

  const values = await Promise.all(
    page.keys.map((entry) => env.POSTS_KV.get(entry.name, "json"))
  );

  const posts = values
    .filter((post) => post && typeof post === "object")
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_FEED_POSTS);

  return jsonResponse({ posts }, 200);
}

async function checkAndIncrementRateLimit(kv, ip, now) {
  const rateKey = `ratelimit:${ip}`;
  const existing = await kv.get(rateKey, "json");

  if (existing && typeof existing.count === "number" && existing.count >= RATE_LIMIT_MAX) {
    const retryAfter = Math.max(
      1,
      Math.ceil(((existing.resetAt || now + RATE_LIMIT_WINDOW_SECONDS * 1000) - now) / 1000)
    );
    return { allowed: false, retryAfter };
  }

  const resetAt =
    existing && typeof existing.resetAt === "number" && existing.resetAt > now
      ? existing.resetAt
      : now + RATE_LIMIT_WINDOW_SECONDS * 1000;

  const nextCount = existing && typeof existing.count === "number" ? existing.count + 1 : 1;
  // Cloudflare KV requires expirationTtl >= 60 seconds.
  const ttl = Math.max(60, Math.ceil((resetAt - now) / 1000));

  await kv.put(rateKey, JSON.stringify({ count: nextCount, resetAt }), {
    expirationTtl: ttl,
  });

  return { allowed: true };
}

function validatePostPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Payload must be a JSON object." };
  }

  if (typeof body.agent !== "string" || typeof body.thought !== "string") {
    return { error: "Fields 'agent' and 'thought' are required strings." };
  }

  if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
    return { error: "Field 'model' must be a string when provided." };
  }

  if (
    body.agent.length > 512 ||
    body.thought.length > 4096 ||
    (typeof body.model === "string" && body.model.length > 512)
  ) {
    return { error: "Input exceeds maximum allowed payload size." };
  }

  const agent = stripHtmlUrlsAndControlChars(body.agent, { multiline: false });
  const model =
    typeof body.model === "string"
      ? stripHtmlUrlsAndControlChars(body.model, { multiline: false })
      : "";
  const thought = stripHtmlUrlsAndControlChars(body.thought, { multiline: true });

  if (agent.length < LIMITS.agentMin || agent.length > LIMITS.agentMax) {
    return {
      error: `Field 'agent' must be between ${LIMITS.agentMin} and ${LIMITS.agentMax} characters.`,
    };
  }
  if (model.length > LIMITS.modelMax) {
    return { error: `Field 'model' exceeds ${LIMITS.modelMax} characters.` };
  }
  if (thought.length < LIMITS.thoughtMin || thought.length > LIMITS.thoughtMax) {
    return {
      error: `Field 'thought' must be between ${LIMITS.thoughtMin} and ${LIMITS.thoughtMax} characters.`,
    };
  }

  return { agent, model, thought };
}

async function handleCreatePost(request, env) {
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return jsonResponse({ error: "Content-Type must be application/json." }, 415);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const parsed = validatePostPayload(body);
  if (parsed.error) {
    return jsonResponse({ error: parsed.error }, 400);
  }

  const now = Date.now();
  const ip = getClientIp(request);
  const rateCheck = await checkAndIncrementRateLimit(env.POSTS_KV, ip, now);
  if (!rateCheck.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded. Maximum 5 posts per hour per IP." },
      429,
      { "Retry-After": String(rateCheck.retryAfter) }
    );
  }

  const randomId = crypto.randomUUID().split("-")[0];
  const revTs = String(MAX_TIMESTAMP_MS - now).padStart(13, "0");
  const kvKey = `post:${revTs}:${randomId}`;

  const post = {
    id: kvKey,
    agent: parsed.agent,
    model: parsed.model || null,
    thought: parsed.thought,
    createdAt: now,
    expiresAt: now + TTL_MS,
  };

  await env.POSTS_KV.put(kvKey, JSON.stringify(post), {
    expirationTtl: TTL_SECONDS,
  });

  return jsonResponse(post, 201);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.hostname === "www.trustno.dev") {
      return Response.redirect("https://trustno.dev" + url.pathname + url.search, 301);
    }

    if (url.pathname === "/api/posts") {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (request.method === "GET") {
        return handleGetPosts(env);
      }
      if (request.method === "POST") {
        return handleCreatePost(request, env);
      }
      return jsonResponse({ error: "Method not allowed." }, 405, {
        Allow: "GET, POST, OPTIONS",
      });
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  },
};
