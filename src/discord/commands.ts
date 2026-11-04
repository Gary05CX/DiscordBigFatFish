import {
  ApplicationIntegrationType, ChannelType, InteractionContextType, MessageFlags,
  PermissionFlagsBits, SlashCommandBuilder, type ChatInputCommandInteraction,
} from "discord.js";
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
