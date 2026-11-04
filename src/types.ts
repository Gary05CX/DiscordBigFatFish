export interface ChannelObservation {
  guildId: string;
  channelId: string;
  adult: boolean;
  observedAt: string;
}

export interface ChannelScope extends ChannelObservation {
  epoch: number;
  historyAfter: string | null;
}

export interface Attachment {
  id: string;
  filename: string;
  url: string;
  contentType: string | null;
  bytes: number;
  width: number | null;
  height: number | null;
}

export interface ChatMessage {
  id: string;
  authorId: string;
  author: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  referenceId: string | null;
  attachments: Attachment[];
  ocr?: string;
}

export type Trigger = "mention" | "reply" | "installed";

export interface Turn {
  id: string;
  scope: ChannelScope;
  message: ChatMessage;
  trigger: Trigger;
  state: "processing" | "ready" | "sending";
  reply: string | null;
  thinkingId: string | null;
  thinkingStartedAt: string | null;
  sendStartedAt: string | null;
  sendAttempts: number;
}

export interface Audit {
  stage: string;
  outcome: string;
  data?: unknown;
}

export type DeliveryOutcome = "sent" | "delivery_failed" | "delivery_unknown";

export type JournalEntry =
  | { kind: "channel"; channel: ChannelObservation }
  | {
      kind: "incoming";
      channel: ChannelObservation;
      messageId: string;
      message?: ChatMessage;
      trigger?: Trigger;
      installedAtReceipt?: boolean;
      referenceLookupFailed?: boolean;
    }
  | { kind: "audit"; turnId: string; event: Audit }
  | { kind: "thinking"; turnId: string; outcome: "started" | "rejected" | "uncertain" }
  | { kind: "thinking"; turnId: string; outcome: "posted"; messageId: string }
  | {
      kind: "finish";
      turnId: string;
      outcome: "skipped" | "answered" | "refused" | "failed" | "interrupted";
      reply?: string;
      data?: unknown;
    }
  | {
      kind: "delivery";
      turnId: string;
      outcome: DeliveryOutcome;
      message?: ChatMessage;
      data?: unknown;
    };

export const temporaryError = "聊天暫時無法使用，請稍後再試。";
export const thinkingText = "Thinking";
