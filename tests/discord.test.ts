import { expect, spyOn, test } from "bun:test";
import { ChannelType, MessageFlags, MessageType, PermissionFlagsBits, PermissionsBitField,
  type ChatInputCommandInteraction, type Message } from "discord.js";
import { commands, createInstallationHandler, createUsageHandler, installationCommands } from "../src/discord/commands.ts";
import { messageTrigger } from "../src/discord/gateway.ts";
import { botId, initialScope, userId } from "./fixtures.ts";

test("install and uninstall require Manage Channels and apply state in interaction order", async () => {
  expect(installationCommands.map((command) => command.toJSON().default_member_permissions)).toEqual(["16", "16"]);
  const installed = new Set<string>();
  const actions: string[] = [];
  const first = Promise.withResolvers<void>();
  const handler = createInstallationHandler({
    async changeInstallation(_, action) {
      actions.push(action);
      if (action === "install") await first.promise;
      return { changed: true, enabled: action === "install" };
    },
  }, installed);
  const replies: string[] = [];
  const interaction = {
    channel: { type: ChannelType.GuildText, id: initialScope.channelId, guildId: initialScope.guildId, nsfw: false },
    id: "333000000000000005",
    createdAt: new Date(initialScope.observedAt),
    user: { id: userId },
    memberPermissions: new PermissionsBitField(),
    appPermissions: new PermissionsBitField([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    ]),
    reply: async ({ content }: { content: string }) => { replies.push(content); },
    deferReply: async () => {},
    editReply: async (content: string) => { replies.push(content); },
  };
  const call = (input: typeof interaction, action: "install" | "uninstall") =>
    handler(input as unknown as ChatInputCommandInteraction, action);
  await call(interaction, "install");
  await call(interaction, "uninstall");
  expect(actions).toEqual([]);
  expect(replies.at(-1)).toContain("管理頻道");
  interaction.memberPermissions = new PermissionsBitField(PermissionFlagsBits.ManageChannels);
  const enabling = call(interaction, "install");
  const disabling = call({ ...interaction, appPermissions: new PermissionsBitField(), id: "333000000000000006" }, "uninstall");
  await Bun.sleep(0);
  expect(actions).toEqual(["install"]);
  first.resolve();
  await Promise.all([enabling, disabling]);
  expect(actions).toEqual(["install", "uninstall"]);
  expect(installed.size).toBe(0);
  expect(replies.at(-1)).toContain("已關閉");
});

test("usage replies privately and estimates uncached, cached, and output token costs", async () => {
  const model = "DeepSeek-V4.1-Flash";
  expect(commands.find((command) => command.name === "usage")?.toJSON().default_member_permissions).toBe("32");
  const queries: string[] = [];
  const handler = createUsageHandler({
    async usageTotals(model) {
      queries.push(model);
      return { responses: 5, matched: 3, uncached: 1_000_000, cached: 1_000_000, output: 1_000_000 };
    },
  }, { baseUrl: "https://pass.wafer.ai/v1/", model, apiKey: "test-key" });
  const replies: string[] = [];
  const interaction = {
    inGuild: () => true,
    memberPermissions: new PermissionsBitField(),
    reply: async ({ content, flags }: { content: string; flags: MessageFlags }) => {
      expect(flags).toBe(MessageFlags.Ephemeral);
      replies.push(content);
    },
    deferReply: async ({ flags }: { flags: MessageFlags }) => { expect(flags).toBe(MessageFlags.Ephemeral); },
    editReply: async (content: string) => { replies.push(content); },
  };
  const call = () => handler(interaction as unknown as ChatInputCommandInteraction);
  await call();
  expect(queries).toEqual([]);
  expect(replies.at(-1)).toContain("管理伺服器");
  interaction.memberPermissions = new PermissionsBitField(PermissionFlagsBits.ManageGuild);

  const fetcher = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: [
    { id: "another-model" },
    { id: model.toLowerCase(), wafer: { pricing: {
      currency: "usd", input_cents_per_million: 20, input_microcents_per_million: 19_500_000,
      cache_read_cents_per_million: 1, cache_read_microcents_per_million: 600_000,
      output_cents_per_million: 65,
    } } },
  ] })).mockResolvedValueOnce(new Response(null, { status: 503 }));
  try {
    await call();
    expect(queries).toEqual([model]);
    expect(fetcher.mock.calls[0][0]).toBe("https://pass.wafer.ai/v1/models");
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer test-key");
    expect(replies.at(-1)).toContain("US$0.851");
    expect(replies.at(-1)).toContain("另有 2 筆");
    await call();
    expect(replies.at(-1)).toContain("無法取得適用的 Wafer 費率");
    expect(replies.at(-1)).toContain("快取輸入 1,000,000");
  } finally {
    fetcher.mockRestore();
  }
});

test("a message only triggers outside installed channels when directly mentioning or replying to the bot", async () => {
  const incoming = {
    type: MessageType.Default,
    content: "旁人的對話",
    channelId: initialScope.channelId,
    mentions: { users: new Set<string>(), repliedUser: null },
  };
  const call = (msg: unknown, enabled: boolean) => messageTrigger(msg as Message, botId, enabled);
  expect(await call(incoming, false)).toEqual({ trigger: undefined });
  expect(await call(incoming, true)).toEqual({ trigger: "installed" });
  expect(await call({ ...incoming, content: `<@${botId}> 問題`,
    mentions: { users: new Set([botId]) } }, false)).toEqual({ trigger: "mention" });
  expect(await call({ ...incoming, type: MessageType.Reply,
    reference: { messageId: "1", channelId: initialScope.channelId },
    fetchReference: async () => ({ author: { id: botId } }),
  }, false)).toEqual({ trigger: "reply" });
  expect(await call({ ...incoming, type: MessageType.Reply,
    reference: { messageId: "1", channelId: "another" }, mentions: { repliedUser: { id: botId } },
  }, false)).toEqual({ trigger: undefined });
});
