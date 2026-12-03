import { createDebug } from "@grammyjs/debug";
import { archiveRequest } from "./opensearch-messages.ts";

const logError = createDebug("app:backups:error");

export const BACKUP_REPOSITORY = "context-backups";
const BACKUP_POLICY = "context-daily";
// Compose mounts the snapshot volume here and lists it in `path.repo`.
const BACKUP_LOCATION = "/usr/share/opensearch/snapshots";

/**
 * Registers the snapshot repository and a nightly snapshot policy that keeps
 * the last two weeks of the archive and the bot's state.
 */
export async function ensureOpenSearchBackups(): Promise<void> {
  try {
    await archiveRequest(
      `/_snapshot/${BACKUP_REPOSITORY}`,
      { type: "fs", settings: { location: BACKUP_LOCATION, compress: true } },
      "PUT",
    );
    await archiveRequest(`/_plugins/_sm/policies/${BACKUP_POLICY}`, {
      description: "Nightly snapshot of the message archive and bot state.",
      creation: {
        schedule: {
          cron: { expression: "0 4 * * *", timezone: "Europe/Prague" },
        },
      },
      deletion: {
        schedule: {
          cron: { expression: "30 4 * * *", timezone: "Europe/Prague" },
        },
        condition: { max_count: 14, min_count: 3 },
      },
      snapshot_config: {
        repository: BACKUP_REPOSITORY,
        indices: "context-*",
        include_global_state: false,
      },
    }).catch((error: { status?: number }) => {
      // The policy already exists.
      if (error.status !== 409) throw error;
    });
  } catch (error) {
    logError("Could not set up OpenSearch backups", { error });
  }
}
