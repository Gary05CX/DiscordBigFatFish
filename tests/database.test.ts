import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import type { z } from "zod";
import { Conversation, loadPrompts } from "../src/ai/conversation.ts";
import type { LanguageModel, Prompt, RecordAudit } from "../src/ai/model.ts";
import { migrate } from "../src/db/migrate.ts";
import { PostgresStore } from "../src/db/store.ts";
import { Journal } from "../src/logging/journal.ts";
import { ConversationContext } from "../src/discord/context.ts";
import { ChatWorker } from "../src/discord/worker.ts";
import { temporaryError, thinkingText, type ChannelObservation, type JournalEntry } from "../src/types.ts";
import { botId, initialScope, message, turn, userId } from "./fixtures.ts";

const testUrl = process.env.TEST_DATABASE_URL;

test.skipIf(!testUrl)("PostgreSQL migrations, scoped memory, recovery and journal replay", async () => {
  const admin = postgres(testUrl!, { max: 1, onnotice: () => {} });
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const url = new URL(testUrl!);
  url.searchParams.set("search_path", `${schema},public`);
  const store = new PostgresStore(url.href);
  const spool = await mkdtemp(join(tmpdir(), "fatfish-journal-"));
  try {
    await admin`CREATE SCHEMA ${admin(schema)}`;
    await store.sql`CREATE TABLE bot_migrations (version integer PRIMARY KEY)`;
    await store.sql.unsafe(await Bun.file(new URL("../src/db/migrations/001-initial.sql", import.meta.url)).text()).simple();
    await store.sql`INSERT INTO bot_migrations VALUES (1)`;
    const legacyChannelId = "333000000000000010";
    await store.sql`INSERT INTO channels (id, guild_id, adult, observed_at, installed_at, installed_by)
      VALUES (${legacyChannelId}, ${initialScope.guildId}, false, ${initialScope.observedAt},
        ${initialScope.observedAt}, ${userId})`;
    await expect(store.verify()).rejects.toThrow("Run the latest database migrations");
    await migrate(url.href);
    await migrate(url.href);
    await store.verify();
    const usageModel = "DeepSeek-V4.1-Flash";
    expect(await store.usageTotals(usageModel)).toEqual({ responses: 0, matched: 0, uncached: 0, cached: 0, output: 0 });

    const channel: ChannelObservation = initialScope;
    const occurredAt = channel.observedAt;
    const installId = "333000000000000003";
    const uninstallId = "333000000000000005";
    expect(await store.changeInstallation(channel, "install", { id: installId, userId, occurredAt }))
      .toEqual({ changed: true, enabled: true });
    expect(await store.changeInstallation(channel, "install", { id: "333000000000000004", userId: botId, occurredAt }))
      .toEqual({ changed: false, enabled: true });
    expect(await store.installed()).toEqual(new Set([channel.channelId, legacyChannelId]));
    expect(await store.channelMatches(initialScope, occurredAt)).toBe(true);

    expect(await store.changeInstallation(channel, "uninstall", { id: uninstallId, userId, occurredAt }))
      .toEqual({ changed: true, enabled: false });
    expect(await store.changeInstallation(channel, "uninstall", { id: "333000000000000006", userId, occurredAt }))
      .toEqual({ changed: false, enabled: false });
    expect(await store.channelMatches(initialScope)).toBe(true);
    expect(await store.channelMatches(initialScope, occurredAt)).toBe(false);

    const reinstalledAt = "2026-11-04T00:00:01.000Z";
    await store.changeInstallation(channel, "install", { id: "333000000000000007", userId, occurredAt: reinstalledAt });
    expect(await store.changeInstallation(channel, "uninstall", { id: uninstallId, userId, occurredAt }))
      .toEqual({ changed: false, enabled: true });
    expect(await store.channelMatches(initialScope, occurredAt)).toBe(false);
    expect(await store.channelMatches(initialScope, reinstalledAt)).toBe(true);
    const events = await store.sql`SELECT interaction_id, guild_id, channel_id, actor_id, action, occurred_at, changed
      FROM channel_installation_events ORDER BY interaction_id`;
    expect(events.map(({ action, changed }) => [action, changed])).toEqual([
      ["install", true], ["install", false], ["uninstall", true], ["uninstall", false], ["install", true], ["install", true],
    ]);
    expect(events[2]).toMatchObject({ guild_id: channel.guildId, channel_id: channel.channelId, actor_id: userId,
      interaction_id: uninstallId, occurred_at: new Date(occurredAt) });
    expect(events.at(-1)).toMatchObject({ interaction_id: `legacy:${legacyChannelId}`, occurred_at: new Date(occurredAt) });

    const prior = message("555000000000000001", "同一頻道的舊前文");
    const current = turn();
    const other = { ...channel, channelId: "333000000000000009" };
    const apply = (entry: JournalEntry) => store.apply(crypto.randomUUID(), entry);
    await apply({ kind: "incoming", channel: other, messageId: "555000000000000000" });
    expect(await store.next()).toBeUndefined();
    expect(await store.sql`SELECT * FROM messages`).toHaveLength(0);

    const entry = { kind: "incoming", channel, messageId: current.id, message: current.message, trigger: "mention" } as const;
    const offline = new Journal(spool, async () => { throw new Error("database offline"); });
    await offline.initialize();
    await offline.append(entry);
    await expect(offline.flush()).rejects.toThrow("database offline");
    const [saved] = await readdir(spool);
    const body = await readFile(join(spool, saved));
    const journal = new Journal(spool, (id, event) => store.apply(id, event));
    await journal.initialize();
    await journal.flush();
    // Simulate death after the database commit, before removing the spool file.
    await writeFile(join(spool, saved), body);
    const restarted = new Journal(spool, (id, event) => store.apply(id, event));
    await restarted.initialize();
    await restarted.flush();
    await apply(entry); // Discord may replay the same event under a different journal ID.
    expect(await store.sql`SELECT id FROM audit_events WHERE turn_id = ${current.id}`).toHaveLength(1);

    const claimed = await store.next();
    expect(claimed?.id).toBe(current.id);
    expect(claimed?.state).toBe("processing");
    expect(await store.next()).toBeUndefined();
    await store.saveContext(claimed!, [prior]);
    await store.saveContext({ ...claimed!, scope: { ...initialScope, ...other } }, [
      message("555000000000000003", "另一個頻道的內容"),
      message("444000000000000001", "另一個頻道的較舊內容"),
    ]);
    await store.saveOcr(prior.id, "OCR 前文");
    expect((await store.recent(claimed!)).map(({ id, ocr }) => [id, ocr])).toEqual([[prior.id, "OCR 前文"]]);
    await store.saveVectors("model", [
      { id: prior.id, vector: [1, 1] }, { id: "444000000000000001", vector: [1, 1] },
    ]);
    expect(await store.missingVectors("model", [prior.id, current.id])).toEqual([current.id]);
    expect((await store.search(claimed!, "model", [1, 1], current.id, [])).map(({ id }) => id))
      .toEqual([prior.id]);
    expect(await store.search(claimed!, "model", [1, 1, 1], current.id, [])).toEqual([]);

    const saveAudit = journal.commit({ kind: "audit", turnId: current.id,
      event: { stage: "answer", outcome: "received", data: { reasoning_content: "internal", source: "https://example.com" } } });
    await journal.written();
    await journal.flush();
    await saveAudit;

    await apply({ kind: "thinking", turnId: current.id, outcome: "started" });
    await apply({ kind: "thinking", turnId: current.id, outcome: "posted", messageId: "555000000000000004" });
    await store.recoverProcessing();
    const ready = await store.next();
    expect(ready?.state).toBe("ready");
    expect(ready?.reply).toBe(temporaryError);
    expect(ready?.thinkingId).toBe("555000000000000004");
    const first = await store.startSending(current.id);
    const sending = await store.next();
    expect(sending?.sendStartedAt).toBe(first.startedAt);
    expect(sending?.sendAttempts).toBe(1);
    const response = { ...message("555000000000000004", ready!.reply!),
      authorId: botId, role: "assistant" as const };
    await apply({ kind: "delivery", turnId: current.id, outcome: "sent", message: response });
    expect(await store.next()).toBeUndefined();
    const audit = await store.sql`SELECT stage, outcome, data FROM audit_events
      WHERE turn_id = ${current.id} ORDER BY sequence`;
    expect(audit.map(({ outcome }) => outcome)).toEqual([
      "mention", "started", "received", "started", "posted", "interrupted", "sent",
    ]);
    expect(audit[2].data).toEqual({ reasoning_content: "internal", source: "https://example.com" });

    const changed = { ...channel, adult: true, observedAt: "2026-11-04T00:00:05.000Z" };
    await apply({ kind: "channel", channel: changed });
    expect(await store.channelMatches(claimed!.scope)).toBe(false);
    const adultInput = { ...message("555000000000000005"), createdAt: changed.observedAt };
    await apply({ kind: "incoming", channel: changed, messageId: adultInput.id, message: adultInput, trigger: "reply" });
    const adult = await store.next();
    expect(adult?.scope.epoch).toBe(1);
    expect(adult?.scope.adult).toBe(true);
    expect(await store.recent(adult!)).toEqual([]);
    expect(await store.search(adult!, "model", [1, 1], adultInput.id, [])).toEqual([]);

    const newInput = message("555000000000000006", "上一個人說了什麼？");
    await apply({ kind: "incoming", channel: other, messageId: newInput.id, message: newInput, trigger: "mention" });
    const thinkingId = "555000000000000007";
    const cancelledThinkingId = "555000000000000009";
    const discarded: string[] = [];
    const discord = {
      botId,
      inspect: async () => other,
      history: async () => [],
      send: async (channelId: string, referenceId: string, text: string) => {
        expect(channelId).toBe(other.channelId);
        expect(referenceId).toBe(newInput.id);
        expect(text).toBe(thinkingText);
        return { ...message(thinkingId, text), authorId: botId, role: "assistant" as const };
      },
      edit: async (channelId: string, id: string, text: string) => {
        expect(channelId).toBe(other.channelId);
        expect(id).toBe(thinkingId);
        expect(text).toBe("上一位提到了另一個頻道的內容。");
        const [pending] = await store.sql`SELECT state FROM turns WHERE id = ${newInput.id}`;
        expect(pending.state).toBe("sending");
        return { ...message(id, text), authorId: botId, role: "assistant" as const };
      },
      findThinking: async () => undefined,
      discardThinking: async (_: string, id: string) => { discarded.push(id); return true; },
    };
    const fakeModel: LanguageModel = {
      async json<T>(stage: string, messages: Prompt, schema: z.ZodType<T>, audit: RecordAudit) {
        expect(stage).toBe("answer");
        expect(messages[1].content).toContain("另一個頻道的內容");
        expect(messages[1].content).not.toContain(prior.text);
        const [pending] = await store.sql`SELECT thinking_id FROM turns WHERE id = ${newInput.id}`;
        expect(pending.thinking_id).toBe(thinkingId);
        expect(await store.sql`SELECT id FROM messages WHERE id = ${thinkingId}`).toHaveLength(0);
        await audit({ stage, outcome: "started", data: { messages } });
        const output = { final_text: "上一位提到了另一個頻道的內容。[1]" };
        await audit({ stage, outcome: "received", data: { output, reasoning_content: "僅供稽核" } });
        return schema.parse(output);
      },
    };
    const worker = new ChatWorker(store, {
      async commit(event) {
        const committed = journal.commit(event);
        await journal.written();
        await journal.flush();
        await committed;
      },
    }, discord, new ConversationContext(store, discord, undefined, undefined),
    new Conversation(fakeModel, await loadPrompts()));
    await worker.tick();
    await worker.tick();
    const [sent] = await store.sql`SELECT state, response_id FROM turns WHERE id = ${newInput.id}`;
    expect(sent).toEqual({ state: "sent", response_id: "555000000000000007" });
    const [raw] = await store.sql`SELECT data FROM audit_events
      WHERE turn_id = ${newInput.id} AND stage = 'answer' AND outcome = 'received'`;
    expect(raw.data.reasoning_content).toBe("僅供稽核");

    await store.changeInstallation(other, "install", { id: "333000000000000008", userId, occurredAt });
    const automatic = message("555000000000000008", "待發的自動回覆");
    await apply({ kind: "incoming", channel: other, messageId: automatic.id, message: automatic, trigger: "installed" });
    expect((await store.next())?.id).toBe(automatic.id);
    await apply({ kind: "thinking", turnId: automatic.id, outcome: "started" });
    await apply({ kind: "thinking", turnId: automatic.id, outcome: "posted", messageId: cancelledThinkingId });
    await apply({ kind: "finish", turnId: automatic.id, outcome: "answered", reply: "已準備" });
    await store.changeInstallation(other, "uninstall", {
      id: "333000000000000009", userId, occurredAt: reinstalledAt,
    });
    await worker.tick();
    const [cancelled] = await store.sql`SELECT state, response_id FROM turns WHERE id = ${automatic.id}`;
    expect(cancelled).toEqual({ state: "delivery_failed", response_id: null });
    expect(discarded).toEqual([cancelledThinkingId]);

    const previousUsage = await store.usageTotals(usageModel);
    const usage = { prompt_tokens: 1100, prompt_tokens_details: { cached_tokens: 1000 },
      completion_tokens: 25, completion_tokens_details: { reasoning_tokens: 10 } };
    const recordUsage = (turnId: string, stage: string, outcome: string, data: unknown) =>
      apply({ kind: "audit", turnId, event: { stage, outcome, data } });
    await recordUsage(adultInput.id, "filter_input", "received", { model: usageModel, usage });
    await recordUsage(automatic.id, "decide", "received", { model: usageModel.toLowerCase(),
      usage: { prompt_tokens: 500, completion_tokens: 50 } });
    await recordUsage(current.id, "answer", "received", { model: "other-model", usage });
    await recordUsage(current.id, "answer", "received", { model: usageModel,
      usage: { ...usage, prompt_tokens: 2 } });
    await recordUsage(current.id, "answer", "received", { model: usageModel,
      usage: { ...usage, completion_tokens: "unknown" } });
    await recordUsage(current.id, "embedding", "received", { model: usageModel, usage });
    await recordUsage(current.id, "web_search", "received", { model: usageModel, usage });
    await recordUsage(current.id, "answer", "invalid", { model: usageModel, usage });
    expect(await store.usageTotals(usageModel)).toEqual({ responses: previousUsage.responses + 6,
      matched: 2, uncached: 600, cached: 1000, output: 75 });
  } finally {
    await store.close();
    await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
    await admin.end();
    await rm(spool, { recursive: true, force: true });
  }
}, 20_000);

