import postgres from "postgres";
import { latestMigration } from "./migrate.ts";
import { temporaryError, thinkingText, type Audit, type ChannelObservation, type ChannelScope, type ChatMessage, type JournalEntry, type Turn } from "../types.ts";

export type InstallationAction = "install" | "uninstall";

type Sql = postgres.Sql | postgres.TransactionSql;
type Json = Parameters<postgres.Sql["json"]>[0];
type ScopeRow = {
  guild_id: string; channel_id: string; adult: boolean; epoch: number;
  observed_at: Date; history_after: Date | null;
};
type TurnRow = ScopeRow & {
  id: string; trigger: Turn["trigger"]; state: Turn["state"]; snapshot: ChatMessage;
  reply: string | null; send_started_at: Date | null; send_attempts: number;
  thinking_id: string | null; thinking_started_at: Date | null;
};

function scope(row: ScopeRow): ChannelScope {
  return {
    guildId: row.guild_id, channelId: row.channel_id, adult: row.adult, epoch: row.epoch,
    observedAt: row.observed_at.toISOString(), historyAfter: row.history_after?.toISOString() ?? null,
  };
}

function turn(row: TurnRow): Turn {
  return {
    id: row.id, scope: scope(row), message: row.snapshot, trigger: row.trigger,
    state: row.state, reply: row.reply, sendStartedAt: row.send_started_at?.toISOString() ?? null,
    thinkingId: row.thinking_id, thinkingStartedAt: row.thinking_started_at?.toISOString() ?? null,
    sendAttempts: row.send_attempts,
  };
}

async function observe(sql: Sql, channel: ChannelObservation, boundary = channel.observedAt) {
  const [row] = await sql<ScopeRow[]>`
    INSERT INTO channels (id, guild_id, adult, observed_at)
    VALUES (${channel.channelId}, ${channel.guildId}, ${channel.adult}, ${channel.observedAt})
    ON CONFLICT (id) DO UPDATE SET
      epoch = channels.epoch + (channels.adult <> excluded.adult AND
        excluded.observed_at >= channels.observed_at)::integer,
      history_after = CASE WHEN channels.adult <> excluded.adult AND
        excluded.observed_at >= channels.observed_at THEN ${boundary}::timestamptz
        ELSE channels.history_after END,
      adult = CASE WHEN excluded.observed_at >= channels.observed_at THEN excluded.adult ELSE channels.adult END,
      observed_at = greatest(channels.observed_at, excluded.observed_at)
    RETURNING id AS channel_id, guild_id, adult, epoch, observed_at, history_after
  `;
  return scope(row);
}

async function addMessage(sql: Sql, channel: ChannelScope, message: ChatMessage) {
  await sql`
    INSERT INTO messages (id, channel_id, epoch, author_id, snapshot)
    VALUES (${message.id}, ${channel.channelId}, ${channel.epoch},
            ${message.authorId}, ${sql.json(message as unknown as Json)})
    ON CONFLICT (id) DO NOTHING
  `;
}

async function addAudit(sql: Sql, id: string, turnId: string, event: Audit) {
  await sql`INSERT INTO audit_events (id, turn_id, stage, outcome, data)
    VALUES (${id}, ${turnId}, ${event.stage}, ${event.outcome},
      ${sql.json((event.data ?? {}) as Json)})`;
}

export class PostgresStore {
  readonly sql: postgres.Sql;

  constructor(url: string) {
    this.sql = postgres(url, { max: 5, connect_timeout: 5, idle_timeout: 30 });
  }

  async verify() {
    const rows = await this.sql`SELECT version FROM bot_migrations WHERE version = ${latestMigration}`;
    if (rows.length !== 1) throw new Error("Run the latest database migrations");
  }

  async installed() {
    const rows = await this.sql<{ id: string }[]>`SELECT id FROM channels WHERE installed_at IS NOT NULL`;
    return new Set(rows.map((row) => row.id));
  }

