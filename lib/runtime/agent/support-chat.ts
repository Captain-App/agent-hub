import type { HubAgent, ClientConnectionState } from "./index";
import { AgentEventType } from "../events";
import type { InvokeBody, MessageOrigin } from "../types";

export interface SupportLease {
  id: string;
  operator: string;
  userId: string;
  session: string;
  expires: number | null;
  ordinal?: number;
  sequence?: number;
  start: number;
  replies: string[];
}

const reject = (error: string, status = 409) => Response.json({ error }, { status });
const validId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{6,128}$/.test(v);
function supportsPersistent(c: ClientConnectionState) {
  return c.clientKind === "app" && c.clientProtocol === 2 &&
    (c.clientPlatform === "ios" || c.clientPlatform === "android") &&
    /^\d+\.\d+\.\d+\+\d+$/.test(c.appVersion ?? "") &&
    Number(c.appVersion!.split("+")[1]) >= 1621;
}
const lifetime = 5 * 60_000;

// The agent owns a shared conversation. A support lease is narrower: another
// device speaking in that thread returns it to the ordinary assistant.
export class SupportChat {
  private wake?: () => void;
  constructor(private readonly agent: HubAgent) {}

  private get lease() {
    const lease = this.agent.info.support;
    if (lease && lease.expires !== null && lease.expires <= Date.now()) {
      this.close(lease);
      return undefined;
    }
    return lease;
  }

  expire(id: string) {
    if (this.agent.info.support?.id === id && this.agent.info.support.expires !== null) this.close(this.agent.info.support);
  }

  private write(text: string) {
    const content = "CO₂ Support (AI): " + text;
    this.agent.store.add({ role: "assistant", content });
    // CO₂ reloads persisted history on CONTENT_MESSAGE. Keep support text
    // out of the agency-wide event stream.
    const live = this.agent.info.support;
    if (live?.expires === null) {
      this.agent.info.support = { ...live, sequence: this.agent.store.getMaxMessageSeq() };
    }
    this.agent.emit(AgentEventType.CONTENT_MESSAGE, { support: true });
    this.wake?.();
  }

  private close(lease: SupportLease) {
    this.agent.info.support = undefined;
    if (lease.expires === null) this.signal(lease.userId, lease.session, lease.start);
    this.write("Support has ended. The regular assistant is available again.");
    console.info("support ended", this.agent.info.threadId, lease.operator);
  }

  // A reconnect refreshes only the same verified app session, without copying chat content.
  stateFor(c: ClientConnectionState) {
    if (!c.userId || !c.clientSessionId || !supportsPersistent(c)) return;
    const lease = this.lease;
    const address = { clientSessionId: c.clientSessionId, version: c.appVersion, mode: "persistent" };
    if (lease?.expires !== null || lease.userId !== c.userId || lease.session !== c.clientSessionId) {
      return { ...address, inactive: true };
    }
    const seq = lease.sequence;
    if (!seq) return;
    const [last] = this.agent.store.getMessagesInRange(seq, seq);
    if (!last?.ts || last.role !== "assistant") return;
    return { ...address, resumed: true, cursor: lease.start, expires: null, sequence: seq,
      storedAt: last.ts, ordinal: lease.ordinal ?? 0 };
  }

  private signal(user: string, session: string, ended?: number) {
    const rows = this.agent.clientSessions().filter(c => c.clientSessionId === session);
    if (rows.length !== 1 || rows[0]!.userId !== user || !supportsPersistent(rows[0]!)) return;
    const data = ended === undefined ? this.stateFor(rows[0]!) :
      { clientSessionId: session, version: rows[0]!.appVersion, mode: "persistent",
        cursor: ended, expires: null, ended: true };
    if (data) this.agent.sendToClientSession(session, JSON.stringify({type:"CO2_SUPPORT_CHAT", data}), user);
  }

  matches(origin: MessageOrigin) {
    const lease = this.lease;
    return !!lease && lease.userId === origin.userId && lease.session === origin.clientSessionId;
  }

  receive(body: InvokeBody): Response | undefined {
    const lease = this.lease;
    const input = body.messages?.[0];
    const end = input?.role === "user" && typeof input.content === "string"
      ? /^\/assistant (\d+)$/.exec(input.content.trim()) : null;
    if (end && body.origin) {
      const { userId, clientSessionId } = body.origin;
      if (!userId || !clientSessionId) return reject("Session required", 400);
      if (lease?.expires === null && lease.userId === userId && lease.session === clientSessionId &&
          String(lease.start) === end[1]) {
        this.close(lease);
      } else {
        this.signal(userId, clientSessionId);
      }
      this.agent.emit(AgentEventType.AGENT_COMPLETED, { result: "" });
      return Response.json({ status: "completed", support: true }, { status: 202 });
    }
    if (!lease) return;
    if (!body.origin || body.origin.userId !== lease.userId || body.origin.clientSessionId !== lease.session) {
      this.close(lease);
      return;
    }
    const message = body.messages![0];
    if (message.role !== "user") return reject("User message required", 400);
    this.agent.store.add({ role: "user", content: message.content, origin: body.origin });
    if (typeof message.content === "string" && message.content.trim() === "/assistant") {
      this.close(lease);
    }
    this.wake?.();
    // End the app's progress indicator without scheduling a model step.
    this.agent.emit(AgentEventType.AGENT_COMPLETED, { result: "" });
    return Response.json({ status: "completed", support: true }, { status: 202 });
  }

