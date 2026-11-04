import {
  ApplicationIntegrationType, ChannelType, InteractionContextType, MessageFlags,
  PermissionFlagsBits, SlashCommandBuilder, type ChatInputCommandInteraction,
} from "discord.js";
import { waferPrices } from "../ai/wafer-pricing.ts";
import type { ModelConfig } from "../config.ts";
import type { InstallationAction, PostgresStore } from "../db/store.ts";
import { observeChannel } from "./gateway.ts";

function command(action: InstallationAction, description: string) {
  return new SlashCommandBuilder()
    .setName(action)
    .setDescription(description)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild);
}

export const installationCommands = [
  command("install", "開啟本頻道的聊天記憶與自動回覆"),
  command("uninstall", "關閉本頻道的自動回覆，改用提及或回覆 Bot"),
];

export const commands = [
  ...installationCommands,
  new SlashCommandBuilder()
    .setName("usage")
    .setDescription("查詢大肥魚累積的模型用量與美元費用估算")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild),
];

export function createUsageHandler(store: Pick<PostgresStore, "usageTotals">, model: ModelConfig) {
  return async (interaction: ChatInputCommandInteraction) => {
    const flags = MessageFlags.Ephemeral;
    if (!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ content: "請由具備管理伺服器權限的成員執行。", flags });
      return;
    }

    await interaction.deferReply({ flags });
    const totals = await store.usageTotals(model.model).catch(() => undefined);
    if (!totals) {
      await interaction.editReply("暫時無法查詢模型用量，請稍後再試。");
      return;
    }
    if (!totals.matched) {
      await interaction.editReply(`目前沒有可估算的 ${model.model} 用量。資料庫共有 ${totals.responses.toLocaleString("zh-TW")} 筆模型回應。`);
      return;
    }

    const rates = await waferPrices(model);
    let cost = "暫時無法取得適用的 Wafer 費率。";
    if (rates && (!totals.cached || rates.cached !== undefined)) {
      const usd = (totals.uncached * rates.input + totals.cached * (rates.cached ?? 0) + totals.output * rates.output) / 1_000_000;
      cost = `**累積費用估算：US$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 10 })}**（按現行費率）`;
    }
    const format = (count: number) => count.toLocaleString("zh-TW");
    const excluded = totals.responses - totals.matched;
    await interaction.editReply([
      cost,
      `${model.model} · 資料庫留存的全部期間 · ${format(totals.matched)} 筆模型回應`,
      `Token：一般輸入 ${format(totals.uncached)}｜快取輸入 ${format(totals.cached)}｜輸出 ${format(totals.output)}`,
      ...(excluded ? [`另有 ${format(excluded)} 筆模型回應屬於其他模型、embedding 或缺少可用的用量，未計入。`] : []),
    ].join("\n"));
  };
}

export function createInstallationHandler(
  store: Pick<PostgresStore, "changeInstallation">,
  installed: Set<string>,
  privacyUrl?: string,
) {
  const pending = new Map<string, Promise<void>>();

  return async (interaction: ChatInputCommandInteraction, action: InstallationAction) => {
    const flags = MessageFlags.Ephemeral;
    if (interaction.channel?.type !== ChannelType.GuildText ||
        !interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
      await interaction.reply({ content: "請由具備管理頻道權限的成員在伺服器文字頻道執行。", flags });
      return;
    }
    if (action === "install" && !interaction.appPermissions?.has([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    ])) {
      await interaction.reply({ content: "請先授予 Bot 檢視頻道、發送訊息及讀取訊息歷史的權限。", flags });
      return;
    }

    const channel = observeChannel(interaction.channel);
    // Acknowledge immediately and apply same-channel changes in interaction order.
    const previous = pending.get(channel.channelId);
    const work = Promise.all([previous, interaction.deferReply({ flags })]).then(async () => {
      const result = await store.changeInstallation(channel, action, {
        id: interaction.id, userId: interaction.user.id, occurredAt: interaction.createdAt.toISOString(),
      });
      if (result.enabled) installed.add(channel.channelId);
      else installed.delete(channel.channelId);
      return result;
    });
    const settled = Promise.allSettled([previous, work]).then(() => {});
    pending.set(channel.channelId, settled);

    let result: Awaited<typeof work>;
    try {
      result = await work;
    } catch (error) {
      if (!interaction.deferred) throw error;
      await interaction.editReply("暫時無法儲存頻道設定，請稍後再試。");
      return;
    } finally {
      if (pending.get(channel.channelId) === settled) pending.delete(channel.channelId);
    }

    if (result.enabled) {
      const policy = privacyUrl ? ` 隱私政策與資料申請方式：${privacyUrl}` : "";
      await interaction.editReply(`${result.changed ? "已啟用" : "本頻道已啟用"}聊天記憶與自動回覆。頻道訊息會保存並用於聊天前文。${policy}`);
    } else {
      await interaction.editReply(`${result.changed ? "已關閉本頻道的自動回覆" : "本頻道的自動回覆已關閉"}。你仍可提及或回覆 Bot 來呼叫它。`);
    }
  };
}
