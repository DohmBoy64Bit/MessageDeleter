import { React, Forms, Button, TextInput, Alerts, RestAPI, Constants, ChannelStore, SelectedChannelStore, UserStore, SnowflakeUtils, showToast, Toasts, Text } from "@webpack/common";
import { Divider } from "@components/Divider";
import definePlugin from "@utils/types";
import { Logger } from "@utils/Logger";
import { settings } from "./settings";

const logger = new Logger("MessageDeleter");

interface Message {
    id: string;
    author: { id: string; };
    timestamp: string;
}

export default definePlugin({
    name: "Message Deleter",
    description: "Delete your own messages from a channel or DM with date filtering.",
    authors: [{ name: "You", id: 0n }],
    settings,

    settingsAboutComponent: () => {
        const [isDeleting, setIsDeleting] = React.useState(false);
        const [progress, setProgress] = React.useState(0);
        const [totalToDelete, setTotalToDelete] = React.useState(0);
        const [status, setStatus] = React.useState("");
        const abortControllerRef = React.useRef<AbortController | null>(null);

        const { filterStartDate, filterEndDate, deleteDelay } = settings.use([
            "filterStartDate", "filterEndDate", "deleteDelay"
        ]);

        const stopDeletion = () => {
            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
                abortControllerRef.current = null;
                setStatus("Stopping...");
            }
        };

        const fetchMessagesToDelete = async (channelId: string, currentUser: any, signal: AbortSignal) => {
            let messagesToDelete: Message[] = [];
            let before: string | undefined = undefined;
            const limit = 100;

            let afterSnowflake: string | undefined = undefined;
            let beforeSnowflake: string | undefined = undefined;

            if (filterStartDate && SnowflakeUtils) {
                const [y, m, d] = filterStartDate.split('-').map(Number);
                const start = new Date(y, m - 1, d);
                start.setHours(0, 0, 0, 0);
                const startTimestamp = start.getTime();
                if (!isNaN(startTimestamp)) afterSnowflake = SnowflakeUtils.fromTimestamp(startTimestamp);
            }

            if (filterEndDate && SnowflakeUtils) {
                const [y, m, d] = filterEndDate.split('-').map(Number);
                const end = new Date(y, m - 1, d);
                end.setHours(23, 59, 59, 999);
                const endTimestamp = end.getTime();
                if (!isNaN(endTimestamp)) beforeSnowflake = SnowflakeUtils.fromTimestamp(endTimestamp);
            }

            logger.info("fetchMessagesToDelete params:", { channelId, afterSnowflake, beforeSnowflake, currentUser: currentUser.id });

            setStatus("Fetching messages...");

            while (!signal.aborted) {
                const query: any = { limit };

                if (before) {
                    query.before = before;
                } else if (beforeSnowflake) {
                    query.before = beforeSnowflake;
                }

                if (afterSnowflake) {
                    // Discord API says before/after are mutually exclusive usually, but we check manually anyway
                    // query.after = afterSnowflake; 
                }

                logger.info("Fetching batch with query:", query);

                const res = await RestAPI.get({
                    url: Constants.Endpoints.MESSAGES(channelId),
                    query
                });

                if (!res.ok) {
                    if (res.status === 429) {
                        // Simple backoff if we hit rate limits on fetch (unlikely for GET but possible)
                        await new Promise(r => setTimeout(r, 5000));
                        continue;
                    }
                    throw new Error(`Failed to fetch messages: ${res.status}`);
                }

                const batch = res.body;
                logger.info(`Fetched batch of ${batch?.length} messages`);
                if (!batch || batch.length === 0) break;

                const myMessages = batch.filter((m: any) => {
                    if (m.author.id !== currentUser.id) {
                        // logger.info(`Skipping msg ${m.id}: Not my message (Author: ${m.author.id})`);
                        return false;
                    }
                    if (afterSnowflake && BigInt(m.id) < BigInt(afterSnowflake)) {
                        logger.info(`Skipping msg ${m.id}: Before start date`);
                        return false;
                    }
                    if (beforeSnowflake && BigInt(m.id) > BigInt(beforeSnowflake)) {
                        logger.info(`Skipping msg ${m.id}: After end date`);
                        return false;
                    }
                    return true;
                });

                logger.info(`Kept ${myMessages.length} messages from batch`);

                messagesToDelete = [...messagesToDelete, ...myMessages];

                setStatus(`Found ${messagesToDelete.length} messages so far...`);

                if (batch.length < 100) break;
                before = batch[batch.length - 1].id;

                // Stop if we've gone past the start date (since we fetch backwards)
                if (afterSnowflake && before && BigInt(before) <= BigInt(afterSnowflake)) break;

                await new Promise(r => setTimeout(r, 500)); // Be nice to API during fetch
            }

            return messagesToDelete;
        };

        const startDeletion = async () => {
            const channelId = SelectedChannelStore.getChannelId();
            const channel = ChannelStore.getChannel(channelId);
            const currentUser = UserStore.getCurrentUser();

            if (!channel || !currentUser) {
                Alerts.show({ title: "Error", body: "No channel selected or user not found" });
                return;
            }

            Alerts.show({
                title: "Confirm Deletion",
                body: `Are you sure you want to delete messages in #${channel.name || "DM"}?\nThis cannot be undone.`,
                confirmText: "Delete",
                cancelText: "Cancel",
                onConfirm: async () => {
                    setIsDeleting(true);
                    setProgress(0);
                    setTotalToDelete(0);
                    setStatus("Initializing...");

                    const abortController = new AbortController();
                    abortControllerRef.current = abortController;

                    try {
                        const messages = await fetchMessagesToDelete(channelId, currentUser, abortController.signal);
                        setTotalToDelete(messages.length);

                        if (messages.length === 0) {
                            showToast("No messages found to delete.", Toasts.Type.MESSAGE);
                            setIsDeleting(false);
                            return;
                        }

                        setStatus(`Deleting ${messages.length} messages...`);

                        for (let i = 0; i < messages.length; i++) {
                            if (abortController.signal.aborted) break;

                            const msg = messages[i];
                            try {
                                const res = await RestAPI.del({
                                    url: Constants.Endpoints.MESSAGE(channelId, msg.id)
                                });

                                if (!res.ok) {
                                    if (res.status === 429) {
                                        // Throw to catch block to handle rate limit
                                        throw { status: 429, body: res.body };
                                    }
                                    // If unknown error, legitimate failure
                                    logger.error(`Failed to delete message ${msg.id}: ${res.status}`);
                                    setStatus(`Failed to delete message (Status: ${res.status})`);
                                    await new Promise(r => setTimeout(r, 1000)); // Pause briefly on error
                                    continue;
                                }

                                setProgress(i + 1);
                                setStatus(`Deleted ${i + 1}/${messages.length}`);
                            } catch (err: any) {
                                logger.error("Failed to delete message", err);
                                if (err?.status === 429) {
                                    // Handle rate limit
                                    const retryAfter = (err.body?.retry_after || 1.5) * 1000;
                                    setStatus(`Rate limited. Waiting ${Math.ceil(retryAfter / 1000)}s...`);
                                    await new Promise(r => setTimeout(r, retryAfter));
                                    i--; // Retry this message
                                    continue;
                                }
                            }

                            await new Promise(r => setTimeout(r, deleteDelay));
                        }

                        if (!abortController.signal.aborted) {
                            showToast("Deletion complete!", Toasts.Type.SUCCESS);
                        } else {
                            showToast("Deletion stopped.", Toasts.Type.MESSAGE);
                        }

                    } catch (err) {
                        logger.error("Error during deletion process", err);
                        showToast("Error during deletion. Check console.", Toasts.Type.FAILURE);
                    } finally {
                        setIsDeleting(false);
                        abortControllerRef.current = null;
                        setStatus("");
                    }
                }
            });
        };

        return (
            <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                <div>
                    <Forms.FormTitle tag="h5">Quick Date Presets</Forms.FormTitle>
                    <div style={{ display: "flex", gap: "8px", marginBottom: "12px" }}>
                        {[
                            { label: "Today", days: 0 },
                            { label: "7 Days", days: 7 },
                            { label: "30 Days", days: 30 },
                            { label: "All Time", days: -1 }
                        ].map(p => (
                            <Button
                                key={p.label}
                                size={Button.Sizes.SMALL}
                                color={Button.Colors.PRIMARY}
                                onClick={() => {
                                    if (p.days === -1) {
                                        settings.store.filterStartDate = "";
                                        settings.store.filterEndDate = "";
                                    } else {
                                        const end = new Date();
                                        const start = new Date();
                                        start.setDate(end.getDate() - p.days);

                                        const toLocalISO = (date: Date) => {
                                            const offset = date.getTimezoneOffset();
                                            const local = new Date(date.getTime() - (offset * 60 * 1000));
                                            return local.toISOString().split('T')[0];
                                        };

                                        settings.store.filterStartDate = toLocalISO(start);
                                        settings.store.filterEndDate = toLocalISO(end);
                                    }
                                }}
                            >
                                {p.label}
                            </Button>
                        ))}
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                        <div>
                            <Forms.FormTitle tag="h5">Start Date</Forms.FormTitle>
                            <TextInput
                                type="date"
                                value={filterStartDate}
                                onChange={v => settings.store.filterStartDate = v}
                            />
                        </div>
                        <div>
                            <Forms.FormTitle tag="h5">End Date</Forms.FormTitle>
                            <TextInput
                                type="date"
                                value={filterEndDate}
                                onChange={v => settings.store.filterEndDate = v}
                            />
                        </div>
                    </div>
                </div>

                <div style={{ marginTop: "8px" }}>
                    <Forms.FormTitle tag="h5">Deletion Delay (ms)</Forms.FormTitle>
                    <TextInput
                        type="number"
                        value={deleteDelay.toString()}
                        onChange={v => settings.store.deleteDelay = parseInt(v) || 1500}
                    />
                    <Forms.FormText>Increase this if you are getting rate limited frequently.</Forms.FormText>
                </div>

                <Divider />

                {isDeleting ? (
                    <div style={{ margin: "12px 0" }}>
                        <Text style={{ fontWeight: "bold", marginBottom: "8px" }}>{status}</Text>
                        <div style={{
                            height: "8px",
                            background: "var(--background-modifier-accent)",
                            borderRadius: "4px",
                            overflow: "hidden"
                        }}>
                            <div style={{
                                width: `${totalToDelete > 0 ? Math.min((progress / totalToDelete) * 100, 100) : 0}%`,
                                height: "100%",
                                background: "var(--status-danger)",
                                transition: "width 0.3s"
                            }} />
                        </div>
                        <div style={{ marginTop: "16px", display: "flex", justifyContent: "center" }}>
                            <Button onClick={stopDeletion} color={Button.Colors.RED} look={Button.Looks.LINK}>
                                Stop Deletion
                            </Button>
                        </div>
                    </div>
                ) : (
                    <Button
                        onClick={startDeletion}
                        color={Button.Colors.RED}
                    >
                        Delete Messages
                    </Button>
                )}
            </div >
        );
    }
});
