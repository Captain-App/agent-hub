import { type Provider } from "../providers";
import type {
  AgentPlugin,
  Tool,
  ToolCall,
  InvokeBody,
  PluginContext,
  ThreadMetadata,
  AgentState,
  ThreadRequestContext,
  RunState,
  AgentBlueprint,
  AgentEnv,
  CfCtx,
  MessageOrigin,
} from "../types";
import { Agent, type AgentContext, type Connection, getAgentByName } from "agents";
import { type AgentEvent, AgentEventType } from "../events";
import { SupportChat, type SupportLease } from "./support-chat";
import { Store } from "./store";
import { PersistedObject } from "../persisted";
import { AgentFileSystem } from "../fs";
import { ModelPlanBuilder } from "../plan";
import { DEFAULT_MAX_ITERATIONS, MAX_TOOLS_PER_TICK } from "../config";

/** Event relayed from agent to agency */
export type AgencyRelayEvent = AgentEvent & {
  agentId: string;
  agentType: string;
};

export type Info = {
  threadId: string;
  agencyId: string;
  createdAt: string;
  request: ThreadRequestContext;
  agentType: string;
  pendingToolCalls?: ToolCall[];
  blueprint?: AgentBlueprint;
  activeOrigin?: MessageOrigin;
  queuedInvocations?: InvokeBody[];
  acceptedMessageIds?: string[];
  support?: SupportLease;
};

export type ClientConnectionState = {
  userId?: string;
  clientProtocol?: number;
  currentRoute?: string;
  clientKind?: string;
  clientPlatform?: string;
  clientLabel?: string;
  clientSessionId?: string;
  appVersion?: string;
  gitSha?: string;
  patchNumber?: number;
  connectedAt?: number;
  userAgent?: string;
};

type AgentClientInfo = {
  clientKind?: string;
  clientPlatform?: string;
  clientLabel?: string;
  clientSessionId?: string;
  appVersion?: string;
  gitSha?: string;
  patchNumber?: number;
  connectedAt?: number;
  userAgent?: string;
};

export abstract class HubAgent<
  Env extends AgentEnv = AgentEnv,
