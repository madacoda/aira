import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { safeRecordAudit } from "@/lib/audit/service";
import { runChatTurn } from "@/lib/ai/chat-service";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ChatRequestSchema = z.object({
  session_id: z.string().uuid().optional(),
  timezone: z.string().optional(),
  messages: z
    .array(
      z
        .object({
          role: z.enum(["user", "assistant"]),
          content: z
            .string()
            .trim()
            .min(1)
            .refine((text) => !text.includes("\0"), "Message contains an unsupported character."),
        })
        // The client resends our own replies as history, bounded to protect server memory.
        .refine(
          (m) => (m.role === "assistant" ? m.content.length <= 16_000 : m.content.length <= 4000),
          "Message is too long (max 4000 user chars / 16000 assistant chars).",
        ),
    )
    .min(1)
    .max(40, "Conversation history exceeds 40 messages."),
});

export async function GET(req: NextRequest) {
  return withApiAudit(req, { routeName: "/api/chat" }, async () => {
    const env = getEnv();
    const { repo } = getContainer();
    const sessionId = req.nextUrl.searchParams.get("session_id");

    if (!sessionId) {
      const sessions = await repo.listRecentChatSessions(env.DEFAULT_USER_ID, 10);
      return NextResponse.json({ sessions });
    }

    if (!UUID_RE.test(sessionId)) {
      return NextResponse.json({ error: "Invalid session ID." }, { status: 400 });
    }

    const messages = await repo.getChatSessionMessages(env.DEFAULT_USER_ID, sessionId);
    if (!messages) {
      return NextResponse.json({ error: "Chat session not found." }, { status: 404 });
    }

    return NextResponse.json({
      session_id: sessionId,
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        tool_invocations: Array.isArray(m.tool_calls) ? m.tool_calls : [],
        created_at: m.created_at,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return withApiAudit(req, { routeName: "/api/chat" }, async (ctx) => {
    const raw = await req.json().catch(() => null);
    const parsed = ChatRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues.map((i) => i.message).join("; ") }, { status: 400 });
    }

    const env = getEnv();
    const { repo, queries, embedder, clock, auditLogs } = getContainer();

    try {
      const firstUser = parsed.data.messages.find((m) => m.role === "user")?.content ?? "Food Receipt Chat";
      const lastUser = [...parsed.data.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      const sessionId = await repo.ensureChatSession(
        env.DEFAULT_USER_ID,
        parsed.data.session_id,
        firstUser,
        ctx.actor.id,
      );

      await repo.saveChatMessage(sessionId, "user", lastUser);

      const turn = await runChatTurn({
        messages: parsed.data.messages,
        timezone: parsed.data.timezone ?? env.DEFAULT_TIMEZONE,
        deps: {
          queries,
          embedder,
          clock,
          userId: env.DEFAULT_USER_ID,
          defaultTimezone: parsed.data.timezone ?? env.DEFAULT_TIMEZONE,
          maxCosineDistance: env.HYBRID_MAX_COSINE_DIST,
        },
        env,
      });

      await repo.saveChatMessage(sessionId, "assistant", turn.text, turn.toolInvocations);

      await safeRecordAudit(auditLogs, {
        request_id: ctx.requestId,
        actor_id: ctx.actor.id,
        actor_email: ctx.actor.email,
        actor_name: ctx.actor.name,
        action: "chat.message_sent",
        resource_type: "chat_session",
        resource_id: sessionId,
        http_method: "POST",
        http_path: "/api/chat",
        status_code: 200,
        client_ip: ctx.clientIp,
        user_agent: ctx.userAgent,
        after_json: {
          mode: turn.mode,
          provider: turn.provider,
          prompt_chars: lastUser.length,
          tools: turn.toolInvocations.map((t) => t.toolName),
        },
      });

      return NextResponse.json({
        session_id: sessionId,
        mode: turn.mode,
        provider: turn.provider,
        text: turn.text,
        tool_invocations: turn.toolInvocations,
      });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "AI chat request failed." },
        { status: 503 },
      );
    }
  });
}