  async action(operator: string | null, input: Record<string, unknown>, busy: boolean) {
    if (!operator) return reject("Operator required", 403);
    const { op, clientSessionId: session, leaseId, requestId, text } = input;
    if (!validId(session)) return reject("Session required", 400);
    const a = this.agent;
    const current = this.lease;
    const connections = a.clientSessions().filter(c =>
      c.clientProtocol === 2 && c.clientSessionId === session);
    const userId = connections.length === 1 ? connections[0].userId : undefined;

    if (op === "join") {
      if (!userId || !a.info.agentType) return reject("Need one connected, registered app session");
      if (current || busy || ["running", "paused"].includes(a.runState.status) ||
          a.info.queuedInvocations?.length || a.info.pendingToolCalls?.length) {
        return reject("Thread is busy");
      }
      const persistent = input.mode === "persistent";
      if (input.mode !== undefined && !persistent && input.mode !== "temporary") return reject("Unknown mode", 400);
      if (persistent && !supportsPersistent(connections[0]!)) return reject("Update the app for ongoing support");
      const lease: SupportLease = {
        id: crypto.randomUUID(), operator, session, userId, expires: persistent ? null : Date.now() + lifetime,
        start: a.store.getMaxMessageSeq(), replies: [],
      };
      a.info.support = lease;
      if (lease.expires === null) {
        this.write("Codex support is active until you or the operator ends it. Tap End or type /assistant to return to the regular assistant.");
        return Response.json({ leaseId: lease.id, cursor: lease.start, mode: "persistent", expiresAt: null });
      }
      this.write("AI-assisted support has joined this chat for up to five minutes. Type /assistant to return sooner.");
      console.info("support joined", a.info.threadId, operator);
      try {
        await a.schedule(new Date(lease.expires), "expireSupportChat", { id: lease.id });
      } catch {
        this.expire(lease.id);
        return reject("Unable to schedule handback", 503);
      }
      if (a.info.support?.id !== lease.id) return reject("Support ended during join");
      return Response.json({ leaseId: lease.id, expiresAt: lease.expires, cursor: lease.start });
    }

    if (!current || current.id !== leaseId || current.operator !== operator || current.session !== session) {
      return reject("No matching support lease");
    }
    if (op === "leave") {
      this.close(current);
      return Response.json({ ended: true });
    }
    if (op === "reply") {
      if (!validId(requestId) || typeof text !== "string" || !text.trim() || text.length > 4000) {
        return reject("Need a request ID and 1–4000 characters", 400);
      }
      if (current.replies.includes(requestId)) return Response.json({ duplicate: true });
      if (userId !== current.userId || (current.expires === null ? !supportsPersistent(connections[0]!) : current.replies.length >= 100)) return reject("Session unavailable or reply limit reached");
      a.info.support = { ...current, ordinal: (current.ordinal ?? current.replies.length) + 1,
        replies: [...current.replies, requestId].slice(-100) };
      this.write(text.trim());
      console.info("support reply", a.info.threadId, operator, requestId);
      return Response.json({ stored: true });
    }
    if (op !== "read") return reject("Unknown support operation", 400);
    const cursor = input.cursor ?? current.start;
    if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) ||
        cursor < current.start || cursor > a.store.getMaxMessageSeq()) return reject("Invalid cursor", 400);
    if (input.wait === true && cursor === a.store.getMaxMessageSeq()) {
      if (this.wake) return reject("Already waiting");
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => this.wake?.(), 20_000);
        this.wake = () => { clearTimeout(timer); this.wake = undefined; resolve(); };
      });
      if (this.lease?.id !== current.id) return Response.json({ ended: true });
    }
    const end = Math.min(cursor + 50, a.store.getMaxMessageSeq());
    const messages = a.store.getMessagesInRange(cursor + 1, end).flatMap(m => {
      if ((m.role !== "user" && m.role !== "assistant") || !("content" in m)) return [];
      const content = typeof m.content === "string" ? m.content :
        m.content.map(b => b.type === "text" ? b.text : "[attachment]").join("\n");
      return [{ role: m.role, text: content.slice(0, 8000), ts: m.ts }];
    });
    return Response.json({ cursor: end, messages, expiresAt: current.expires, connected: userId === current.userId });
  }
}
