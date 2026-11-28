import type { ChatMessage } from "./types.ts";

export const PUBLIC_ENDPOINTS = ["rag-chat", "search-knowledge", "list-documents"] as const;
export const PROTECTED_ENDPOINTS = ["ingest-chunks", "cleanup-documents"] as const;

export const DEFAULT_ALLOWED_MODELS = [
  "google/gemini-2.5-flash",
  "google/gemini-2.5-pro",
];

export const MAX_RAG_QUERY_CHARS = 4_000;
export const MAX_CHAT_MESSAGES = 24;
export const MAX_MESSAGE_CHARS = 12_000;

export function parseModelAllowlist(rawValue: string | null | undefined) {
  const configured = String(rawValue ?? "")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  return configured.length ? configured : DEFAULT_ALLOWED_MODELS;
}

export function isAllowedModel(model: string, allowlist: string[]) {
  return allowlist.includes(model);
}

export function clampNumber(value: unknown, fallback: number, min: number, max: number) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(number, min), max);
}

export function normalizeChatMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(-MAX_CHAT_MESSAGES)
    .map((message) => {
      const role = String(message?.role ?? "");
      const content = String(message?.content ?? "").slice(0, MAX_MESSAGE_CHARS);
      if (role !== "system" && role !== "user" && role !== "assistant") return null;
      if (!content.trim()) return null;
      return { role, content } satisfies ChatMessage;
    })
    .filter(Boolean) as ChatMessage[];
}

export function readOpenRouterApiKey(req: Request, body: Record<string, unknown>) {
  return String(req.headers.get("x-openrouter-api-key") ?? body.openrouterApiKey ?? "").trim();
}

export function validateRagChatInput({
  openrouterApiKey,
  model,
  messages,
  userMessage,
  pipelineMode,
  allowedModels,
}: {
  openrouterApiKey: string;
  model: string;
  messages: ChatMessage[];
  userMessage: string;
  pipelineMode: string;
  allowedModels: string[];
}) {
  if (!openrouterApiKey) return "Missing OpenRouter API key";
  if (!model) return "Missing model";
  if (!isAllowedModel(model, allowedModels)) {
    return `Model is not allowed. Allowed models: ${allowedModels.join(", ")}`;
  }
  if (pipelineMode !== "rag" && pipelineMode !== "agent") {
    return "Invalid pipeline mode";
  }
  if (!messages.length || !userMessage) return "Missing chat messages";
  if (userMessage.length > MAX_RAG_QUERY_CHARS) {
    return `Query is too long. Maximum length is ${MAX_RAG_QUERY_CHARS} characters`;
  }
  return null;
}
