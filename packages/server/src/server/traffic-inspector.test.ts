import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TRAFFIC_OBSERVER_QUEUE_CAPACITY,
  DEFAULT_TRAFFIC_RING_CAPACITY,
  TrafficInspector,
  UnauthenticatedTrafficContextError,
  defaultRouteDecisionClassifier,
  isInspectorSelfTraffic,
  resolveEffectiveLivePermissions,
  sanitizeErrorCode,
  type AuthenticatedTrafficContext,
  type RouteDecision,
  type TrafficObservation,
} from "./traffic-inspector.js";

function makeContext(
  overrides: Partial<AuthenticatedTrafficContext> = {},
): AuthenticatedTrafficContext {
  return {
    sessionEpoch: 1,
    direction: "inbound",
    requestId: "req-1",
    principalId: "acct-owner",
    authMethod: "device_key",
    transport: "direct_ws",
    callerKind: "client",
    method: "ping",
    payloadBytes: 64,
    ...overrides,
  };
}

function makePingMessage(requestId = "req-1"): SessionInboundMessage {
  return {
    type: "ping",
    requestId,
  } as SessionInboundMessage;
}

function makeReplySink() {
  const sent: SessionOutboundMessage[] = [];
  const errors: Array<{ error: string; code?: string }> = [];
  return {
    sent,
    errors,
    sink: {
      send(message: SessionOutboundMessage) {
        sent.push(message);
      },
      sendError(error: string, code?: string) {
        errors.push({ error, code });
      },
    },
  };
}

