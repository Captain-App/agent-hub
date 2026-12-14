import { Router, type IRequest } from "itty-router";
import { getAgentByName } from "agents";
import type { AgentBlueprint, CfCtx, ThreadRequestContext } from "./types";
import type { R2Bucket } from "@cloudflare/workers-types";
import type { HubAgent } from "./agent";
import type { Agency } from "./agency";
import { getAdminHtml } from "./admin-ui";
import { expectedFirebaseProject, isAdminSurface, isGod, isPublicAdminPage, mayCallAction } from "./access";

export type PluginInfo = {
  name: string;
  tags: string[];
  varHints?: Array<{ name: string; required?: boolean; description?: string }>;
};

export type ToolInfo = {
  name: string;
  description?: string;
  tags: string[];
  varHints?: Array<{ name: string; required?: boolean; description?: string }>;
};

export type HandlerOptions = {
  baseUrl?: string;
  agentDefinitions?: AgentBlueprint[];
  plugins?: PluginInfo[];
  tools?: ToolInfo[];
};

type HandlerEnv = {
  FS: R2Bucket;
};

type RequestContext = {
  env: HandlerEnv;
  ctx: CfCtx;
  opts: HandlerOptions;
};


const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "86400",
};

/**
 * Timing-safe string comparison to prevent timing attacks.
 * Returns true if strings are equal, false otherwise.
 */
function secureCompare(a: string | null, b: string): boolean {
  if (a === null) return false;
  
  // Ensure both strings are the same length by hashing
  // This prevents length-based timing attacks
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  
  // If lengths differ, we still need to do constant-time work
  // XOR all bytes and accumulate differences
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let result = aBytes.length ^ bBytes.length; // Will be non-zero if lengths differ
  
  for (let i = 0; i < maxLen; i++) {
    const aByte = i < aBytes.length ? aBytes[i] : 0;
    const bByte = i < bBytes.length ? bBytes[i] : 0;
    result |= aByte ^ bByte;
  }
  
  return result === 0;
}

/**
 * Verify a Firebase ID token using Google's public keys.
 * Accepts tokens from both dev and prod Firebase projects.
 */
const FIREBASE_PROJECTS = [
  "co2-target-asset-tracking",
  "co2-target-asset-tracking-dev",
];
const GOOGLE_JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

let cachedCerts: { keys: Record<string, CryptoKey>; expiresAt: number } | null = null;

async function fetchGoogleCerts(): Promise<Record<string, CryptoKey>> {
  if (cachedCerts && Date.now() < cachedCerts.expiresAt) {
    return cachedCerts.keys;
  }
  const res = await fetch(GOOGLE_JWKS_URL);
  if (!res.ok) return {};
  const jwks = await res.json() as { keys: Array<{ kid: string; kty: string; n: string; e: string; alg: string }> };

  const cc = res.headers.get("Cache-Control") || "";
  const maxAge = parseInt(cc.match(/max-age=(\d+)/)?.[1] || "3600", 10);

  const keys: Record<string, CryptoKey> = {};
  for (const jwk of jwks.keys || []) {
    try {
      keys[jwk.kid] = await crypto.subtle.importKey(
        "jwk",
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"]
      );
    } catch { /* skip invalid keys */ }
  }

  cachedCerts = { keys, expiresAt: Date.now() + maxAge * 1000 };
  return keys;
}

interface JwtHeader { alg: string; kid?: string; typ?: string; }
interface JwtPayload { iss?: string; aud?: string; exp?: number; iat?: number; sub?: string; email?: string; [key: string]: unknown; }

function decodeJwtHeader(part: string): JwtHeader {
  let b64 = part.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  return JSON.parse(atob(b64));
}

function decodeJwtPayload(part: string): JwtPayload {
  let b64 = part.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  return JSON.parse(atob(b64));
}

async function verifyFirebaseToken(token: string): Promise<JwtPayload | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const header = decodeJwtHeader(parts[0]);
    const payload = decodeJwtPayload(parts[1]);

    // Check algorithm
    if (header.alg !== "RS256") return null;

    // Check issuer matches a known Firebase project
    const project = FIREBASE_PROJECTS.find(
      (p) => payload.iss === `https://securetoken.google.com/${p}` && payload.aud === p
    );
    if (!project) return null;

    // Check expiry (allow 5 min clock skew)
    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < now - 300) return null;
    if (!payload.iat || payload.iat > now + 300) return null;
    if (!payload.sub) return null;

    // Verify signature with Google's public key
    const certs = await fetchGoogleCerts();
    const key = header.kid ? certs[header.kid] : undefined;
    if (!key) return null;

    let sigB64 = parts[2].replace(/-/g, "+").replace(/_/g, "/");
    while (sigB64.length % 4) sigB64 += "=";
    const signatureBytes = Uint8Array.from(
      atob(sigB64),
      (c) => c.charCodeAt(0)
    );
    const dataBytes = new TextEncoder().encode(parts[0] + "." + parts[1]);

    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signatureBytes, dataBytes)
      ? payload : null;
  } catch {
    return null;
  }
}

/**
 * Create a DO request URL that preserves the original host but remaps the pathname.
 * This is important for OAuth callbacks where the DO needs to know the public host.
 */
function createDoUrl(req: Request, pathname: string): URL {
  const url = new URL(req.url);
  url.pathname = pathname;
  return url;
}