  async usageTotals(model: string) {
    const [totals] = await this.sql<{
      responses: number; matched: number; uncached: number; cached: number; output: number;
    }[]>`
      WITH responses AS (
        SELECT stage <> 'embedding' AND lower(data->>'model') = lower(${model}) AS same_model,
          data #>> '{usage,prompt_tokens}' AS input,
          COALESCE(data #>> '{usage,prompt_tokens_details,cached_tokens}', '0') AS cached,
          data #>> '{usage,completion_tokens}' AS output
        FROM audit_events
        WHERE outcome = 'received'
          AND stage IN ('decide', 'filter_input', 'filter_output', 'draft', 'search_gate', 'answer', 'embedding')
      ), tokens AS (
        SELECT same_model,
          CASE WHEN input ~ '^[0-9]{1,18}$' THEN input::bigint END AS input,
          CASE WHEN cached ~ '^[0-9]{1,18}$' THEN cached::bigint END AS cached,
          CASE WHEN output ~ '^[0-9]{1,18}$' THEN output::bigint END AS output
        FROM responses
      ), metered AS (
        SELECT *, same_model AND cached <= input AND output IS NOT NULL AS matched FROM tokens
      )
      SELECT count(*)::float8 AS responses,
        (count(*) FILTER (WHERE matched))::float8 AS matched,
        COALESCE(sum(input - cached) FILTER (WHERE matched), 0)::float8 AS uncached,
        COALESCE(sum(cached) FILTER (WHERE matched), 0)::float8 AS cached,
        COALESCE(sum(output) FILTER (WHERE matched), 0)::float8 AS output
      FROM metered
    `;
    return totals;
  }

  async changeInstallation(
    channel: ChannelObservation,
    action: InstallationAction,
    interaction: { id: string; userId: string; occurredAt: string },
  ) {
    return this.sql.begin(async (tx) => {
      await observe(tx, channel);
      const event = await tx`
        INSERT INTO channel_installation_events (interaction_id, guild_id, channel_id, actor_id, action, occurred_at)
        VALUES (${interaction.id}, ${channel.guildId}, ${channel.channelId}, ${interaction.userId},
          ${action}, ${interaction.occurredAt})
        ON CONFLICT DO NOTHING RETURNING interaction_id`;
      if (!event.length) {
        const [existing] = await tx<{ enabled: boolean }[]>`
          SELECT installed_at IS NOT NULL AS enabled FROM channels WHERE id = ${channel.channelId}`;
        return { changed: false, enabled: existing.enabled };
      }
      const enabled = action === "install";
      const rows = await tx`UPDATE channels
        SET installed_at = ${enabled ? interaction.occurredAt : null},
            installed_by = ${enabled ? interaction.userId : null}
        WHERE id = ${channel.channelId} AND (installed_at IS NOT NULL) <> ${enabled} RETURNING id`;
      const changed = rows.length === 1;
      if (changed) {
        await tx`UPDATE channel_installation_events SET changed = true WHERE interaction_id = ${interaction.id}`;
      }
      return { changed, enabled };
    });
  }