describe("TrafficInspector", () => {
  it("uses strictly monotonic non-reused session epochs and never falls back to wall-clock time", () => {
    const inspector = new TrafficInspector({ nowMs: () => 1_700_000_000_000 });
    expect(inspector.allocateSessionEpoch()).toBe(1);
    expect(inspector.allocateSessionEpoch()).toBe(2);
    expect(inspector.allocateSessionEpoch()).toBe(3);
  });

  it("rejects pre-hello or unauthenticated contexts fail-closed", async () => {
    const inspector = new TrafficInspector();
    const forward = vi.fn(async () => {});
    const { sink } = makeReplySink();

    for (const badCtx of [
      makeContext({ sessionEpoch: 0 }),
      makeContext({ sessionEpoch: -1 }),
      makeContext({ sessionEpoch: Number.NaN }),
      makeContext({ sessionEpoch: 1.5 }),
      makeContext({ principalId: "" }),
      makeContext({ principalId: "   " }),
      makeContext({ requestId: "" }),
    ]) {
      await expect(
        inspector.dispatch({
          context: badCtx,
          message: makePingMessage(),
          forward,
          reply: sink,
        }),
      ).rejects.toThrow(UnauthenticatedTrafficContextError);
    }

    expect(forward).not.toHaveBeenCalled();
    expect(inspector.getStats().totalObserved).toBe(0);
  });

  it("defaults Slice 0 routes to JsPaseo + observe=true + barrier=Proceed + InspectAndForward", async () => {
    const inspector = new TrafficInspector({ nowMs: () => 1000, monotonicNow: () => 10 });
    const ctx = makeContext({ method: "fetch_workspaces_request", workspaceId: "ws-1" });
    const decision = defaultRouteDecisionClassifier(ctx);
    expect(decision).toEqual({
      owner: "JsPaseo",
      observe: true,
      barrier: "Proceed",
      disposition: "InspectAndForward",
    });

    const forward = vi.fn(async () => {});
    const { sink } = makeReplySink();
    const outcome = await inspector.dispatch({
      context: ctx,
      message: makePingMessage(),
      forward,
      reply: sink,
    });

    expect(forward).toHaveBeenCalledTimes(1);
    expect(outcome.owner).toBe("JsPaseo");
    expect(outcome.disposition).toBe("InspectAndForward");
    expect(outcome.observed).toBe(true);
    expect(inspector.getStats().totalObserved).toBe(1);
    expect(inspector.getRecent().entries).toHaveLength(1);
    expect(inspector.getRecent().entries[0]).toMatchObject({
      event: "rpc.completed",
      sessionEpoch: 1,
      requestId: "req-1",
      method: "fetch_workspaces_request",
      workspaceId: "ws-1",
      transport: "direct_ws",
      status: "ok",
      disposition: "InspectAndForward",
    });
  });

  it("suppresses inspector self-traffic via observe=false without altering owner or triggering loops", async () => {
    const observed: TrafficObservation[] = [];
    const inspector = new TrafficInspector();
    inspector.subscribe((entry) => observed.push(entry));

    const selfMethods = [
      "gateway.traffic.stats",
      "gateway.traffic.stats.request",
      "gateway.traffic.recent",
      "gateway.traffic.recent.request",
    ];

    for (const method of selfMethods) {
      expect(isInspectorSelfTraffic(method)).toBe(true);
      const ctx = makeContext({ method, requestId: `self-${method}` });
      const decision = inspector.classifyDecision(ctx);
      expect(decision).toEqual({
        owner: "JsPaseo",
        observe: false,
        barrier: "Proceed",
        disposition: "InspectAndForward",
      });

      const forward = vi.fn(async () => {});
      const { sink } = makeReplySink();
      const outcome = await inspector.dispatch({
        context: ctx,
        message: makePingMessage(`self-${method}`),
        forward,
        reply: sink,
      });

      expect(forward).toHaveBeenCalledTimes(1);
      expect(outcome.owner).toBe("JsPaseo");
      expect(outcome.observed).toBe(false);
    }

    inspector.drainObserverQueue();
    expect(observed).toHaveLength(0);
    expect(inspector.getStats().totalObserved).toBe(0);
    expect(inspector.getRecent().entries).toHaveLength(0);
  });

  it("enforces single-owner stub interception with zero dual execution and fail-closed missing interceptor", async () => {
    const inspector = new TrafficInspector({
      classifier: (ctx) => (ctx.method === "ping" ? "Intercept" : "InspectAndForward"),
    });

    // Fail-closed when Intercept has no registered interceptor: legacy forward MUST NOT execute.
    const forwardMissing = vi.fn(async () => {});
    const missingSink = makeReplySink();
    const missingOutcome = await inspector.dispatch({
      context: makeContext({ requestId: "req-missing", method: "ping" }),
      message: makePingMessage("req-missing"),
      forward: forwardMissing,
      reply: missingSink.sink,
    });
    expect(forwardMissing).not.toHaveBeenCalled();
    expect(missingOutcome.owner).toBe("RustCore");
    expect(missingOutcome.status).toBe("error");
    expect(missingOutcome.errorCode).toBe("interceptor_unavailable");
    expect(missingSink.errors).toHaveLength(1);
    expect(missingSink.errors[0]?.code).toBe("interceptor_unavailable");

    // Register a stub interceptor and verify single-owner execution with zero dual execution.
    const interceptedCalls: string[] = [];
    const unregister = inspector.registerInterceptor({
      id: "stub-ping",
      matches: (ctx) => ctx.method === "ping",
      async intercept(ctx, _message, reply) {
        interceptedCalls.push(`${ctx.sessionEpoch}:${ctx.direction}:${ctx.requestId}`);
        reply.send({
          type: "pong",
          payload: { requestId: ctx.requestId },
        } as SessionOutboundMessage);
        return { status: "ok" };
      },
    });

    const forwardStub = vi.fn(async () => {});
    const stubSink = makeReplySink();
    const stubOutcome = await inspector.dispatch({
      context: makeContext({ requestId: "req-stub", method: "ping" }),
      message: makePingMessage("req-stub"),
      forward: forwardStub,
      reply: stubSink.sink,
    });

    expect(forwardStub).not.toHaveBeenCalled();
    expect(interceptedCalls).toEqual(["1:inbound:req-stub"]);
    expect(stubSink.sent).toHaveLength(1);
    expect(stubOutcome.owner).toBe("RustCore");
    expect(stubOutcome.status).toBe("ok");
    expect(inspector.getStats().totalObserved).toBe(2);
    expect(inspector.getStats().byDisposition.Intercept).toBe(2);

    unregister();
  });

  it("never falls through to JsPaseo when a causal barrier returns Wait or Reject on RustCore", async () => {
    for (const barrier of ["Wait", "Reject"] as const) {
      const inspector = new TrafficInspector({
        decisionClassifier: (): RouteDecision => ({
          owner: "RustCore",
          observe: true,
          barrier,
          disposition: "Intercept",
        }),
      });
      const stubIntercept = vi.fn(async () => ({ status: "ok" as const }));
      inspector.registerInterceptor({
        id: `stub-${barrier}`,
        intercept: stubIntercept,
      });

      const forward = vi.fn(async () => {});
      const { sink, errors } = makeReplySink();
      const outcome = await inspector.dispatch({
        context: makeContext({ requestId: `req-${barrier}` }),
        message: makePingMessage(`req-${barrier}`),
        forward,
        reply: sink,
      });

      expect(forward).not.toHaveBeenCalled();
      expect(stubIntercept).not.toHaveBeenCalled();
      expect(outcome.owner).toBe("RustCore");
      expect(outcome.status).toBe("error");
      expect(outcome.errorCode).toBe(barrier === "Wait" ? "barrier_wait" : "barrier_rejected");
      expect(errors[0]?.code).toBe(outcome.errorCode);
    }
  });

  it("classifies push, chunk, terminal, and stale_reply cleanly and isolates duplicate in-flight IDs", async () => {
    const inspector = new TrafficInspector();
    let releaseGenuine!: () => void;
    const genuineGate = new Promise<void>((resolve) => {
      releaseGenuine = resolve;
    });

    // Unsolicited event without requestId is a push.
    expect(
      inspector.observeOutboundFrame(1, {
        type: "terminals_changed",
        payload: { cwd: "/repo", terminals: [] },
      } as unknown as SessionOutboundMessage),
    ).toBe("push");

    // Unknown or stale correlated reply MUST NEVER be classified as push.
    expect(
      inspector.observeOutboundFrame(1, {
        type: "pong",
        payload: { requestId: "stale-999" },
      } as unknown as SessionOutboundMessage),
    ).toBe("stale_reply");

    const genuineSink = makeReplySink();
    const genuinePromise = inspector.dispatch({
      context: makeContext({
        sessionEpoch: 7,
        requestId: "req-shared",
        method: "daemon.update.request",
      }),
      message: makePingMessage("req-shared"),
      forward: async () => {
        await genuineGate;
      },
      reply: genuineSink.sink,
    });

    expect(inspector.isInFlight(7, "inbound", "req-shared")).toBe(true);

    // Intermediate chunk MUST NOT evict the genuine in-flight request from the ledger.
    expect(
      inspector.observeOutboundFrame(7, {
        type: "daemon.update.progress",
        payload: { requestId: "req-shared", phase: "downloading" },
      } as unknown as SessionOutboundMessage),
    ).toBe("chunk");
    expect(inspector.isInFlight(7, "inbound", "req-shared")).toBe(true);

    // Duplicate in-flight (sessionEpoch, direction, requestId) fails closed without touching genuine entry.
    const dupForward = vi.fn(async () => {});
    const dupSink = makeReplySink();
    const dupOutcome = await inspector.dispatch({
      context: makeContext({
        sessionEpoch: 7,
        requestId: "req-shared",
        method: "daemon.update.request",
      }),
      message: makePingMessage("req-shared"),
      forward: dupForward,
      reply: dupSink.sink,
    });

    expect(dupForward).not.toHaveBeenCalled();
    expect(dupOutcome.owner).toBe("rejected");
    expect(dupOutcome.errorCode).toBe("duplicate_request_id");
    expect(dupSink.errors[0]?.code).toBe("duplicate_request_id");
    expect(inspector.isInFlight(7, "inbound", "req-shared")).toBe(true);

    // Even if a duplicate_request_id rpc_error frame passes through observeOutboundFrame,
    // it must never settle or corrupt the genuine request's error state.
    expect(
      inspector.observeOutboundFrame(7, {
        type: "rpc_error",
        payload: {
          requestId: "req-shared",
          requestType: "daemon.update.request",
          error: "Duplicate in-flight requestId",
          code: "duplicate_request_id",
        },
      } as SessionOutboundMessage),
    ).toBe("terminal");

    releaseGenuine();
    const genuineOutcome = await genuinePromise;
    expect(genuineOutcome.status).toBe("ok");
    expect(genuineOutcome.errorCode).toBeUndefined();
    expect(inspector.isInFlight(7, "inbound", "req-shared")).toBe(false);
  });

  it("treats static permission ceilings as ceilings only and honors live revocations immediately", async () => {
    expect(
      resolveEffectiveLivePermissions(["daemon.read", "workspace.read"], ["daemon.read"]),
    ).toEqual(["daemon.read"]);
    // Live revocation removes daemon.read even though ceiling still includes it.
    expect(resolveEffectiveLivePermissions(["workspace.read"], ["daemon.read"])).toEqual([]);

    let liveAllowed = true;
    const inspector = new TrafficInspector({
      classifier: () => "Intercept",
    });
    const intercepted = vi.fn(async () => ({ status: "ok" as const }));
    inspector.registerInterceptor({ id: "live-auth-stub", intercept: intercepted });

    const { sink, errors } = makeReplySink();
    const ctxFactory = (requestId: string) =>
      makeContext({
        requestId,
        checkLiveAuthorization: () =>
          liveAllowed
            ? { allowed: true }
            : { allowed: false, code: "access_denied", reason: "Revoked live" },
      });

    const first = await inspector.dispatch({
      context: ctxFactory("req-1"),
      message: makePingMessage("req-1"),
      forward: async () => {},
      reply: sink,
    });
    expect(first.status).toBe("ok");
    expect(intercepted).toHaveBeenCalledTimes(1);

    // Revoke live permission: next dispatch is immediately denied with zero cached bypass.
    liveAllowed = false;
    const second = await inspector.dispatch({
      context: ctxFactory("req-2"),
      message: makePingMessage("req-2"),
      forward: async () => {},
      reply: sink,
    });
    expect(second.status).toBe("error");
    expect(second.errorCode).toBe("access_denied");
    expect(intercepted).toHaveBeenCalledTimes(1);
    expect(errors[0]?.code).toBe("access_denied");
  });

  it("bounds ring and observer queue at 1024, counts drops under backpressure, and never stalls control/cancel", async () => {
    const inspector = new TrafficInspector();
    const delivered: TrafficObservation[] = [];
    inspector.subscribe((entry) => delivered.push(entry));
    inspector.setObserverDrainPaused(true);

    const totalRequests = DEFAULT_TRAFFIC_OBSERVER_QUEUE_CAPACITY + 25;
    const { sink } = makeReplySink();
    for (let i = 0; i < totalRequests; i += 1) {
      const method = i >= DEFAULT_TRAFFIC_OBSERVER_QUEUE_CAPACITY ? "cancel_agent_request" : "ping";
      const outcome = await inspector.dispatch({
        context: makeContext({ requestId: `req-${i}`, method }),
        message: makePingMessage(`req-${i}`),
        forward: async () => {},
        reply: sink,
      });
      // Control/cancel requests always execute cleanly without stalling or failing.
      expect(outcome.status).toBe("ok");
    }

    const stats = inspector.getStats();
    expect(stats.totalObserved).toBe(totalRequests);
    expect(stats.ringCapacity).toBe(DEFAULT_TRAFFIC_RING_CAPACITY);
    expect(stats.ringSize).toBe(DEFAULT_TRAFFIC_RING_CAPACITY);
    expect(stats.observerQueueCapacity).toBe(DEFAULT_TRAFFIC_OBSERVER_QUEUE_CAPACITY);
    expect(stats.observerQueueSize).toBe(DEFAULT_TRAFFIC_OBSERVER_QUEUE_CAPACITY);
    expect(stats.droppedCount).toBe(25);

    inspector.setObserverDrainPaused(false);
    inspector.drainObserverQueue();
    expect(delivered).toHaveLength(DEFAULT_TRAFFIC_OBSERVER_QUEUE_CAPACITY);
    expect(inspector.getStats().observerQueueSize).toBe(0);
    expect(inspector.getStats().droppedCount).toBe(25);
  });

  it("emits strictly metadata-only records with zero bodies, prompts, tokens, or secrets", async () => {
    const inspector = new TrafficInspector();
    const secretToken = "sk-live-SUPER_SECRET_TOKEN_99999";
    const secretPrompt = "PRIVATE PROMPT CONTAINING PASSWORD=hunter2";
    const { sink } = makeReplySink();

    await expect(
      inspector.dispatch({
        context: makeContext({
          requestId: "req-secret",
          method: "send_agent_message_request",
          payloadBytes: 512,
        }),
        message: {
          type: "send_agent_message_request",
          requestId: "req-secret",
          agentId: "agent-1",
          prompt: `${secretPrompt} ${secretToken}`,
        } as unknown as SessionInboundMessage,
        forward: async () => {
          const err = Object.assign(new Error(`Boom ${secretToken}`), {
            code: `Bearer ${secretToken}`,
          });
          throw err;
        },
        reply: sink,
      }),
    ).rejects.toThrow();

    expect(sanitizeErrorCode(`Bearer ${secretToken}`)).toBe("error");
    const serializedStats = JSON.stringify(inspector.getStats());
    const serializedRecent = JSON.stringify(inspector.getRecent());
    expect(serializedStats).not.toContain(secretToken);
    expect(serializedStats).not.toContain(secretPrompt);
    expect(serializedRecent).not.toContain(secretToken);
    expect(serializedRecent).not.toContain(secretPrompt);
    expect(inspector.getRecent().entries[0]?.errorCode).toBe("error");
  });

  it("installs zero polling timers when idle", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const inspector = new TrafficInspector();
      expect(inspector.getStats().totalObserved).toBe(0);
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(setTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  });
});
