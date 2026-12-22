/** The subset of Recall's wire format used by this integration. */
export interface CreateBotRequest {
  meeting_url: string;
  bot_name?: string;
  metadata?: Record<string, string>;
  automatic_leave?: {
    waiting_room_timeout: number;
    noone_joined_timeout: number;
    in_call_not_recording_timeout: number;
    in_call_recording_timeout: number;
  };
  recording_config?: {
    video_mixed_mp4?: Record<string, never> | null;
    retention?: { type: "timed"; hours: number };
    transcript: {
      provider: { recallai_streaming: { mode: "prioritize_low_latency"; language_code: "en" } };
      diarization: { use_separate_streams_when_available: true };
    };
    realtime_endpoints: { type: "webhook"; url: string; events: ["transcript.data"] }[];
  };
}

export interface BotStatusChange {
  code: string;
  created_at: string;
  sub_code?: string | null;
}

export interface BotRecording {
  startedAtMs?: number;
  id: string;
  status: string;
  videoAvailable: boolean;
  transcriptAvailable: boolean;
}

export interface RecallBot {
  association?: { meetingId: string; sessionId?: string };
  id: string;
  status_changes: BotStatusChange[];
  recordings?: BotRecording[];
}