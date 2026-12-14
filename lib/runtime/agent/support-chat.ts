import type { HubAgent } from "./index";
import { AgentEventType } from "../events";
import type { InvokeBody, MessageOrigin } from "../types";

export interface SupportLease {
  id: string;
  operator: string;
  userId: string;
  session: string;
  expires: number;
  start: number;
  replies: string[];
}

const reject = (error: string, status = 409) => Response.json({ error }, { status });
const validId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{6,128}$/.test(v);
const lifetime = 5 * 60_000;

// The agent owns a shared conversation. A support lease is narrower: another
// device speaking in that thread returns it to the ordinary assistant.
export class SupportChat {
  private wake?: () => void;
  constructor(private readonly agent: HubAgent) {}

  private get lease() {
    const lease = this.agent.info.support;
    if (lease && lease.expires <= Date.now()) {
      this.close(lease);
      return undefined;
    }
    return lease;
  }

  expire(id: string) {
    if (this.agent.info.support?.id === id) this.close(this.agent.info.support);
  }

  private write(text: string) {
    const content = "CO₂ Support (AI): " + text;
    this.agent.store.add({ role: "assistant", content });
    // CO₂ reloads persisted history on CONTENT_MESSAGE. Keep support text
    // out of the agency-wide event stream.
    this.agent.emit(AgentEventType.CONTENT_MESSAGE, { support: true });
    this.wake?.();
  }

  private close(lease: SupportLease) {
    this.agent.info.support = undefined;
    this.write("Support has ended. The regular assistant is available again.");
    console.info("support ended", this.agent.info.threadId, lease.operator);
  }

  matches(origin: MessageOrigin) {
    const lease = this.lease;
    return !!lease && lease.userId === origin.userId && lease.session === origin.clientSessionId;
  }

  receive(body: InvokeBody): Response | undefined {
    const lease = this.lease;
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
      const lease: SupportLease = {
        id: crypto.randomUUID(), operator, session, userId, expires: Date.now() + lifetime,
        start: a.store.getMaxMessageSeq(), replies: [],
      };
      a.info.support = lease;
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
      if (userId !== current.userId || current.replies.length >= 100) return reject("Session unavailable or reply limit reached");
      a.info.support = { ...current, replies: [...current.replies, requestId] };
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
