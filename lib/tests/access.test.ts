import { SELF, fetchMock } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Real RS256 tokens, signed by a key the test serves as Google's JWKS, so the
// worker runs its full verification path.
const KID = "access-test-kid";
const PROJECT = "co2-target-asset-tracking"; // what http://localhost expects
let signingKey: CryptoKey;

const b64url = (bytes: Uint8Array | string) => {
  const raw = typeof bytes === "string" ? bytes : String.fromCharCode(...bytes);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

async function token(sub: string, roles: string[] = [], aud = PROJECT): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", kid: KID, typ: "JWT" }));
  const body = b64url(JSON.stringify({
    iss: `https://securetoken.google.com/${aud}`, aud, sub, iat: now, exp: now + 3600, roles,
  }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"]) as CryptoKeyPair;
  signingKey = pair.privateKey;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey) as JsonWebKey;
  // The test files share one isolate: mock only Google's JWKS and let every other fetch through.
  fetchMock.activate();
  fetchMock.enableNetConnect();
  fetchMock.get("https://www.googleapis.com")
    .intercept({ path: "/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com" })
    .reply(200, JSON.stringify({ keys: [{ kid: KID, kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256" }] }),
      { headers: { "content-type": "application/json", "cache-control": "max-age=3600" } })
    .persist();
});

afterAll(() => fetchMock.deactivate());

function action(agent: string, type: string | undefined, auth: Record<string, string>, extra: object = {}) {
  return SELF.fetch(`http://localhost/agency/default/agent/${agent}/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ ...(type === undefined ? {} : { type }), ...extra }),
  });
}

const SECRET = { "X-SECRET": "shared-app-secret" };
const bearer = (t: string) => ({ Authorization: `Bearer ${t}`, ...SECRET });

describe("agent actions are denied by default", () => {
  it("a non-god token can't refresh another user's tabs", async () => {
    const attacker = await token("attackeruid");
    const response = await action("co2-assistant-victimuid", "devRefreshRequest", bearer(attacker));
    expect(response.status).toBe(403);
  });

  it.each(["devRefreshRequest", "forceNavigate", "devScreenshotRequest", "browseMemories", "reset", "cancel", "someFutureAction"])(
    "the shared secret alone can't call %s", async (type) => {
      const response = await action("co2-assistant-victimuid", type, SECRET, { route: "/x", requestId: "r" });
      expect(response.status).toBe(403);
    });

  it("a body without a type is refused", async () => {
    expect((await action("co2-assistant-victimuid", undefined, SECRET)).status).toBe(403);
  });

  it("a token for another Firebase project is refused", async () => {
    const devToken = await token("victimuid", ["god"], "co2-target-asset-tracking-dev");
    expect((await action("co2-assistant-victimuid", "forceNavigate", bearer(devToken), { route: "/x" })).status).toBe(403);
  });

  it("a user may navigate their own tabs", async () => {
    const own = await token("owneruid");
    const response = await action("co2-assistant-owneruid", "forceNavigate", bearer(own), { route: "/estates" });
    expect(response.status).toBe(200);
  });

  it("a user can't use the operator reads, even on their own agent", async () => {
    const own = await token("owneruid");
    const response = await action("co2-assistant-owneruid", "readClientContext", bearer(own), { clientSessionId: "0123456789abcdef" });
    expect(response.status).toBe(403);
  });

  it("a user can't reset their own rate limit", async () => {
    const own = await token("owneruid");
    expect((await action("co2-assistant-owneruid", "resetUsage", bearer(own))).status).toBe(403);
  });

  it("god may navigate anyone's tabs", async () => {
    const god = await token("operatoruid", ["god"]);
    const response = await action("co2-assistant-victimuid", "forceNavigate", bearer(god), { route: "/estates" });
    expect(response.status).toBe(200);
  });

  it("a client answer still passes on the secret alone", async () => {
    // Reaches the agent, which has no pending call: not the guard's 403.
    const response = await action("co2-assistant-victimuid", "clientToolResponse", SECRET, { callId: "none" });
    expect(response.status).not.toBe(403);
  });
});

describe("the admin API needs god", () => {
  const routes: Array<[string, string]> = [
    ["GET", "/admin/api/activity"],
    ["GET", "/admin/api/stats"],
    ["POST", "/admin/api/activity"],
    ["POST", "/admin/api/chat"],
    ["POST", "/admin/api/export/default/co2-assistant-victimuid"],
    ["POST", "/admin/api/backup"],
    ["POST", "/admin/api/backfill"],
    ["GET", "/admin/api/backups"],
    ["GET", "/admin/debug-token"],
  ];

  it.each(routes)("%s %s refuses no credentials and the secret", async (method, path) => {
    for (const headers of [{}, SECRET]) {
      const response = await SELF.fetch(`http://localhost${path}`, { method, headers, body: method === "POST" ? "{}" : undefined });
      expect(response.status).toBe(401);
    }
  });

  it.each(routes)("%s %s refuses a non-god token", async (method, path) => {
    const user = await token("someuid");
    const response = await SELF.fetch(`http://localhost${path}`, { method, headers: bearer(user), body: method === "POST" ? "{}" : undefined });
    expect(response.status).toBe(403);
  });

  it("god reads the admin API", async () => {
    const god = await token("operatoruid", ["god"]);
    const response = await SELF.fetch("http://localhost/admin/api/stats", { headers: bearer(god) });
    expect(response.status).toBe(200);
  });

  it("the admin page itself stays a public redirect", async () => {
    const response = await SELF.fetch("http://localhost/admin", { redirect: "manual" });
    expect(response.status).toBe(302);
  });
});

describe("CO2 app heartbeat", () => {
  const agent = "co2-assistant-heartbeat";
  const url = `http://localhost/agency/default/agent/${agent}`;
  const ping = '{"type":"ping"}';

  it("keeps the existing owner check on session upgrades", async () => {
    const response = await SELF.fetch(`${url}/?client_protocol=2&client_session_id=tablet&firebase_token=${await token("someoneelse")}`, {
      headers: { Upgrade: "websocket" },
    });
    expect(response.status).toBe(403);
  });

  it("answers only a plain heartbeat on the socket that sent it", async () => {
    const owner = await token("heartbeat");
    const register = await SELF.fetch(url + "/register", {
      method: "POST", headers: bearer(owner),
      body: JSON.stringify({ id: agent, agencyId: "default", agentType: "test-agent", createdAt: new Date().toISOString() }),
    });
    expect(register.status).toBe(200);

    const sockets: WebSocket[] = [];
    async function connect(session: string) {
      const res = await SELF.fetch(`${url}/?client_protocol=2&client_session_id=${session}&firebase_token=${owner}`, {
        headers: { Upgrade: "websocket" },
      });
      expect(res.status).toBe(101);
      const socket = res.webSocket!;
      sockets.push(socket);
      const events: unknown[] = [];
      socket.addEventListener("message", event => {
        const body = JSON.parse(String(event.data));
        if (body.type === "CLIENT_SESSION_READY" || body.type === "pong") events.push(body);
      });
      socket.accept();
      await expect.poll(() => events[0]).toEqual({
        type: "CLIENT_SESSION_READY", data: { clientSessionId: session || undefined, clientProtocol: 2 },
      });
      events.length = 0;
      return { socket, events };
    }

    try {
      const tablet = await connect("tablet");
      const browser = await connect("browser");
      const pong = { type: "pong" };
      for (let i = 0; i < 4; ++i) tablet.socket.send(ping);
      await expect.poll(() => tablet.events).toEqual([pong, pong, pong, pong]);
      expect(browser.events).toEqual([]);

      const unbound = await connect("");
      unbound.socket.send(ping);
      tablet.socket.send('{"type":"ping","payload":"unexpected"}');
      tablet.socket.send('{"type":"ping"');
      tablet.socket.send("null");
      tablet.socket.send(new TextEncoder().encode(ping));
      tablet.socket.send('{"type":"CLIENT_CONTEXT_CHANGED","data":{"currentRoute":"/map"}}');
      // A valid frame after the rejected ones proves the socket still works.
      tablet.socket.send(ping);
      browser.socket.send(ping);
      await expect.poll(() => tablet.events).toEqual([pong, pong, pong, pong, pong]);
      await expect.poll(() => browser.events).toEqual([pong]);
      expect(unbound.events).toEqual([]);
      const state = await (await SELF.fetch(url + "/state", { headers: bearer(owner) })).json<{ state: { messages: unknown[] } }>();
      expect(state.state.messages).toEqual([]);
    } finally {
      for (const socket of sockets) socket.close();
    }
  });
});

describe("CO2 support handoff", () => {
  const agent = "co2-assistant-supportuser";
  const session = "support-mobile";
  const url = `http://localhost/agency/default/agent/${agent}`;
  const support = (auth: Record<string, string>, input: object) =>
    action(agent, "supportChat", auth, { clientSessionId: session, ...input });

  it("denies a forged operator, the owner, and a god token for a different project", async () => {
    for (const auth of [
      { ...SECRET, "X-Hub-Support-Operator": "fake" },
      bearer(await token("supportuser")),
      bearer(await token("operator", ["god"], PROJECT + "-dev")),
    ]) {
      expect((await support(auth, { op: "join" })).status).toBe(403);
    }
  });

  it("hands off a live app thread, wakes a reader, and restores the assistant", async () => {
    const owner = await token("supportuser");
    const operator = bearer(await token("supportoperator", ["god"]));
    const other = bearer(await token("someoneelse", ["god"]));
    const register = await SELF.fetch(url + "/register", {
      method: "POST", headers: bearer(owner),
      body: JSON.stringify({ id: agent, agencyId: "default", agentType: "test-agent", createdAt: new Date().toISOString() }),
    });
    expect(register.status).toBe(200);
    expect((await support(operator, { op: "join" })).status).toBe(409);
    const connection = await SELF.fetch(`${url}/?client_protocol=2&client_session_id=${session}&firebase_token=${owner}`, {
      headers: { Upgrade: "websocket" },
    });
    expect(connection.status).toBe(101);
    const socket = connection.webSocket!;
    socket.accept();
    const events: string[] = [];
    socket.addEventListener("message", event => { events.push(JSON.parse(String(event.data)).type); });
    const send = (messageId: string, content: string, role = "user") => SELF.fetch(url + "/invoke", {
      method: "POST", headers: bearer(owner),
      body: JSON.stringify({ origin: { messageId, clientSessionId: session }, messages: [{ role, content }] }),
    });
    try {
      const join = await support(operator, { op: "join" });
      expect(join.status).toBe(200);
      const { leaseId, cursor } = await join.json<{ leaseId: string; cursor: number }>();
      expect((await support(other, { op: "join" })).status).toBe(409);
      expect((await support(other, { op: "read", leaseId })).status).toBe(409);
      expect((await support(operator, { op: "read", leaseId, clientSessionId: "wrong-device" })).status).toBe(409);
      const opening = await (await support(operator, { op: "read", leaseId, cursor })).json<{cursor: number; messages: {text: string}[]}>();
      expect(opening.messages[0].text).toContain("/assistant");
      const next = support(operator, { op: "read", leaseId, cursor: opening.cursor, wait: true });
      expect((await send("in-1", "forged", "assistant")).status).toBe(400);
      expect(await (await send("in-1", "My plan is missing")).json()).toMatchObject({ support: true });
      expect(await (await send("in-1", "duplicate")).json()).toMatchObject({ duplicate: true });
      expect(await (await next).json()).toMatchObject({ messages: [{ role: "user", text: "My plan is missing" }] });
      const reply = { op: "reply", leaseId, requestId: "response-1", text: "I can check it." };
      expect(await (await support(operator, reply)).json()).toMatchObject({ stored: true });
      expect(await (await support(operator, reply)).json()).toMatchObject({ duplicate: true });
      expect((await send("in-2", "/assistant")).status).toBe(202);
      expect((await support(operator, reply)).status).toBe(409);
      const state = await (await SELF.fetch(url + "/state", { headers: bearer(owner) })).json<{state:{messages:{content:string}[]}}>();
      expect(state.state.messages.map(m => m.content)).toEqual([
        opening.messages[0].text, "My plan is missing", "CO₂ Support (AI): I can check it.", "/assistant",
        expect.stringContaining("Support has ended"),
      ]);
      expect(events).toContain("gen_ai.content.message");
      expect(events).toContain("gen_ai.agent.completed");
      expect(events).not.toContain("gen_ai.agent.invoked");
      const rejoin = await (await support(operator, { op: "join" })).json<{leaseId: string}>();
      expect(rejoin.leaseId).not.toBe(leaseId);
      expect((await support(operator, reply)).status).toBe(409);
      expect((await support(operator, { op: "leave", leaseId: rejoin.leaseId })).status).toBe(200);
    } finally {
      socket.close();
    }
  });
});