function withCors(response: Response): Response {
  // Don't wrap WebSocket upgrade responses - they have a webSocket property
  // that gets lost when creating a new Response
  if ((response as any).webSocket) {
    return response;
  }
  
  const newHeaders = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    newHeaders.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

const CF_CONTEXT_KEYS = [
  "colo",
  "country",
  "city",
  "region",
  "timezone",
  "postalCode",
  "asOrganization",
] as const;

type CfRequest = Request & { cf?: Record<string, unknown> };

function buildRequestContext(req: Request): ThreadRequestContext {
  const headers = req.headers;
  const cf = (req as CfRequest).cf ?? undefined;
  const context: ThreadRequestContext = {
    userAgent: headers.get("user-agent") ?? undefined,
    ip: headers.get("cf-connecting-ip") ?? undefined,
    referrer: headers.get("referer") ?? undefined,
    origin: headers.get("origin") ?? undefined,
  };
  if (cf) {
    const filtered: Record<string, unknown> = {};
    for (const key of CF_CONTEXT_KEYS) {
      const value = (cf as Record<string, unknown>)[key];
      if (value !== undefined) filtered[key] = value;
    }
    if (Object.keys(filtered).length > 0) {
      context.cf = filtered;
    }
  }
  return context;
}

const getPlugins = (req: IRequest, { opts }: RequestContext) => {
  return Response.json({
    plugins: opts.plugins || [],
    tools: opts.tools || [],
  });
};


const listAgencies = async (req: IRequest, { env }: RequestContext) => {
  const agencies = [];
  const list = await env.FS.list({ delimiter: "/" });
  for (const prefix of list.delimitedPrefixes) {
    const agencyName = prefix.replace(/\/$/, "");
    const metaObj = await env.FS.get(`${agencyName}/.agency.json`);
    if (metaObj) {
      try {
        const meta = await metaObj.json();
        agencies.push(meta);
      } catch {
        // Corrupted or empty .agency.json - use defaults
        agencies.push({ id: agencyName, name: agencyName });
      }
    } else {
      agencies.push({ id: agencyName, name: agencyName });
    }
  }
  return Response.json({ agencies });
};

const createAgency = async (req: IRequest, { env }: RequestContext) => {
  const body = await req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  const name = body.name?.trim();

  if (!name) {
    return new Response("Agency name is required", { status: 400 });
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    return new Response(
      "Agency name must be alphanumeric with dashes/underscores only",
      { status: 400 }
    );
  }

  const existing = await env.FS.head(`${name}/.agency.json`);
  if (existing) {
    return new Response(`Agency '${name}' already exists`, { status: 409 });
  }

  const meta = {
    id: name,
    name: name,
    createdAt: new Date().toISOString(),
  };
  await env.FS.put(`${name}/.agency.json`, JSON.stringify(meta));

  return Response.json(meta, { status: 201 });
};


async function getAgencyStub(agencyId: string, ctx: CfCtx): Promise<DurableObjectStub<Agency>> {
  // Decode in case the agency ID contains slashes (e.g., "owner/repo")
  const decodedId = decodeURIComponent(agencyId);
  return getAgentByName(ctx.exports.Agency, decodedId);
}

/** Check if an agency exists (has been explicitly created via POST /agencies) */
async function agencyExists(agencyId: string, env: HandlerEnv): Promise<boolean> {
  if (!env.FS) return true; // No R2 bucket = skip check
  const metaObj = await env.FS.head(`${agencyId}/.agency.json`);
  return metaObj !== null;
}

/** 
 * Require agency to exist before proceeding. Returns 404 Response if not found.
 * Use in route handlers: const error = await requireAgency(...); if (error) return error;
 */
async function requireAgency(agencyId: string, env: HandlerEnv): Promise<Response | null> {
  const decodedId = decodeURIComponent(agencyId);
  const exists = await agencyExists(decodedId, env);
  if (!exists) {
    return new Response(
      JSON.stringify({ 
        error: "Agency not found",
        message: `Agency '${decodedId}' does not exist. Create it first with POST /agencies`,
        agencyId: decodedId,
      }),
      { status: 404, headers: { "content-type": "application/json" } }
    );
  }
  return null;
}

const deleteAgency = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, "/destroy"), { method: "DELETE" }));
};

const listBlueprints = async (req: IRequest, { ctx, opts }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  const res = await agencyStub.fetch(new Request(createDoUrl(req, "/blueprints")));
  if (!res.ok) return res;

  const dynamic = await res.json<{ blueprints: AgentBlueprint[] }>();
  const combined = new Map<string, AgentBlueprint>();

  (opts.agentDefinitions || []).forEach((b) => combined.set(b.name, b));
  dynamic.blueprints.forEach((b) => combined.set(b.name, b));

  return Response.json({ blueprints: Array.from(combined.values()) });
};

const createBlueprint = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, "/blueprints"), req));
};

const deleteBlueprint = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/blueprints/${req.params.blueprintName}`), { method: "DELETE" })
  );
};

const listAgents = async (req: IRequest, { ctx, env }: RequestContext) => {
  const notFound = await requireAgency(req.params.agencyId, env);
  if (notFound) return notFound;
  
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, "/agents")));
};

const createAgent = async (req: IRequest, { ctx, env }: RequestContext) => {
  const notFound = await requireAgency(req.params.agencyId, env);
  if (notFound) return notFound;
  
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  const body = await req.json<Record<string, unknown>>();
  body.requestContext = buildRequestContext(req);

  return agencyStub.fetch(
    new Request(createDoUrl(req, "/agents"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
};

const deleteAgent = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/agents/${req.params.agentId}`), { method: "DELETE" })
  );
};

const getAgentTree = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, `/agents/${req.params.agentId}/tree`)));
};

const getAgentForest = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, "/agents/tree")));
};

const listSchedules = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, "/schedules")));
};

