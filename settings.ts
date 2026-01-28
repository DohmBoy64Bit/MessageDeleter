import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

export const settings = definePluginSettings({
    filterStartDate: {
        description: "Delete messages starting from (YYYY-MM-DD).",
        type: OptionType.STRING,
        default: "",
        hidden: true
    },
    filterEndDate: {
        description: "Delete messages up to (YYYY-MM-DD).",
        type: OptionType.STRING,
        default: "",
        hidden: true
    },
    deleteDelay: {
        description: "Delay between deletions in milliseconds (to avoid rate limits).",
        type: OptionType.NUMBER,
        default: 2200,
        hidden: true
    }
});
