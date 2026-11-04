import {
  ChannelType, DiscordAPIError, MessageFlags, MessageType, PermissionFlagsBits, RateLimitError,
  type Client, type Message, type TextChannel,
} from "discord.js";
import type { ChannelObservation, ChannelScope, ChatMessage, Trigger } from "../types.ts";

export function observeChannel(channel: TextChannel): ChannelObservation {
  return {
    guildId: channel.guildId,
    channelId: channel.id,
    adult: channel.nsfw,
    observedAt: new Date().toISOString(),
  };
}

function regularMessage(message: Message) {
  return !message.webhookId && (message.type === MessageType.Default || message.type === MessageType.Reply);
}

export function humanTextMessage(message: Message) {
  return message.channel.type === ChannelType.GuildText && regularMessage(message) && !message.author.bot;
}

export function snapshot(message: Message, role: ChatMessage["role"]): ChatMessage {
  return {
    id: message.id,
    authorId: message.author.id,
    author: message.member?.displayName ?? message.author.displayName,
    role,
    text: message.content,
    createdAt: message.createdAt.toISOString(),
    referenceId: message.reference?.messageId ?? null,
    attachments: message.attachments.map((attachment) => ({
      id: attachment.id, filename: attachment.name, url: attachment.url,
      contentType: attachment.contentType ?? null, bytes: attachment.size,
      width: attachment.width, height: attachment.height,
    })),
  };
}

export async function messageTrigger(
  message: Message,
  botId: string,
  installed: boolean,
): Promise<{ trigger?: Trigger; referenceLookupFailed?: boolean }> {
  if (message.content.includes(`<@${botId}>`) || message.content.includes(`<@!${botId}>`)) {
    // A raw mention inside a code block does not necessarily ping the bot.
    if (message.mentions.users.has(botId)) return { trigger: "mention" };
  }
  if (message.type === MessageType.Reply && message.reference?.messageId &&
      message.reference.channelId === message.channelId) {
    try {
      const author = message.mentions.repliedUser ?? (await message.fetchReference()).author;
      if (author.id === botId) return { trigger: "reply" };
    } catch {
      return { trigger: installed ? "installed" : undefined, referenceLookupFailed: true };
    }
  }
  return { trigger: installed ? "installed" : undefined };
}

export class DiscordGateway {
  constructor(private readonly client: Client<true>) {}

  get botId() { return this.client.user.id; }

  async inspect(scope: ChannelScope) {
    const channel = await this.client.channels.fetch(scope.channelId, { force: true });
    if (channel?.type !== ChannelType.GuildText || channel.guildId !== scope.guildId ||
        !channel.permissionsFor(this.client.user)?.has(PermissionFlagsBits.ViewChannel)) {
      return undefined;
    }
    return observeChannel(channel);
  }

  async history(channelId: string, before: string, limit: number) {
    const channel = await this.client.channels.fetch(channelId);
    if (channel?.type !== ChannelType.GuildText) return [];
    const history = await channel.messages.fetch({ before, limit, cache: false });
    return history.filter((message) => regularMessage(message) &&
      (!message.author.bot || message.author.id === this.botId)).map((message) =>
      snapshot(message, message.author.id === this.botId ? "assistant" : "user"));
  }

  async send(channelId: string, referenceId: string, content: string) {
    const channel = await this.client.channels.fetch(channelId);
    if (channel?.type !== ChannelType.GuildText) throw new DeliveryRejected();
    try {
      const message = await channel.send({
        content, nonce: referenceId, enforceNonce: true,
        reply: { messageReference: referenceId, failIfNotExists: true },
        allowedMentions: { parse: [], repliedUser: false },
        flags: MessageFlags.SuppressEmbeds,
      });
      return snapshot(message, "assistant");
    } catch (error) {
      if (error instanceof RateLimitError) throw new DeliveryRejected("rate_limited");
      if (error instanceof DiscordAPIError && error.status >= 400 && error.status < 500 &&
          error.status !== 429) {
        throw new DeliveryRejected(String(error.code));
      }
      throw error;
    }
  }
}

export class DeliveryRejected extends Error {}