const createSchedule = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, "/schedules"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: req.body,
    })
  );
};

const getSchedule = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, `/schedules/${req.params.scheduleId}`)));
};

const updateSchedule = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/schedules/${req.params.scheduleId}`), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: req.body,
    })
  );
};

const deleteSchedule = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/schedules/${req.params.scheduleId}`), { method: "DELETE" })
  );
};

const pauseSchedule = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/schedules/${req.params.scheduleId}/pause`), { method: "POST" })
  );
};

const resumeSchedule = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/schedules/${req.params.scheduleId}/resume`), { method: "POST" })
  );
};

const triggerSchedule = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/schedules/${req.params.scheduleId}/trigger`), { method: "POST" })
  );
};

const getScheduleRuns = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, `/schedules/${req.params.scheduleId}/runs`)));
};

// --- Vars ---

const getVars = async (req: IRequest, { ctx, env }: RequestContext) => {
  const notFound = await requireAgency(req.params.agencyId, env);
  if (notFound) return notFound;
  
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, "/vars")));
};

const setVars = async (req: IRequest, { ctx, env }: RequestContext) => {
  const notFound = await requireAgency(req.params.agencyId, env);
  if (notFound) return notFound;
  
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, "/vars"), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: req.body,
    })
  );
};

const getVar = async (req: IRequest, { ctx, env }: RequestContext) => {
  const notFound = await requireAgency(req.params.agencyId, env);
  if (notFound) return notFound;
  
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, `/vars/${req.params.varKey}`)));
};

const setVar = async (req: IRequest, { ctx, env }: RequestContext) => {
  const notFound = await requireAgency(req.params.agencyId, env);
  if (notFound) return notFound;
  
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/vars/${req.params.varKey}`), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: req.body,
    })
  );
};

const deleteVar = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/vars/${req.params.varKey}`), { method: "DELETE" })
  );
};

// --- MCP Servers ---

const listMcpServers = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, "/mcp")));
};

const addMcpServer = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, "/mcp"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: req.body,
    })
  );
};

const removeMcpServer = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/mcp/${req.params.serverId}`), { method: "DELETE" })
  );
};

