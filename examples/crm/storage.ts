import { hash, transaction, withRoomLock } from "../../src/meetings/store.ts";

// This demo shares SQLite with the meeting service. In production, save notes in your CRM and serialize joins by customer and deal across all app servers.
export function crmStorage(directory: string, customerId: string, live: boolean) {
  transaction(directory, db => {
    db.exec("CREATE TABLE IF NOT EXISTS crm_notes (dealId TEXT PRIMARY KEY, note TEXT NOT NULL) STRICT");
    // Preserve appointments from the original demo. Ignore abandoned joins and never overwrite an existing record association.
    if (live && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='crm_joins'").get()) {
      db.prepare(`INSERT OR IGNORE INTO meeting_links(meetingId,customerId,recordType,recordId)
        SELECT DISTINCT meetingId,?,'deal',dealId FROM crm_joins JOIN sessions USING(meetingId,sessionId)
        WHERE customerKey=?`).run(customerId, hash([customerId]));
    }
  });
  return {
    readNote(dealId: string) {
      return transaction(directory, db => String(db.prepare("SELECT note FROM crm_notes WHERE dealId=?").get(dealId)?.note ?? ""));
    },
    saveNote(dealId: string, note: string) {
      transaction(directory, db => db.prepare("INSERT OR REPLACE INTO crm_notes VALUES(?,?)").run(dealId, note));
    },
    withDealLock<T>(dealId: string, work: () => Promise<T>) {
      return withRoomLock(directory, hash(["crm-deal", dealId]), work);
    },
  };
}