> extends Agent<Env> {
  protected _tools: Record<string, Tool<any>> = {};
  private _fs: AgentFileSystem | null = null;
  
  /** WebSocket connection to Agency for event relay during active runs */
  private _agencyWs: WebSocket | null = null;
  private _agencyWsConnecting = false;

  // State
  private readonly support = new SupportChat(this);
  private runningSteps = 0;

  async expireSupportChat({ id }: { id: string }) {
    this.support.expire(id);
  }

  readonly info: Info;
  readonly runState: RunState;
  /** Open-typed persisted metadata, accessible to all plugins */
  readonly vars: Record<string, unknown>;
  store: Store;
  observability = undefined;

  constructor(ctx: AgentContext, env: Env) {
    super(ctx, env);
    const { kv, sql } = ctx.storage;
    this.store = new Store(sql);
    this.store.init();
    this.info = PersistedObject<Info>(kv, { prefix: "_info" });
    this.runState = PersistedObject<RunState>(kv, {
      prefix: "_runState",
      defaults: {
        status: "registered",
        step: 0,
      },
    });
    this.vars = PersistedObject<Record<string, unknown>>(kv, {
      prefix: "_vars",
      defaults: {
        MAX_ITERATIONS: DEFAULT_MAX_ITERATIONS,
      },
    });
  }

  abstract get blueprint(): AgentBlueprint;
  abstract get plugins(): AgentPlugin[];
  // biome-ignore lint/suspicious/noExplicitAny: tools have varying input types
  abstract get tools(): Record<string, Tool<any>>;
  abstract get provider(): Provider;
  abstract onRegister(meta: ThreadMetadata): Promise<void>;

  get kv() {
    return this.ctx.storage.kv;
  }
  get sqlite() {
    const sql = this.sql;
    return sql.bind(this);
  }

  get exports() {
    return (this.ctx as unknown as CfCtx).exports;
  }

  get messages() {
    return this.store.getContext(1000);
  }

  get model(): string {
    // Vars override allows benchmarks/evals to swap models without changing blueprints.
    const model = (this.vars.DEFAULT_MODEL as string) || this.blueprint.model;

    if (!model)
      throw new Error(
        "Agent blueprint.model and vars.DEFAULT_MODEL are both missing!"
      );

    return model;
  }

  /** R2-backed filesystem with per-agent home directory and shared space. */
  get fs(): AgentFileSystem {
    if (this._fs) return this._fs;

    const bucket = this.env.FS;
    if (!bucket)
      throw new Error(
        "R2 bucket not configured. Set FS binding in wrangler.jsonc."
      );

    const agencyId = this.info.agencyId;
    const agentId = this.info.threadId;
    if (!agencyId || !agentId)
      throw new Error("Agent identity not set. Call registerThread first.");

    this._fs = new AgentFileSystem(bucket, { agencyId, agentId });
    return this._fs;
  }

  get pluginContext(): PluginContext {
    return {
      agent: this,
      env: this.env,
      registerTool: <T>(tool: Tool<T>) => {
        this._tools[tool.meta.name] = tool;
      },
    };
  }

  onConnect(connection: Connection, ctx: { request: Request }): void {
    const url = new URL(ctx.request.url);
    const connectionState: ClientConnectionState = {
      userId: ctx.request.headers.get("X-Hub-Verified-User") || undefined,
      clientProtocol: Number(url.searchParams.get("client_protocol") || "0"),
      currentRoute: url.searchParams.get("current_route") || undefined,
      clientKind: url.searchParams.get("client_kind") || undefined,
      clientPlatform: url.searchParams.get("client_platform") || undefined,
      clientLabel: url.searchParams.get("client_label") || undefined,
      clientSessionId: url.searchParams.get("client_session_id") || undefined,
      appVersion: url.searchParams.get("app_version") || undefined,
      gitSha: url.searchParams.get("git_sha") || undefined,
      patchNumber: url.searchParams.has("patch_number")
        ? Number(url.searchParams.get("patch_number"))
        : undefined,
      connectedAt: Date.now(),
      userAgent: ctx.request.headers.get("user-agent") || undefined,
    };

    connection.setState(connectionState);
    if (connectionState.userId && connectionState.clientProtocol === 2) {
      connection.send(JSON.stringify({ type: "CLIENT_SESSION_READY", data: {
        clientSessionId: connectionState.clientSessionId, clientProtocol: 2,
      } }));
      const data = this.support.stateFor(connectionState);
      if (data) connection.send(JSON.stringify({ type: "CO2_SUPPORT_CHAT", data }));
    }
  }

  clientSessions(userId?: string) {
    return [...this.getConnections<ClientConnectionState>()]
      .filter(c => c.state?.userId && (!userId || c.state.userId === userId))
      .map(c => ({ ...c.state, connectionId: c.id }));
  }

  sendToClientSession(sessionId: string, message: string, userId?: string): string {
    const matches = [...this.getConnections<ClientConnectionState>()].filter(c =>
      c.state?.clientSessionId === sessionId && c.state.userId &&
      (!userId || c.state.userId === userId) && c.state.clientProtocol === 2);
    if (matches.length !== 1) throw new Error("target session disconnected, ambiguous or requires client protocol 2");
    matches[0].send(message);
    return matches[0].id;
  }

  async onMessage(connection: Connection<ClientConnectionState>, message: string | ArrayBuffer) {
    if (typeof message !== "string" || !connection.state?.userId || !connection.state.clientSessionId) return;
    let body: { type?: string; payload?: unknown; data?: { currentRoute?: unknown } };
    try { body = JSON.parse(message); } catch { return; }
    if (!body || typeof body !== "object") return;
    if (body.type === "ping") {
      // Reply only to this socket so a heartbeat never enters the chat stream.
      if (connection.state.clientProtocol === 2 && Object.keys(body).length === 1) {
        connection.send(JSON.stringify({ type: "pong" }));
      }
      return;
    }
    if (body.type === "CLIENT_CONTEXT_CHANGED") {
      const route = body.data?.currentRoute;
      if (typeof route === "string" && route.length <= 4096) connection.setState({ ...connection.state, currentRoute: route });
      return;
    }
    if (body.type !== "CLIENT_TOOL_RESPONSE") return;
    for (const plugin of this.plugins) {
      if (plugin.actions?.clientToolResponse) {
        await plugin.actions.clientToolResponse({ ...this.pluginContext, sourceClient: {
          connectionId: connection.id, clientSessionId: connection.state.clientSessionId,
          userId: connection.state.userId,
        } }, body.payload);
      }
    }
  }

  private async advanceQueuedInvocation() {
    if (!["completed", "canceled", "error"].includes(this.runState.status)) return;
    const queue = [...(this.info.queuedInvocations ?? [])];
    const next = queue.shift();
    if (!next) return;
    this.info.queuedInvocations = queue;
    // Already authenticated and deduplicated at admission. Retain its origin.
    await this.startInvocation(next);
  }

  private async startInvocation(body: InvokeBody) {
    this.info.activeOrigin = body.origin;
    this.info.pendingToolCalls = [];
    this.runState.step = 0;
    this.runState.reason = undefined;
    this.runState.status = "running";
    if (body.origin) {
      Object.assign(this.vars, { ESTATE_ID: "", ADMIN_MODE: "false", AGENT_SCOPE: "user", WORKSPACE_SCOPE: "user" });
    }
    if (body.vars) Object.assign(this.vars, body.vars);
    if (body.origin) this.vars.USER_ID = body.origin.userId;
    if (body.messages?.length) this.store.add(body.messages);
    if (body.files) await Promise.all(Object.entries(body.files).map(([name, content]) => this.fs.writeFile(`~/${name}`, content)));
    await this.connectToAgency();
    this.emit(AgentEventType.AGENT_INVOKED, { origin: body.origin });
    await this.scheduleStep();
  }

  get isPaused() {
    return this.runState.status === "paused";
  }

  async onRequest(req: Request) {
    const url = new URL(req.url);
    switch (url.pathname) {
      case "/invoke":
        return this.invoke(req);
      case "/action":
        return this.action(req);
      case "/state":
        return this.getState(req);
      case "/events":
        return this.getEvents(req);
      case "/register":
        if (req.method === "POST") return this.registerThread(req);
        return new Response("method not allowed", { status: 405 });
      case "/destroy":
        if (req.method === "DELETE") {
          await this.destroy();
          return new Response(null, { status: 204 });
        }
        return new Response("method not allowed", { status: 405 });
      case "/connections":
        const clients = [...this.getConnections()].map((connection) => {
          const state = (connection.state ?? {}) as ClientConnectionState;
          const info: AgentClientInfo = {};

          if (state.clientKind) info.clientKind = state.clientKind;
          if (state.clientPlatform) info.clientPlatform = state.clientPlatform;
          if (state.clientLabel) info.clientLabel = state.clientLabel;
          if (state.clientSessionId) info.clientSessionId = state.clientSessionId;
          if (state.appVersion) info.appVersion = state.appVersion;
          if (state.gitSha) info.gitSha = state.gitSha;
          if (state.patchNumber !== undefined) info.patchNumber = state.patchNumber;
          if (typeof state.connectedAt === "number") info.connectedAt = state.connectedAt;
          if (state.userAgent) info.userAgent = state.userAgent;

          return info;
        });

        return Response.json({
          connections: clients.length,
          clientDetails: clients,
        });
      default:
        return new Response("not found", { status: 404 });
    }
  }

  async scheduleStep() {
    const now = new Date();
    this.runState.nextAlarmAt = now.getTime();
    await this.schedule(now, "run");
  }

  async ensureScheduled() {
    if (this.runState.status !== "running") return;
    const schedules = this.getSchedules();
    if (!schedules.some(s => s.callback === "run")) await this.scheduleStep();
  }

  async registerThread(req: Request) {
    try {
      const metadata = await req.json<ThreadMetadata>().catch(() => null);
      if (!metadata || !metadata.id) {
        return new Response("invalid metadata", { status: 400 });
      }

      if (!this.info.threadId) {
        this.info.threadId = metadata.id;
      }

      this.info.createdAt = metadata.createdAt;
      this.info.request = metadata.request;

      if (metadata.agentType) {
        this.info.agentType = metadata.agentType;
      }

      if (metadata.vars) {
        Object.assign(this.vars, metadata.vars);
      }

      await this.onRegister(metadata);

      return Response.json({ ok: true });
    } catch (error: unknown) {
      const err = error as Error;
      return new Response(err.message, { status: 500 });
    }
  }

  async invoke(req: Request) {
    try {
      const body = (await req.json().catch(() => ({}))) as InvokeBody;

      if (body.origin) {
        const userId = req.headers.get("X-Hub-Verified-User");
        const { clientSessionId, messageId } = body.origin;
        if (!userId || !clientSessionId || !messageId || !this.clientSessions(userId).some(c => c.clientSessionId === clientSessionId && c.clientProtocol === 2)) {
          return Response.json({ error: "message origin must be an authenticated connected session" }, { status: 403 });
        }
        body.origin = { ...body.origin, userId };
        if (this.info.acceptedMessageIds?.includes(messageId)) return Response.json({ status: this.runState.status, duplicate: true }, { status: 202 });
        if (this.support.matches(body.origin) && (body.messages?.length !== 1 ||
            body.messages[0]?.role !== "user" ||
            (typeof body.messages[0].content !== "string" && !body.attachments?.length) ||
            body.files || typeof messageId !== "string")) {
          return Response.json({ error: "Expected one user message" }, { status: 400 });
        }
        body.messages = body.messages?.map(message => ({ ...message, origin: body.origin }));
      }

      // Merge attachments into the last user message as multimodal content blocks
      if (body.attachments?.length && body.messages?.length) {
        const lastMsg = body.messages[body.messages.length - 1];
        if (lastMsg.role === "user") {
          const blocks: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];

          // Preserve existing text content
          const existing = lastMsg.content;
          if (typeof existing === "string" && existing) {
            blocks.push({ type: "text", text: existing });
          } else if (Array.isArray(existing)) {
            blocks.push(...existing);
          }

          // Add attachment blocks
          for (const att of body.attachments) {
            if (att.mimeType.startsWith("image/")) {
              blocks.push({
                type: "image_url",
                image_url: { url: `data:${att.mimeType};base64,${att.data}` },
              });
            } else if (att.mimeType === "application/pdf") {
              // PDFs: include as data URI (OpenRouter/Anthropic supports PDF vision)
              blocks.push({
                type: "image_url",
                image_url: { url: `data:${att.mimeType};base64,${att.data}` },
              });
            } else {
              // Text-based files (CSV, TXT): decode and include as text
              try {
                const text = atob(att.data);
                blocks.push({
                  type: "text",
                  text: `[File: ${att.filename}]\n${text}`,
                });
              } catch {
                blocks.push({
                  type: "text",
                  text: `[Attached: ${att.filename} (${att.mimeType})]`,
                });
              }
            }
          }

          (lastMsg as any).content = blocks;
        }
      }

      if (body.origin) {
        this.info.acceptedMessageIds = [...(this.info.acceptedMessageIds ?? []), body.origin.messageId].slice(-200);
      }
      const supportResponse = this.support.receive(body);
      if (supportResponse) return supportResponse;
      const runState = this.runState;
      if (["running", "paused"].includes(runState.status)) {
        this.info.queuedInvocations = [...(this.info.queuedInvocations ?? []), body];
        return Response.json({ status: runState.status, queued: true }, { status: 202 });
      }
      await this.startInvocation(body);

      const { status } = runState;
      return Response.json({ status }, { status: 202 });
    } catch (error: unknown) {
      const err = error as Error;
      return Response.json(
        { error: err.message, stack: err.stack },
        { status: 500 }
      );
    }
  }

  protected _pluginsInitialized = false;

  async run() {
    this.runningSteps++;
    try {
      if (this.runState.status !== "running") return;

      // Re-run plugin onInit after DO hibernation/eviction.
      // _tools is an instance variable that gets reset when the DO rehydrates,
      // so dynamically registered tools (e.g. from client-delegation plugin) are lost.
      if (!this._pluginsInitialized) {
        for (const p of this.plugins) await p.onInit?.(this.pluginContext);
        this._pluginsInitialized = true;
      }

      // MAX_ITERATIONS: undefined = use default (200), 0 = disabled, >0 = custom limit
      const maxIterations = this.vars.MAX_ITERATIONS as number | undefined;
      const iterationLimit = maxIterations === 0 ? Infinity : (maxIterations ?? DEFAULT_MAX_ITERATIONS);
      if (this.runState.step >= iterationLimit) {
        this.runState.status = "error";
        this.runState.reason = `Maximum iterations exceeded (${iterationLimit})`;
        this.emit(AgentEventType.AGENT_ERROR, {
          "error.type": "max_iterations_exceeded",
          "error.message": this.runState.reason,
        });
        return;
      }

      this.emit(AgentEventType.AGENT_STEP, {
        step: this.runState.step,
      });
      this.runState.step += 1;

      for (const p of this.plugins) await p.onTick?.(this.pluginContext);
      if (this.isPaused) return;

      const hasPendingTools = (this.info.pendingToolCalls ?? []).length > 0;

      if (!hasPendingTools) {
        const plan = new ModelPlanBuilder(this);
        for (const p of this.plugins)
          await p.beforeModel?.(this.pluginContext, plan);

        if (this.isPaused) return;

        const req = plan.build();
        const res = await this.provider.invoke(req, {});

        for (const p of this.plugins)
          await p.onModelResult?.(this.pluginContext, res);

        this.store.add(res.message);

        let toolCalls: ToolCall[] = [];
        let reply = "";

        if ("toolCalls" in res.message) toolCalls = res.message.toolCalls;
        if ("content" in res.message) {
          const content = res.message.content;
          reply = typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("");
        }

        // Only emit content message when there's actual text to show.
        // Tool-call-only responses (reply === "") are tracked via
        // TOOL_START/TOOL_FINISH events; emitting CONTENT_MESSAGE with
        // undefined text causes empty assistant messages in client history.
        if (reply) {
          this.emit(AgentEventType.CONTENT_MESSAGE, {
            "gen_ai.content.text": reply,
            "gen_ai.content.tool_calls": toolCalls.length > 0 ? toolCalls.map(tc => ({
              id: tc.id,
              name: tc.name,
              arguments: tc.args,
            })) : undefined,
          });
        }

        // If the model was truncated (finish_reason: "length"), inject a
        // continuation prompt and re-enter the loop instead of completing.
        const finishReason = (res as any).finishReason as string | undefined;
        if (!toolCalls.length && finishReason === "length") {
          const continuations = (this.info as any)._continuationCount ?? 0;
          if (continuations < 2) {
            (this.info as any)._continuationCount = continuations + 1;
            this.store.add({
              role: "user",
              content: "[System: Your response was truncated. Continue from where you left off.]",
            });
            await this.scheduleStep();
            return;
          }
          // Max 2 continuations — fall through to completed
        }

        if (!toolCalls.length) {
          this.runState.status = "completed";

          // Call plugin hooks with error protection
          for (const plugin of this.plugins) {
            try {
              await plugin.onRunComplete?.(this.pluginContext, {
                final: reply,
              });
            } catch (pluginError) {
              console.error(
                `Plugin ${plugin.name} onRunComplete error:`,
                pluginError
              );
            }
          }

          this.emit(AgentEventType.AGENT_COMPLETED, { result: reply });
          // Disconnect from Agency WebSocket - run is done
          this.disconnectFromAgency();
          return;
        }

        this.info.pendingToolCalls = toolCalls;
      }

      // HITL plugin may have paused the agent in onModelResult
      if (this.isPaused) return;

      await this.executePendingTools(MAX_TOOLS_PER_TICK);

      if (this.isPaused) return;

      await this.scheduleStep();
    } catch (error: unknown) {
      // Clear pending tool calls to prevent death spiral: if run() fails while
      // pendingToolCalls is non-empty, the next invoke() would reschedule and
      // fail again immediately, looping forever.
      this.info.pendingToolCalls = [];
      this.runState.status = "error";
      this.runState.reason = String(
        error instanceof Error ? error.message : error
      );
      this.emit(AgentEventType.AGENT_ERROR, {
        "error.type": "runtime_error",
        "error.message": this.runState.reason,
        "error.stack": error instanceof Error ? error.stack : undefined,
      });
      // Disconnect from Agency WebSocket - run errored
      this.disconnectFromAgency();
    } finally {
      this.runningSteps--;
      await this.advanceQueuedInvocation();
    }
  }

  async action(req: Request) {
    const { type, ...payload } = await req.json<{
      type: string;
      payload: object;
    }>();

    if (type === "supportChat") {
      return this.support.action(req.headers.get("X-Hub-Support-Operator"), payload, this.runningSteps > 0);
    }

    // Core actions available to all agents
    if (type === "cancel") {
      if (this.runState.status !== "completed") {
        this.runState.status = "canceled";
        this.runState.reason = "user";
        this.emit(AgentEventType.AGENT_CANCELED, {});
        // Disconnect from Agency WebSocket - run canceled
        this.disconnectFromAgency();
      }
      return Response.json({ ok: true });
    }

    if (type === "forceNavigate") {
      const route = (payload as { route?: string }).route;
      if (!route || typeof route !== "string") {
        return Response.json({ ok: false, error: "route is required" }, { status: 400 });
      }
      this.broadcast(JSON.stringify({
        type: "FORCE_NAVIGATE",
        data: { route },
      }));
      return Response.json({ ok: true });
    }

    for (const plugin of this.plugins) {
      if (plugin.actions?.[type]) {
        const result = await plugin.actions[type](this.pluginContext, payload);
        return Response.json(result);
      }
    }
    return new Response(`unknown action: ${type}`, { status: 400 });
  }

  getState(_req: Request) {
    const { threadId, agencyId, agentType, request, createdAt } = this.info;
    
    // Handle uninitialized agent (not yet registered)
    if (!agentType) {
      return Response.json({
        state: {
          messages: [],
          threadId,
          agentType: null,
          model: null,
          tools: [],
          thread: { id: threadId, request, createdAt, agentType: null, agencyId },
        },
        run: this.runState,
        connectedClients: 0,
        error: "Agent not yet initialized (missing agentType)",
      });
    }
    
    const { model, messages } = this;
    const tools = Object.values(this.tools).map((tool) => tool.meta);
    let state: AgentState = {
      messages,
      threadId,
      agentType,
      model,
      tools,
      thread: {
        id: threadId,
        request,
        createdAt,
        agentType,
        agencyId,
      },
    };
    for (const p of this.plugins) {
      if (p.state) {
        state = { ...state, ...p.state(this.pluginContext) };
      }
    }
    const connectedClients = [...this.getConnections()].length;
    return Response.json({ state, run: this.runState, connectedClients });
  }

  getEvents(_req: Request) {
    return Response.json({ events: this.store.listEvents() });
  }

  async executePendingTools(maxTools: number) {
    let toolBatch: ToolCall[] = [];
    const calls = this.info.pendingToolCalls ?? [];
    if (calls.length <= maxTools) {
      toolBatch = calls;
      this.info.pendingToolCalls = [];
    } else {
      toolBatch = calls.slice(0, maxTools);
      this.info.pendingToolCalls = calls.slice(maxTools);
    }

    for (const call of toolBatch)
      await Promise.all(
        this.plugins.map((p) => p.onToolStart?.(this.pluginContext, call))
      );

    // Execute all tool calls in parallel
    const tools = this.tools;
    const toolResults = await Promise.all(
      toolBatch.map(async (call) => {
        this.emit(AgentEventType.TOOL_START, {
          "gen_ai.tool.name": call.name,
          "gen_ai.tool.call.id": call.id,
          "gen_ai.tool.arguments": call.args,
        });
        try {
          if (!tools[call.name]) {
            return { call, error: new Error(`Tool ${call.name} not found`) };
          }

          const out = await tools[call.name].execute(call.args, {
            agent: this,
            env: this.env,
            callId: call.id,
          });

          if (out === null) return { call, out };

          this.emit(AgentEventType.TOOL_FINISH, {
            "gen_ai.tool.name": call.name,
            "gen_ai.tool.call.id": call.id,
            "gen_ai.tool.response": out,
          });
          return { call, out };
        } catch (e: unknown) {
          return { call, error: e };
        }
      })
    );

    await Promise.all(
      toolResults.map(async (r) => {
        if ("error" in r && r.error) {
          const { error, call } = r;
          this.emit(AgentEventType.TOOL_ERROR, {
            "gen_ai.tool.name": call.name,
            "gen_ai.tool.call.id": call.id,
            "error.type": "tool_execution_error",
            "error.message": String(error instanceof Error ? error.message : error),
          });
          await Promise.all(
            this.plugins.map((p) =>
              p.onToolError?.(this.pluginContext, r.call, r.error as Error)
            )
          );
        } else if ("out" in r) {
          await Promise.all(
            this.plugins.map((p) =>
              p.onToolResult?.(this.pluginContext, r.call, r.out)
            )
          );
        }
      })
    );

    const messages = toolResults
      .filter((r) => r.out !== null || !!r.error)
      .map(({ call, out, error }) => {
        const content = error
          ? `Error: ${error instanceof Error ? error.message : String(error)}`
          : typeof out === "string"
            ? out
            : JSON.stringify(out ?? "Tool had no output");
        return {
          role: "tool" as const,
          content,
          toolCallId: call.id,
        };
      });
    this.store.add(messages);
  }

  emit(type: AgentEventType | string, data: Record<string, unknown>) {
    const evt = {
      type,
      data,
      threadId: this.info.threadId || this.ctx.id.toString(),
      ts: new Date().toISOString(),
    } as AgentEvent;

    const seq = this.store.addEvent(evt);
    const event = { ...evt, seq };
    for (const p of this.plugins) {
      try {
        p.onEvent?.(this.pluginContext, event);
      } catch (e) {
        console.error(`Plugin ${p.name} onEvent error:`, e);
      }
    }
    // Broadcast to direct WebSocket subscribers (UI clients connected to this agent)
    this.broadcast(JSON.stringify(event));
    // Relay to Agency via WebSocket (if connected)
    this.relayEventToAgency(event);
  }

  /**
   * Connect to the Agency via WebSocket for event relay.
   * Called when a run starts. The Agency stays awake while agents have active runs.
   */
  protected async connectToAgency(): Promise<void> {
    const agencyId = this.info.agencyId;
    if (!agencyId || this._agencyWs || this._agencyWsConnecting) return;

    this._agencyWsConnecting = true;
    try {
      const agencyStub = await getAgentByName(this.exports.Agency, agencyId);
      
      // Make a WebSocket upgrade request to the Agency with agent identification in headers
      const resp = await agencyStub.fetch("http://do/internal/agent-ws", {
        headers: {
          "Upgrade": "websocket",
          "X-Agent-Id": this.info.threadId,
          "X-Agent-Type": this.info.agentType,
        },
      });

      const ws = resp.webSocket;
      if (!ws) {
        console.error("[Agent→Agency WS] No WebSocket in response");
        this._agencyWsConnecting = false;
        return;
      }

      // Accept the WebSocket connection
      ws.accept();
      this._agencyWs = ws;
      this._agencyWsConnecting = false;

      // Handle close
      ws.addEventListener("close", () => {
        this._agencyWs = null;
      });

      ws.addEventListener("error", () => {
        this._agencyWs = null;
      });
    } catch (e) {
      console.error("[Agent→Agency WS] Failed to connect:", e);
      this._agencyWsConnecting = false;
    }
  }

  /**
   * Disconnect from the Agency WebSocket.
   * Called when a run completes, errors, or is canceled.
   */
  protected disconnectFromAgency(): void {
    if (this._agencyWs) {
      try {
        this._agencyWs.close(1000, "run_ended");
      } catch {
        // Ignore close errors
      }
      this._agencyWs = null;
    }
  }

  /**
   * Relay an event to the Agency via WebSocket.
   */
  private relayEventToAgency(event: AgentEvent & { seq?: number }): void {
    if (!this._agencyWs) return;

    const relayEvent: AgencyRelayEvent = {
      ...event,
      agentId: this.info.threadId,
      agentType: this.info.agentType,
    };

    try {
      this._agencyWs.send(JSON.stringify(relayEvent));
    } catch (e) {
      // WebSocket might have closed, ignore
      console.debug("[Agent→Agency WS] Send failed:", e);
    }
  }
}