test("delivery retries reuse the nonce and never resend after it expires", async () => {
  const entries: JournalEntry[] = [];
  const calls: string[] = [];
  const ready = turn({ state: "ready", reply: "正文" });
  const startedAt = new Date().toISOString();
  let pending = ready;
  const worker = new ChatWorker(
    {
      next: async () => pending,
      channelMatches: async () => true,
      startSending: async () => ({ attempts: pending.sendAttempts + 1, startedAt }),
    },
    { commit: async (entry) => { entries.push(entry); } },
    {
      inspect: async () => initialScope,
      send: async (_, id) => {
        calls.push(id);
        if (calls.length === 1) throw new Error("uncertain");
        return { ...message("555000000000000004", "正文"), role: "assistant" };
      },
      edit: async () => { throw new Error("no Thinking message to edit"); },
      findThinking: async () => undefined,
      discardThinking: async () => false,
    },
    { build: async () => { throw new Error("no generation during delivery"); } },
    { run: async () => { throw new Error("no generation during delivery"); } },
  );
  await worker.tick();
  expect(entries.at(-1)).toMatchObject({ kind: "audit", event: { outcome: "uncertain" } });
  pending = { ...ready, state: "sending", sendAttempts: 1, sendStartedAt: startedAt };
  await worker.tick();
  expect(entries.at(-1)).toMatchObject({ kind: "delivery", outcome: "sent" });
  expect(calls).toEqual([ready.id, ready.id]);
  pending = { ...pending, sendStartedAt: new Date(Date.now() - 61_000).toISOString() };
  await worker.tick();
  expect(entries.at(-1)).toMatchObject({ kind: "delivery", outcome: "delivery_unknown" });
  expect(calls).toHaveLength(2);
});