  async apply(id: string, entry: JournalEntry) {
    await this.sql.begin(async (tx) => {
      const receipt = await tx`INSERT INTO journal_receipts VALUES (${id})
        ON CONFLICT DO NOTHING RETURNING id`;
      if (!receipt.length) return;
      if (entry.kind === "channel") {
        await observe(tx, entry.channel);
        return;
      }
      if (entry.kind === "incoming") {
        // A duplicate Gateway event must not update the channel epoch.
        const seen = await tx`SELECT id FROM turns WHERE id = ${entry.messageId}`;
        if (seen.length) return;
        const channel = await observe(tx, entry.channel, entry.message?.createdAt);
        const stale = channel.adult !== entry.channel.adult ||
          (entry.message && channel.historyAfter && entry.message.createdAt < channel.historyAfter);
        const eligible = Boolean(entry.trigger && entry.message && !stale);
        if (entry.message) {
          // Retain the input even when its obsolete age scope prevents processing.
          await addMessage(tx, stale ? { ...channel, epoch: -1 } : channel, entry.message);
        }
        const rows = await tx`
          INSERT INTO turns (id, channel_id, epoch, adult, trigger, state)
          VALUES (${entry.messageId}, ${channel.channelId}, ${channel.epoch},
                  ${channel.adult}, ${entry.trigger ?? null}, ${eligible ? "queued" : "skipped"})
          ON CONFLICT DO NOTHING RETURNING id
        `;
        if (!rows.length) return;
        await addAudit(tx, id, entry.messageId, {
          stage: "trigger", outcome: eligible ? entry.trigger! : "skipped",
          data: { stale: Boolean(stale), referenceLookupFailed: entry.referenceLookupFailed ?? false },
        });
        return;
      }
      if (entry.kind === "audit") {
        await addAudit(tx, id, entry.turnId, entry.event);
        return;
      }
      if (entry.kind === "thinking") {
        if (entry.outcome === "started") {
          await tx`UPDATE turns SET thinking_started_at = now() WHERE id = ${entry.turnId}`;
        } else if (entry.outcome === "posted") {
          await tx`UPDATE turns SET thinking_id = ${entry.messageId} WHERE id = ${entry.turnId}`;
        } else if (entry.outcome === "rejected") {
          await tx`UPDATE turns SET thinking_started_at = NULL WHERE id = ${entry.turnId}`;
        }
        await addAudit(tx, id, entry.turnId, {
          stage: "thinking", outcome: entry.outcome,
          data: entry.outcome === "posted" ? { messageId: entry.messageId, text: thinkingText } : undefined,
        });
        return;
      }
      if (entry.kind === "finish") {
        await tx`UPDATE turns SET state = CASE WHEN ${entry.reply != null} OR thinking_started_at IS NOT NULL
          THEN 'ready' ELSE ${entry.outcome} END,
          reply = ${entry.reply ?? null} WHERE id = ${entry.turnId} AND state = 'processing'`;
        await addAudit(tx, id, entry.turnId, {
          stage: "turn", outcome: entry.outcome, data: { reply: entry.reply, detail: entry.data },
        });
        return;
      }
      if (entry.message) {
        const [row] = await tx<ScopeRow[]>`
          SELECT t.channel_id, t.epoch, t.adult, c.guild_id, c.observed_at, c.history_after
          FROM turns t JOIN channels c ON c.id = t.channel_id WHERE t.id = ${entry.turnId}`;
        await addMessage(tx, scope(row), entry.message);
      }
      await tx`UPDATE turns SET state = ${entry.outcome}, response_id = ${entry.message?.id ?? null}
        WHERE id = ${entry.turnId} AND state IN ('ready', 'sending')`;
      await addAudit(tx, id, entry.turnId, { stage: "delivery", outcome: entry.outcome,
        data: { responseId: entry.message?.id, detail: entry.data } });
    });
  }

  async recoverProcessing() {
    await this.sql.begin(async (tx) => {
      const rows = await tx<{ id: string }[]>`UPDATE turns
        SET state = CASE WHEN trigger = 'installed' AND thinking_started_at IS NULL
                         THEN 'interrupted' ELSE 'ready' END,
            reply = CASE WHEN trigger = 'installed' AND thinking_started_at IS NULL
                         THEN NULL ELSE ${temporaryError} END
        WHERE state = 'processing' RETURNING id`;
      for (const row of rows) {
        await addAudit(tx, crypto.randomUUID(), row.id, {
          stage: "turn", outcome: "interrupted", data: { reason: "process_restarted" },
        });
      }
    });
  }

  async next(): Promise<Turn | undefined> {
    return this.sql.begin(async (tx) => {
      const [pending] = await tx<{ id: string; state: string }[]>`SELECT id, state FROM turns
        WHERE state IN ('queued', 'ready', 'sending')
        ORDER BY id::numeric FOR UPDATE SKIP LOCKED LIMIT 1`;
      if (!pending) return undefined;
      if (pending.state === "queued") {
        await tx`UPDATE turns SET state = 'processing' WHERE id = ${pending.id}`;
        await addAudit(tx, crypto.randomUUID(), pending.id, { stage: "turn", outcome: "started" });
      }
      const [row] = await tx<TurnRow[]>`
        SELECT t.*, c.guild_id, c.observed_at, c.history_after, m.snapshot
        FROM turns t JOIN channels c ON c.id = t.channel_id
        JOIN messages m ON m.id = t.id WHERE t.id = ${pending.id}`;
      return turn(row);
    });
  }

