import { sendGatewayPayload } from "@api/Gateway";
import { ChannelStore, UserStore, VoiceStateStore } from "@api/Stores";
import { Devs } from "@utils/constants";
import { showToast } from "@utils/native";
import definePlugin from "@utils/types";

const DOUBLE_CLICK_WINDOW_MS = 500;
const GUILD_VOCAL_TYPES = new Set([2, 13]); // GuildVoice, GuildStageVoice

const clickTimers = new Map<string, number>();
let currentVoiceChannelId: string | null = null;
// The rollback frame is screened like any other outbound frame. Remember it
// briefly so its own screening does not cancel other pending rollbacks.
let rollbackEcho: { guildId: string | null; channelId: string | null; until: number } | null = null;

function clearAllTimers(): void {
    for (const timeout of clickTimers.values()) {
        clearTimeout(timeout);
    }
    clickTimers.clear();
}

function getCurrentVoiceChannelId(): string | null {
    const me = UserStore.getCurrentUser();
    const vs = me?.id ? VoiceStateStore.getVoiceStateForUser(me.id) : undefined;
    if (vs && "channel_id" in vs) {
        return typeof vs.channel_id === "string" ? vs.channel_id : null;
    }
    return currentVoiceChannelId;
}

// Phoenix enters its call panel as soon as a voice channel is clicked, before
// the join command is screened here. Dropping that command alone leaves the
// panel stuck on "Waiting for Voice Server", because no voice server update
// ever comes for a join the server never saw. Once the double click window
// closes without a second click, restate the voice state the server actually
// has (not in voice, or still in the previous channel) so Phoenix leaves the
// waiting state and shows that instead.
function rollbackWaitingState(guildId: string, targetId: string, selfMute: boolean, selfDeaf: boolean): void {
    const currentId = getCurrentVoiceChannelId();
    if (currentId === targetId) return;
    const current = currentId ? ChannelStore.getChannel(currentId) : undefined;
    const guild = currentId ? (current?.guild_id ?? null) : guildId;
    rollbackEcho = { guildId: guild, channelId: currentId, until: Date.now() + 2000 };
    try {
        sendGatewayPayload(4, {
            guild_id: guild,
            channel_id: currentId,
            self_mute: selfMute,
            self_deaf: selfDeaf,
        });
    } catch {}
}

definePlugin({
    name: "VoiceChatDoubleClick",
    description: "Join voice chats via double click instead of single click",
    tags: ["Voice"],
    authors: [Devs.Ven, Devs.D3SOX, Devs.sadan],
    isVencord: true,

    start() {
        currentVoiceChannelId = getCurrentVoiceChannelId();
    },

    stop() {
        clearAllTimers();
        rollbackEcho = null;
        currentVoiceChannelId = null;
    },

    gateway: {
        READY() {
            currentVoiceChannelId = getCurrentVoiceChannelId();
        },
        VOICE_STATE_UPDATE(vs: { user_id?: string; channel_id?: string | null }) {
            const me = UserStore.getCurrentUser();
            if (me?.id && vs?.user_id === me.id) {
                currentVoiceChannelId = typeof vs.channel_id === "string" ? vs.channel_id : null;
            }
        },
    },

    gatewaySendBefore: {
        VOICE_STATE_UPDATE(data: {
            guild_id?: string | null;
            channel_id?: string | null;
            self_mute?: boolean;
            self_deaf?: boolean;
        }) {
            if (!data || typeof data !== "object") return;
            const targetId = typeof data.channel_id === "string" ? data.channel_id : null;
            if (
                rollbackEcho &&
                Date.now() < rollbackEcho.until &&
                (data.guild_id ?? null) === rollbackEcho.guildId &&
                targetId === rollbackEcho.channelId
            ) {
                rollbackEcho = null;
                return;
            }
            // Always allow leaving voice, DM calls, or mute/deaf updates in the current channel.
            // Leaving or starting a DM call also cancels any pending rollback.
            if (!targetId) {
                clearAllTimers();
                return;
            }
            if (!data.guild_id) {
                if (getCurrentVoiceChannelId() !== targetId) clearAllTimers();
                return;
            }
            if (getCurrentVoiceChannelId() === targetId) return;

            const ch = ChannelStore.getChannel(targetId);
            if (ch && typeof ch.type === "number" && !GUILD_VOCAL_TYPES.has(ch.type)) return;

            const existing = clickTimers.get(targetId);
            if (existing !== undefined) {
                clearTimeout(existing);
                clickTimers.delete(targetId);
                return; // Second click within 500ms: allow join.
            }

            const guildId = data.guild_id;
            const selfMute = Boolean(data.self_mute);
            const selfDeaf = Boolean(data.self_deaf);
            const timeout = setTimeout(() => {
                clickTimers.delete(targetId);
                rollbackWaitingState(guildId, targetId, selfMute, selfDeaf);
            }, DOUBLE_CLICK_WINDOW_MS);
            clickTimers.set(targetId, timeout);

            const chName = ch?.name ? `#${ch.name}` : "voice channel";
            showToast?.(`Click again to join ${chName}`, "info");
            return false;
        },
    },
});
