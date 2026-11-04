import { ModelError, type RecordAudit } from "../ai/model.ts";
import type { Conversation } from "../ai/conversation.ts";
import type { PostgresStore } from "../db/store.ts";
import { JournalError, type Journal } from "../logging/journal.ts";
import { temporaryError, type Turn } from "../types.ts";
import type { ConversationContext } from "./context.ts";
import { DeliveryRejected, type DiscordGateway } from "./gateway.ts";

const nonceWindowMs = 60_000;
const maxSendAttempts = 2;

class ScopeChanged extends Error {}

export class ChatWorker {
  constructor(
    private readonly store: Pick<PostgresStore, "next" | "startSending" | "channelMatches">,
    private readonly journal: Pick<Journal, "commit">,
    private readonly discord: Pick<DiscordGateway, "inspect" | "send">,
    private readonly context: Pick<ConversationContext, "build">,
    private readonly conversation: Pick<Conversation, "run">,
  ) {}

  async tick() {
    const turn = await this.store.next();
    if (!turn) return;
    if (turn.state === "processing") await this.generate(turn);
    else await this.deliver(turn);
  }

  private audit(turnId: string): RecordAudit {
    return (event) => this.journal.commit({ kind: "audit", turnId, event });
  }

  private async currentScope(turn: Turn) {
    const automaticMessageTime = turn.trigger === "installed" ? turn.message.createdAt : undefined;
    if (!(await this.store.channelMatches(turn.scope, automaticMessageTime))) return false;
    const observed = await this.discord.inspect(turn.scope);
    if (!observed) return false;
    if (observed.adult !== turn.scope.adult) {
      await this.journal.commit({ kind: "channel", channel: observed });
      return false;
    }
    return this.store.channelMatches(turn.scope, automaticMessageTime);
  }

  private async generate(turn: Turn) {
    const audit = this.audit(turn.id);
    const requireCurrentScope = async () => {
      await audit({ stage: "channel_scope", outcome: "started" });
      if (!(await this.currentScope(turn))) throw new ScopeChanged();
      await audit({ stage: "channel_scope", outcome: "confirmed" });
    };
    let result: Awaited<ReturnType<Conversation["run"]>>;
    try {
      await requireCurrentScope();
      const context = await this.context.build(turn, audit);
      result = await this.conversation.run(turn, context, audit, requireCurrentScope);
    } catch (error) {
      if (error instanceof JournalError) throw error;
      await this.journal.commit({
        kind: "finish", turnId: turn.id, outcome: "failed",
        reply: turn.trigger === "installed" || error instanceof ScopeChanged ? undefined : temporaryError,
        data: { reason: error instanceof ScopeChanged ? "scope_or_installation_changed" :
          error instanceof ModelError ? error.message : "context_or_platform_failure" },
      });
      return;
    }
    await this.journal.commit({ kind: "finish", turnId: turn.id, ...result });
  }

  private async deliver(turn: Turn) {
    const audit = this.audit(turn.id);
    const uncertain = turn.state === "sending";
    const failure = uncertain ? "delivery_unknown" : "delivery_failed";
    const expired = (startedAt: string | null) => !!startedAt &&
      Date.now() - Date.parse(startedAt) >= nonceWindowMs;
    if (turn.sendAttempts >= maxSendAttempts || expired(turn.sendStartedAt)) {
      await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: failure,
        data: { reason: "nonce_retry_expired_or_exhausted" } });
      return;
    }
    if (!turn.reply) {
      await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: failure,
        data: { reason: "missing_reply" } });
      return;
    }
    const { attempts, startedAt } = await this.store.startSending(turn.id);
    await audit({ stage: "discord_send", outcome: "started", data: { nonce: turn.id, attempts } });
    let current = false;
    try {
      current = await this.currentScope(turn);
    } catch (error) {
      if (error instanceof JournalError) throw error;
      await audit({ stage: "delivery_scope", outcome: "failed" });
    }
    if (!current || expired(startedAt)) {
      await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: failure,
        data: { reason: "scope_or_nonce_changed_before_send" } });
      return;
    }
    let message;
    try {
      message = await this.discord.send(turn.scope.channelId, turn.id, turn.reply);
    } catch (error) {
      if (error instanceof DeliveryRejected) {
        await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: failure,
          data: { reason: "discord_rejected", code: error.message, attempts } });
      } else {
        await audit({ stage: "discord_send", outcome: "uncertain", data: { attempts } });
      }
      return;
    }
    await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: "sent", message });
  }
}