  async channelMatches(channel: ChannelScope, automaticMessageTime?: string) {
    const [row] = await this.sql<{ matches: boolean }[]>`SELECT
      (guild_id = ${channel.guildId} AND adult = ${channel.adult} AND epoch = ${channel.epoch}
        AND (${automaticMessageTime ?? null}::timestamptz IS NULL
          OR installed_at <= ${automaticMessageTime ?? null}::timestamptz)) AS matches
      FROM channels WHERE id = ${channel.channelId}`;
    return row?.matches === true;
  }

  async startSending(id: string) {
    const [row] = await this.sql<{ send_started_at: Date; send_attempts: number }[]>`
      UPDATE turns SET state = 'sending', send_started_at = COALESCE(send_started_at, now()),
        send_attempts = send_attempts + 1 WHERE id = ${id} AND state IN ('ready', 'sending')
      RETURNING send_started_at, send_attempts`;
    return { startedAt: row.send_started_at.toISOString(), attempts: row.send_attempts };
  }

  async recent(current: Turn): Promise<ChatMessage[]> {
    const rows = await this.sql<{ snapshot: ChatMessage }[]>`
      SELECT snapshot FROM messages WHERE channel_id = ${current.scope.channelId}
        AND epoch = ${current.scope.epoch} AND id::numeric < ${current.id}::numeric
      ORDER BY id::numeric DESC LIMIT 20`;
    return rows.map((row) => row.snapshot);
  }

  async saveContext(current: Turn, messages: ChatMessage[]) {
    await this.sql.begin(async (tx) => {
      for (const message of messages) await addMessage(tx, current.scope, message);
    });
  }

  async saveOcr(id: string, text: string) {
    await this.sql`UPDATE messages SET snapshot = snapshot || jsonb_build_object('ocr', ${text}::text)
      WHERE id = ${id}`;
  }

  async missingVectors(key: string, ids: string[]) {
    const rows = await this.sql<{ message_id: string }[]>`SELECT message_id FROM message_embeddings
      WHERE model_key = ${key} AND message_id = ANY(${ids}::text[])`;
    const known = new Set(rows.map((row) => row.message_id));
    return ids.filter((id) => !known.has(id));
  }

  async saveVectors(key: string, values: { id: string; vector: number[] }[]) {
    await this.sql.begin(async (tx) => {
      for (const { id, vector } of values) {
        await tx`INSERT INTO message_embeddings (message_id, model_key, embedding)
          VALUES (${id}, ${key}, ${JSON.stringify(vector)}::vector)
          ON CONFLICT (message_id, model_key) DO UPDATE SET embedding = excluded.embedding`;
      }
    });
  }

  async search(current: Turn, key: string, query: number[], olderThan: string, excluded: string[]) {
    const rows = await this.sql<{ snapshot: ChatMessage }[]>`
      WITH candidates AS MATERIALIZED (
        SELECT m.snapshot, e.embedding, m.id FROM message_embeddings e JOIN messages m ON m.id = e.message_id
        WHERE m.channel_id = ${current.scope.channelId} AND m.epoch = ${current.scope.epoch}
          AND m.id::numeric < ${olderThan}::numeric AND NOT (m.id = ANY(${excluded}::text[]))
          AND e.model_key = ${key} AND vector_dims(e.embedding) = ${query.length}
      )
      SELECT snapshot FROM candidates ORDER BY embedding <=> ${JSON.stringify(query)}::vector,
        id::numeric DESC LIMIT 5`;
    return rows.map((row) => row.snapshot);
  }

  close() { return this.sql.end({ timeout: 5 }); }
}