const retryMcpServer = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/mcp/${req.params.serverId}/retry`), { method: "POST" })
  );
};

const listMcpTools = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, "/mcp/tools")));
};

const callMcpTool = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(
    new Request(createDoUrl(req, "/mcp/call"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: req.body,
    })
  );
};

const handleFilesystem = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  const fsPath = req.params.path || "";
  return agencyStub.fetch(
    new Request(createDoUrl(req, `/fs/${fsPath}`), {
      method: req.method,
      headers: req.headers,
      body: req.body,
    })
  );
};

const getMetrics = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(new Request(createDoUrl(req, "/metrics")));
};

const getPresence = async (req: IRequest, { ctx, env }: RequestContext) => {
  const notFound = await requireAgency(req.params.agencyId, env);
  if (notFound) return notFound;

  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  // Forward query string (e.g. ?uid=xxx) to Agency DO
  const doUrl = createDoUrl(req, "/presence");
  return agencyStub.fetch(new Request(doUrl));
};

const handleAgencyWebSocket = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(req);
};

/**
 * Handle MCP OAuth callbacks. Forwards to Agency DO where the SDK handles the OAuth flow.
 */
const handleMcpOAuthCallback = async (req: IRequest, { ctx }: RequestContext) => {
  const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
  return agencyStub.fetch(req);
};

const handleAgentRequest = async (req: IRequest, { ctx }: RequestContext) => {
  const hubAgentStub = await getAgentByName(ctx.exports.HubAgent, req.params.agentId);
  const agentPath = req.params.path || "";

  // WebSocket upgrade — register agent with Agency for presence discovery
  if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    try {
      const agencyStub = await getAgencyStub(req.params.agencyId, ctx);
      await agencyStub.fetch(new Request("http://do/internal/register-agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentId: req.params.agentId,
          agentType: "co2-assistant",
        }),
      }));
    } catch { /* best-effort — don't block upgrade */ }
    return hubAgentStub.fetch(req);
  }

  const doUrl = new URL(req.url);
  doUrl.pathname = "/" + agentPath;

  let doReq: Request;

  // Special handling for invoke
  if (agentPath === "invoke" && req.method === "POST") {
    const body = await req.json<Record<string, unknown>>();
    body.threadId = req.params.agentId;
    doReq = new Request(doUrl, {
      method: req.method,
      headers: req.headers,
      body: JSON.stringify(body),
    });
  } else {
    doReq = new Request(doUrl, req);
  }

  return hubAgentStub.fetch(doReq);
};

export const createHandler = (opts: HandlerOptions = {}) => {
  const router = Router<IRequest, [RequestContext]>();

  // Plugins
  router.get("/plugins", getPlugins);

  // Agencies
  router.get("/agencies", listAgencies);
  router.post("/agencies", createAgency);

  // Agency - destroy
  router.delete("/agency/:agencyId", deleteAgency);
  router.delete("/agency/:agencyId/destroy", deleteAgency);

  // Blueprints
  router.get("/agency/:agencyId/blueprints", listBlueprints);
  router.post("/agency/:agencyId/blueprints", createBlueprint);
  router.delete("/agency/:agencyId/blueprints/:blueprintName", deleteBlueprint);

  // Agents
  router.get("/agency/:agencyId/agents", listAgents);
  router.get("/agency/:agencyId/agents/tree", getAgentForest);
  router.post("/agency/:agencyId/agents", createAgent);
  router.get("/agency/:agencyId/agents/:agentId/tree", getAgentTree);
  router.delete("/agency/:agencyId/agents/:agentId", deleteAgent);

  // Presence
  router.get("/agency/:agencyId/presence", getPresence);

  // Schedules
  router.get("/agency/:agencyId/schedules", listSchedules);
  router.post("/agency/:agencyId/schedules", createSchedule);
  router.get("/agency/:agencyId/schedules/:scheduleId", getSchedule);
  router.patch("/agency/:agencyId/schedules/:scheduleId", updateSchedule);
  router.delete("/agency/:agencyId/schedules/:scheduleId", deleteSchedule);
  router.post("/agency/:agencyId/schedules/:scheduleId/pause", pauseSchedule);
  router.post("/agency/:agencyId/schedules/:scheduleId/resume", resumeSchedule);
  router.post("/agency/:agencyId/schedules/:scheduleId/trigger", triggerSchedule);
  router.get("/agency/:agencyId/schedules/:scheduleId/runs", getScheduleRuns);

  // Vars
  router.get("/agency/:agencyId/vars", getVars);
  router.put("/agency/:agencyId/vars", setVars);
  router.get("/agency/:agencyId/vars/:varKey", getVar);
  router.put("/agency/:agencyId/vars/:varKey", setVar);
  router.delete("/agency/:agencyId/vars/:varKey", deleteVar);

  // MCP Servers
  router.get("/agency/:agencyId/mcp", listMcpServers);
  router.post("/agency/:agencyId/mcp", addMcpServer);
  router.get("/agency/:agencyId/mcp/tools", listMcpTools);
  router.post("/agency/:agencyId/mcp/call", callMcpTool);
  router.delete("/agency/:agencyId/mcp/:serverId", removeMcpServer);
  router.post("/agency/:agencyId/mcp/:serverId/retry", retryMcpServer);

  // Filesystem (greedy param for path)
  router.all("/agency/:agencyId/fs/:path+", handleFilesystem);
  router.all("/agency/:agencyId/fs", handleFilesystem);

  // Metrics
  router.get("/agency/:agencyId/metrics", getMetrics);

  // Presence (which agents have connected app clients)
  router.get("/agency/:agencyId/presence", getPresence);

  // Agency WebSocket (for UI event subscriptions)
  router.get("/agency/:agencyId/ws", handleAgencyWebSocket);

  // Agent (greedy param for agent routes)
  router.all("/agency/:agencyId/agent/:agentId/:path+", handleAgentRequest);
  router.all("/agency/:agencyId/agent/:agentId", handleAgentRequest);

  // MCP OAuth callbacks
  router.get("/oauth/agency/:agencyId/callback", handleMcpOAuthCallback);

  // Admin API — D1-backed cross-agent queries
  router.get("/admin/api/activity", async (req: IRequest, { env }: RequestContext) => {
    const db = (env as any).ADMIN_DB;
    if (!db) return Response.json({ error: "ADMIN_DB not configured", agents: [] });
    const url = new URL(req.url);
    const q = url.searchParams.get("q")?.trim();
    let results;
    if (q) {
      const like = `%${q}%`;
      ({ results } = await db.prepare(
        "SELECT * FROM agent_activity WHERE agent_id LIKE ? OR agency_id LIKE ? OR agent_type LIKE ? OR user_id LIKE ? OR estate_id LIKE ? OR last_prompt LIKE ? ORDER BY last_active_at DESC LIMIT 100"
      ).bind(like, like, like, like, like, like).all());
    } else {
      ({ results } = await db.prepare(
        "SELECT * FROM agent_activity ORDER BY last_active_at DESC LIMIT 100"
      ).all());
    }
    return Response.json({ agents: results, count: results.length });
  });

  router.get("/admin/api/stats", async (_req: IRequest, { env }: RequestContext) => {
    const db = (env as any).ADMIN_DB;
    if (!db) return Response.json({ error: "ADMIN_DB not configured" });
    const { results } = await db.prepare(`
      SELECT
        COUNT(*) as total_agents,
        SUM(message_count) as total_messages,
        SUM(memory_count) as total_memories,
        SUM(run_count) as total_runs,
        COUNT(CASE WHEN last_active_at > ? THEN 1 END) as active_24h,
        MAX(last_active_at) as latest_active_at
      FROM agent_activity
    `).bind(Date.now() - 86400000).all();
    return Response.json(results[0] || {});
  });

  router.post("/admin/api/activity", async (req: IRequest, { env }: RequestContext) => {
    const db = (env as any).ADMIN_DB;
    if (!db) return Response.json({ error: "ADMIN_DB not configured" });
    const body = await req.json() as any;
    await db.prepare(`
      INSERT INTO agent_activity (agent_id, agency_id, agent_type, message_count, memory_count, run_count, last_active_at, updated_at, user_id, estate_id, last_prompt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agency_id, agent_id) DO UPDATE SET
        agent_type = excluded.agent_type,
        message_count = CASE WHEN excluded.message_count > 0 THEN excluded.message_count ELSE message_count END,
        memory_count = CASE WHEN excluded.memory_count > 0 THEN excluded.memory_count ELSE memory_count END,
        run_count = CASE WHEN excluded.run_count > 0 THEN excluded.run_count ELSE run_count END,
        last_active_at = excluded.last_active_at,
        updated_at = excluded.updated_at,
        user_id = COALESCE(excluded.user_id, user_id),
        estate_id = COALESCE(excluded.estate_id, estate_id),
        last_prompt = COALESCE(excluded.last_prompt, last_prompt)
    `).bind(
      body.agent_id, body.agency_id, body.agent_type || null,
      body.message_count || 0, body.memory_count || 0, body.run_count || 0,
      body.last_active_at || Date.now(), Date.now(),
      body.user_id || null, body.estate_id || null, body.last_prompt || null
    ).run();
    return Response.json({ ok: true });
  });

  // Admin backfill — scan all agents and populate D1 index in one shot
  router.post("/admin/api/backfill", async (_req: IRequest, { env, ctx: cfCtx }: RequestContext) => {
    const db = (env as any).ADMIN_DB;
    if (!db) return Response.json({ error: "ADMIN_DB not configured" });

    const agencyDO = (env as any).AGENCY;
    if (!agencyDO) return Response.json({ error: "No AGENCY binding" });

    // List agencies via the router itself (internal fetch)
    const agenciesRes = await listAgencies(
      { url: "http://internal/agencies", method: "GET", headers: new Headers() } as any,
      { env: env as any, ctx: cfCtx, opts: {} as any }
    );
    const agencies = ((await agenciesRes.json()) as any).agencies || [];

    let indexed = 0;
    let errors = 0;

    for (const ag of agencies) {
      const agId = ag.id || ag.name;
      try {
        const agentsRes = await listAgents(
          { params: { agencyId: agId }, url: `http://internal/agency/${agId}/agents`, method: "GET", headers: new Headers() } as any,
          { env: env as any, ctx: cfCtx, opts: {} as any }
        );
        const agents = ((await agentsRes.json()) as any).agents || [];

        // Batch upsert in chunks of 20
        for (let i = 0; i < agents.length; i += 20) {
          const batch = agents.slice(i, i + 20);
          const stmts = batch.map((a: any) => {
            const agentId = a.id || a.name;
            const createdAt = a.createdAt ? new Date(a.createdAt).getTime() : Date.now();
            return db.prepare(
              `INSERT INTO agent_activity (agent_id, agency_id, agent_type, message_count, memory_count, run_count, last_active_at, updated_at)
               VALUES (?, ?, ?, 0, 0, 0, ?, ?)
               ON CONFLICT(agency_id, agent_id) DO UPDATE SET
                 agent_type = excluded.agent_type,
                 updated_at = excluded.updated_at`
            ).bind(agentId, agId, a.agentType || null, createdAt, Date.now());
          });
          await db.batch(stmts);
          indexed += batch.length;
        }
      } catch (e) {
        errors++;
      }
    }

    return Response.json({ indexed, errors, agencies: agencies.length });
  });

  // Admin backup — snapshot all active agents to R2 with dated paths
  router.post("/admin/api/backup", async (_req: IRequest, { env }: RequestContext) => {
    const db = (env as any).ADMIN_DB;
    const r2 = (env as any).FS;
    if (!db || !r2) return Response.json({ error: "ADMIN_DB or FS not configured" });

    const today = new Date().toISOString().slice(0, 10); // 2026-04-06

    // Check if already backed up today
    const { results: existing } = await db.prepare(
      "SELECT status FROM nightly_backups WHERE backup_date = ?"
    ).bind(today).all();
    if (existing.length > 0 && existing[0].status === "completed") {
      return Response.json({ status: "already_completed", date: today });
    }

    // Mark as running
    await db.prepare(
      "INSERT INTO nightly_backups (backup_date, started_at, status) VALUES (?, ?, 'running') ON CONFLICT(backup_date) DO UPDATE SET started_at = excluded.started_at, status = 'running'"
    ).bind(today, Date.now()).run();

    // Incremental: only copy snapshots that changed since the last completed backup
    const { results: lastBackup } = await db.prepare(
      "SELECT completed_at FROM nightly_backups WHERE status = 'completed' AND backup_date < ? ORDER BY backup_date DESC LIMIT 1"
    ).bind(today).all();
    const since = (lastBackup[0] as any)?.completed_at || 0;

    const { results: snapshots } = await db.prepare(
      "SELECT agent_id, agency_id, r2_path, size_bytes FROM conversation_snapshots WHERE snapshot_at > ? ORDER BY snapshot_at DESC"
    ).bind(since).all();

    let backed = 0;
    let totalSize = 0;

    for (const snap of snapshots as any[]) {
      try {
        // Copy latest snapshot to dated backup path
        const src = await r2.get(snap.r2_path);
        if (!src) continue;

        const backupPath = `backups/${today}/${snap.agency_id}/${snap.agent_id}.json`;
        await r2.put(backupPath, src.body, {
          httpMetadata: { contentType: "application/json" },
        });
        backed++;
        totalSize += snap.size_bytes || 0;
      } catch {
        // Skip failed copies
      }
    }

    // Mark as completed
    await db.prepare(
      "UPDATE nightly_backups SET completed_at = ?, agent_count = ?, total_size_bytes = ?, status = 'completed' WHERE backup_date = ?"
    ).bind(Date.now(), backed, totalSize, today).run();

    return Response.json({ status: "completed", date: today, agents: backed, sizeBytes: totalSize });
  });

  // Admin export — snapshot a single agent's state to R2 (for initial migration)
  router.post("/admin/api/export/:agencyId/:agentId", async (req: IRequest, { env, ctx: cfCtx }: RequestContext) => {
    const r2 = (env as any).FS;
    const db = (env as any).ADMIN_DB;
    if (!r2) return Response.json({ error: "FS (R2) not configured" });

    const { agencyId, agentId } = req.params;

    // Fetch agent state via the DO
    try {
      const stateRes = await handleAgentRequest(
        { ...req, params: { agencyId, agentId, path: "state" }, url: `${new URL(req.url).origin}/agency/${agencyId}/agent/${agentId}/state`, method: "GET" } as any,
        { env: env as any, ctx: cfCtx, opts: {} as any }
      );
      const state = await stateRes.json() as any;
      const messages = state.messages || [];

      // Fetch memories via action
      let memories: any[] = [];
      try {
        const memReq = new Request(`${new URL(req.url).origin}/agency/${agencyId}/agent/${agentId}/action`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-SECRET": process.env.SECRET || "" },
          body: JSON.stringify({ type: "browseMemories" }),
        });
        const memRes = await handleAgentRequest(
          { ...memReq, params: { agencyId, agentId, path: "action" } } as any,
          { env: env as any, ctx: cfCtx, opts: {} as any }
        );
        const memData = await memRes.json() as any;
        memories = memData.memories || [];
      } catch { /* no memories */ }

      const snapshot = {
        agentId, agencyId,
        agentType: state.agentType || state.info?.agentType || null,
        snapshotAt: Date.now(),
        messages,
        memories: memories.map((m: any) => ({ key: m.key, value: m.value, updated_at: m.updatedAt ? new Date(m.updatedAt).getTime() : Date.now() })),
      };

      const json = JSON.stringify(snapshot);
      const r2Path = `conversations/${agencyId}/${agentId}/latest.json`;
      await r2.put(r2Path, json, { httpMetadata: { contentType: "application/json" } });

      // Record in D1
      if (db) {
        await db.prepare(
          `INSERT INTO conversation_snapshots (agent_id, agency_id, snapshot_at, r2_path, message_count, memory_count, size_bytes)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(agency_id, agent_id) DO UPDATE SET snapshot_at=excluded.snapshot_at, r2_path=excluded.r2_path, message_count=excluded.message_count, memory_count=excluded.memory_count, size_bytes=excluded.size_bytes`
        ).bind(agentId, agencyId, Date.now(), r2Path, messages.length, memories.length, json.length).run();
      }

      return Response.json({ ok: true, messages: messages.length, memories: memories.length, sizeBytes: json.length, r2Path });
    } catch (e: any) {
      return Response.json({ error: e.message });
    }
  });

  // Admin backup history
  router.get("/admin/api/backups", async (_req: IRequest, { env }: RequestContext) => {
    const db = (env as any).ADMIN_DB;
    if (!db) return Response.json({ error: "ADMIN_DB not configured", backups: [] });
    const { results } = await db.prepare(
      "SELECT * FROM nightly_backups ORDER BY backup_date DESC LIMIT 30"
    ).all();
    return Response.json({ backups: results });
  });

  // Admin chat — natural language queries against the D1 index
  router.post("/admin/api/chat", async (req: IRequest, { env }: RequestContext) => {
    const db = (env as any).ADMIN_DB;
    if (!db) return Response.json({ error: "ADMIN_DB not configured" });

    const { question } = await req.json() as { question: string };
    if (!question) return Response.json({ error: "question required" });

    // Build a SQL query from the question using a simple prompt
    const systemPrompt = `You are a SQL assistant for an agent activity database. The table is:

agent_activity(agent_id TEXT, agency_id TEXT, agent_type TEXT, message_count INT, memory_count INT, run_count INT, last_active_at INT (unix ms), updated_at INT, user_id TEXT, estate_id TEXT, last_prompt TEXT)

Given a natural language question, respond with ONLY a JSON object: {"sql": "SELECT ...", "description": "one line explanation"}

Rules:
- Use SQLite syntax
- LIMIT 20 max
- Only SELECT queries (no mutations)
- last_active_at and updated_at are unix milliseconds
- For "yesterday" use: last_active_at > (strftime('%s','now','-1 day') * 1000)
- For "today" use: last_active_at > (strftime('%s','now','start of day') * 1000)`;

    try {
      // Use the hub's own LLM to generate SQL
      const llmBase = process.env.LLM_API_BASE || "https://openrouter.ai/api/v1";
      const llmKey = process.env.LLM_API_KEY || "";
      const model = "google/gemini-2.0-flash-lite-001";

      const llmRes = await fetch(llmBase + "/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + llmKey },
        body: JSON.stringify({
          model,
          max_tokens: 256,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: question },
          ],
        }),
      });
      const llmData = await llmRes.json() as any;
      const content = llmData.choices?.[0]?.message?.content || "";

      // Parse the JSON from the LLM response
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return Response.json({ error: "Could not parse LLM response", raw: content });

      const parsed = JSON.parse(jsonMatch[0]) as { sql: string; description: string };
      if (!parsed.sql || !parsed.sql.toUpperCase().startsWith("SELECT")) {
        return Response.json({ error: "Invalid query", raw: content });
      }

      // Execute the SQL
      const { results } = await db.prepare(parsed.sql).all();
      return Response.json({ sql: parsed.sql, description: parsed.description, results, count: results.length });
    } catch (e: any) {
      return Response.json({ error: e.message });
    }
  });

  // Admin UI — served from ADMIN_HTML constant (see admin-ui.ts)
  // Debug endpoint — verify a Firebase token and return diagnostics
  router.get("/admin/debug-token", async (req: IRequest) => {
    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader.startsWith("Bearer ")) {
      return Response.json({ error: "No Bearer token", headers: Object.fromEntries(req.headers.entries()) });
    }
    const token = authHeader.slice(7);
    const parts = token.split(".");
    if (parts.length !== 3) return Response.json({ error: "Not 3 parts", partCount: parts.length });

    try {
      const header = decodeJwtHeader(parts[0]);
      const payload = decodeJwtPayload(parts[1]);
      const project = FIREBASE_PROJECTS.find(
        (p) => payload.iss === `https://securetoken.google.com/${p}` && payload.aud === p
      );
      const now = Math.floor(Date.now() / 1000);
      const certs = await fetchGoogleCerts();
      const key = header.kid ? certs[header.kid as string] : undefined;

      let sigValid = false;
      if (key) {
        let sigB64 = parts[2].replace(/-/g, "+").replace(/_/g, "/");
        while (sigB64.length % 4) sigB64 += "=";
        const sigBytes = Uint8Array.from(atob(sigB64), (c) => c.charCodeAt(0));
        const dataBytes = new TextEncoder().encode(parts[0] + "." + parts[1]);
        sigValid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBytes, dataBytes);
      }

      return Response.json({
        header,
        issuer: payload.iss,
        audience: payload.aud,
        subject: payload.sub,
        email: (payload as any).email,
        exp: payload.exp,
        iat: payload.iat,
        now,
        expired: payload.exp ? payload.exp < now - 300 : "no exp",
        projectMatch: project || null,
        kidMatch: !!key,
        certCount: Object.keys(certs).length,
        availableKids: Object.keys(certs),
        signatureValid: sigValid,
        wouldAuth: !!(project && sigValid && payload.exp && payload.exp >= now - 300),
      });
    } catch (e: any) {
      return Response.json({ error: e.message, stack: e.stack });
    }
  });

  router.get("/admin", (req: IRequest) => {
    const url = new URL(req.url);
    // Allow ?inline=1 to serve the legacy inline HTML as a fallback
    if (url.searchParams.get("inline") === "1") {
      return new Response(getAdminHtml(), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    // Redirect to the Cloudflare Pages admin dashboard
    const isDev = url.hostname.includes("dev.");
    const pagesUrl = isDev
      ? "https://dev.agent-hub.co2targettracking.co.uk"
      : "https://agent-hub.co2targettracking.co.uk";
    // Forward the ?key= param if present (legacy auth)
    const key = url.searchParams.get("key");
    const redirectUrl = key ? `${pagesUrl}?hub=${url.origin}&key=${key}` : `${pagesUrl}?hub=${url.origin}`;
    return Response.redirect(redirectUrl, 302);
  });

  // 404
  router.all("*", () => new Response("Not found", { status: 404 }));

  return {
    async fetch(req: Request, env: HandlerEnv, ctx: CfCtx) {
      const url = new URL(req.url);
      // Never accept identity headers from the network. Only the verified
      // Firebase handshake/invoke path below can populate them.
      const headers = new Headers(req.headers);
      headers.delete("X-Hub-Verified-User");
      headers.delete("X-Hub-Support-Operator");
      req = new Request(req, { headers });
      const agentMatch = url.pathname.match(/^\/agency\/[^/]+\/agent\/([^/]+)(?:\/(.*))?$/);
      const isSessionSocket = req.headers.get("Upgrade")?.toLowerCase() === "websocket" && url.searchParams.get("client_protocol") === "2";
      const invokeBody = req.method === "POST" && agentMatch?.[2] === "invoke"
        ? await req.clone().json().catch(() => null) as { origin?: unknown } | null : null;
      const isAppInvoke = req.method === "POST" && agentMatch?.[2] === "invoke" && /^co2-(?:admin-)?assistant-/.test(agentMatch[1]);
      if (isAppInvoke && !invokeBody?.origin) return withCors(new Response("Client update required: message origin missing", { status: 409 }));
      if (isSessionSocket || invokeBody?.origin) {
        const token = isSessionSocket ? url.searchParams.get("firebase_token") : req.headers.get("Authorization")?.replace(/^Bearer /, "");
        const claims = token ? await verifyFirebaseToken(token) : null;
        const expectedProject = url.hostname.startsWith("dev.") || url.hostname.includes("-dev.")
          ? "co2-target-asset-tracking-dev" : "co2-target-asset-tracking";
        const agentId = agentMatch ? decodeURIComponent(agentMatch[1]) : "";
        const uid = claims?.sub;
        const ownsConversation = typeof uid === "string" && ["co2-assistant-", "co2-admin-assistant-"].some(prefix => agentId === prefix + uid || agentId.startsWith(prefix + uid + "-"));
        if (!claims || claims.aud !== expectedProject || !ownsConversation) return withCors(new Response("Forbidden session identity", { status: 403 }));
        headers.set("X-Hub-Verified-User", uid!);
        req = new Request(req, { headers });
      }

      // Deny by default (see access.ts). The shared app secret is embedded in
      // web builds, so it proves nothing: an agent action needs a verified
      // Firebase token for god or the agent's own user, unless the action is
      // listed as safe for the secret. The check keys on the path the agent
      // will actually see, so no spelling of the URL reaches /action unchecked.
      const agentPathname = agentMatch
        ? new URL("/" + (agentMatch[2] ?? ""), "http://do").pathname : null;
      // A CORS preflight carries no body or token, and the browser sends it
      // before every cross-origin action POST: let it reach the 204 below.
      if (agentPathname === "/action" && req.method !== "OPTIONS") {
        const body = await req.clone().json().catch(() => null) as { type?: unknown } | null;
        const header = req.headers.get("Authorization") || "";
        const claims = header.startsWith("Bearer ")
          ? await verifyFirebaseToken(header.slice(7)) : null;
        // The raw segment, because that is the name the router addresses the agent by.
        if (!mayCallAction(body?.type, agentMatch![1], claims,
            expectedFirebaseProject(url.hostname))) {
          return withCors(new Response("Forbidden", { status: 403 }));
        }
        if (body?.type === "supportChat") {
          if (req.method !== "POST" || !agentMatch![1].startsWith("co2-assistant-") ||
              !isGod(claims, expectedFirebaseProject(url.hostname)) || !claims?.sub) {
            return withCors(new Response("Forbidden", { status: 403 }));
          }
          headers.set("X-Hub-Support-Operator", claims.sub);
          req = new Request(req, { headers });
        }
      }

      // The admin API reads every user's activity and spends the LLM key, so
      // everything under /admin except the redirect page itself needs god.
      if (isAdminSurface(url.pathname) && req.method !== "OPTIONS" &&
          !isPublicAdminPage(req.method, url.pathname)) {
        const header = req.headers.get("Authorization") || "";
        const claims = header.startsWith("Bearer ")
          ? await verifyFirebaseToken(header.slice(7)) : null;
        if (!isGod(claims, expectedFirebaseProject(url.hostname))) {
          return withCors(new Response(claims ? "Forbidden" : "Unauthorized", { status: claims ? 403 : 401 }));
        }
      }

      // CORS preflight
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      // Auth check — accepts either:
      // 1. X-SECRET header or ?key= query param (legacy, machine-to-machine)
      // 2. Authorization: Bearer <firebase-id-token> (user sign-in from admin UI)
      // Skip for OAuth callbacks and the /admin page itself (serves static HTML)
      const isOAuthCallback = /^\/oauth\/agency\/[^/]+\/callback$/.test(url.pathname) && url.searchParams.has("state");
      const isAdminPage = isAdminSurface(url.pathname); // checked for god above
      const providedSecret = req.headers.get("X-SECRET") || url.searchParams.get("key");
      const secret = process.env.SECRET;

      let authed = !secret || isOAuthCallback || isAdminPage || req.headers.has("X-Hub-Verified-User");

      // Check legacy secret
      if (!authed && providedSecret && secret && secureCompare(providedSecret, secret)) {
        authed = true;
      }

      // Check Firebase ID token
      if (!authed) {
        const authHeader = req.headers.get("Authorization") || "";
        if (authHeader.startsWith("Bearer ")) {
          const token = authHeader.slice(7);
          const verified = await verifyFirebaseToken(token);
          if (verified) authed = true;
        }
      }

      if (!authed) {
        if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
          return withCors(new Response("Unauthorized", { status: 401 }));
        }
        const path = url.pathname;
        if (
          path.startsWith("/api") ||
          path.startsWith("/agency") ||
          path.startsWith("/agencies") ||
          path.startsWith("/plugins")
        ) {
          return withCors(new Response("Unauthorized", { status: 401 }));
        }
        return new Response(
          "Forbidden: Please provide ?key=YOUR_SECRET or sign in with your CO2 account",
          { status: 403 }
        );
      }

      // Route the request
      const response = await router.fetch(req, { env, ctx, opts });
      return withCors(response);
    },

    // Cron trigger — nightly backup at 2am UTC
    async scheduled(_event: unknown, env: HandlerEnv, _ctx: CfCtx) {
      const db = (env as any).ADMIN_DB;
      const r2 = (env as any).FS;
      if (!db || !r2) return;

      const today = new Date().toISOString().slice(0, 10);
      console.log(`[nightly-backup] Starting backup for ${today}`);

      try {
        // Use the same logic as POST /admin/api/backup
        const { results: existing } = await db.prepare(
          "SELECT status FROM nightly_backups WHERE backup_date = ?"
        ).bind(today).all();
        if (existing.length > 0 && (existing[0] as any).status === "completed") {
          console.log(`[nightly-backup] Already completed for ${today}`);
          return;
        }

        await db.prepare(
          "INSERT INTO nightly_backups (backup_date, started_at, status) VALUES (?, ?, 'running') ON CONFLICT(backup_date) DO UPDATE SET started_at = excluded.started_at, status = 'running'"
        ).bind(today, Date.now()).run();

        // Incremental: only snapshots changed since last backup
        const { results: lastBackup } = await db.prepare(
          "SELECT completed_at FROM nightly_backups WHERE status = 'completed' AND backup_date < ? ORDER BY backup_date DESC LIMIT 1"
        ).bind(today).all();
        const since = (lastBackup[0] as any)?.completed_at || 0;

        const { results: snapshots } = await db.prepare(
          "SELECT agent_id, agency_id, r2_path, size_bytes FROM conversation_snapshots WHERE snapshot_at > ? ORDER BY snapshot_at DESC"
        ).bind(since).all();

        let backed = 0;
        let totalSize = 0;

        for (const snap of snapshots as any[]) {
          try {
            const src = await r2.get(snap.r2_path);
            if (!src) continue;
            const backupPath = `backups/${today}/${snap.agency_id}/${snap.agent_id}.json`;
            await r2.put(backupPath, src.body, {
              httpMetadata: { contentType: "application/json" },
            });
            backed++;
            totalSize += snap.size_bytes || 0;
          } catch { /* skip */ }
        }

        await db.prepare(
          "UPDATE nightly_backups SET completed_at = ?, agent_count = ?, total_size_bytes = ?, status = 'completed' WHERE backup_date = ?"
        ).bind(Date.now(), backed, totalSize, today).run();

        console.log(`[nightly-backup] Completed: ${backed} agents, ${totalSize} bytes`);
      } catch (e) {
        console.error("[nightly-backup] Failed:", e);
        await db.prepare(
          "UPDATE nightly_backups SET status = 'failed' WHERE backup_date = ?"
        ).bind(today).run().catch(() => {});
      }
    },
  };
};