test("a recovered Thinking message is edited even after its create nonce expires", async () => {
  const entries: JournalEntry[] = [];
  const thinkingId = "555000000000000004";
  const startedAt = new Date(Date.now() - 61_000).toISOString();
  const ready = turn({ state: "ready", reply: "正文", thinkingStartedAt: startedAt });
  const worker = new ChatWorker(
    {
      next: async () => ready,
      channelMatches: async () => true,
      startSending: async () => ({ attempts: 1, startedAt: new Date().toISOString() }),
    },
    { commit: async (entry) => { entries.push(entry); } },
    {
      inspect: async () => initialScope,
      send: async () => { throw new Error("no new reply after recovering the message ID"); },
      edit: async (_, id, text) => {
        expect(id).toBe(thinkingId);
        expect(text).toBe(ready.reply!);
        return { ...message(id, text), role: "assistant" };
      },
      findThinking: async (_, id, time) => {
        expect(id).toBe(ready.id);
        expect(time).toBe(startedAt);
        return thinkingId;
      },
      discardThinking: async () => false,
    },
    { build: async () => { throw new Error("no generation during delivery"); } },
    { run: async () => { throw new Error("no generation during delivery"); } },
  );
  await worker.tick();
  expect(entries[0]).toEqual({ kind: "thinking", turnId: ready.id, outcome: "posted", messageId: thinkingId });
  expect(entries.at(-1)).toMatchObject({ kind: "delivery", outcome: "sent", message: { id: thinkingId, text: "正文" } });
});
