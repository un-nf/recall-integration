/** The subset of Recall's wire format used by this integration. */
export interface CreateBotRequest {
  meeting_url: string;
  bot_name?: string;
  metadata?: Record<string, string>;
}

export interface BotStatusChange {
  code: string;
  created_at: string;
  sub_code?: string | null;
}

export interface RecallBot {
  id: string;
  status_changes: BotStatusChange[];
}