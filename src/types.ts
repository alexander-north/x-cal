export interface Env {
  DB: D1Database;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  ENCRYPTION_KEY: string;
  GOOGLE_NOTIFICATION_URL?: string;
  ALERT_WEBHOOK_URL?: string;
  GOOGLE_LIMITED_SCOPES?: string;
  ACCESS_ISSUER?: string;
  ACCESS_AUDIENCE?: string;
  X_AUTH_ISSUER?: string;
  X_AUTH_DISPLAY_NAME?: string;
  X_AUTH_ENABLED?: string;
  X_AUTH_ORIGIN?: string;
  X_AUTH_SECONDARY_ORIGIN?: string;
  X_AUTH_CLIENT_ID?: string;
  X_AUTH_CLIENT_SECRET?: string;
  X_AUTH_SESSION_SECRET?: string;
}

export interface AccountRow {
  id: string;
  email: string;
  privacy_mode?: number;
  custom_rules?: number;
  privacy_cursor?: string | null;
  private_scan?: string | null;
  access_token: string;
  refresh_token: string;
  token_expiry: number;
  calendar_id: string;
  sync_token: string | null;
  added_at: number;
  time_zone?: string;
  mode?: 'active' | 'purging' | 'removing';
  scan_state?: string | null;
  last_attempt?: string | null;
  last_success?: string | null;
  last_full_sync?: string | null;
  last_error?: string | null;
  next_poll?: number;
  force_scan?: number;
  listing_size?: number;
  target_retry?: number;
  target_error?: string | null;
  covered_until?: number | null;
  backfill_cursor?: string | null;
  backfill_done?: number;
  notification_seq?: number;
  watch_until?: number;
  watch_address?: string | null;
  watch_retry_at?: number;
  watch_error?: string | null;
}

export interface EventRow {
  id: string;
  source_account_id: string;
  google_event_id: string;
  title: string;
  start_time: string;
  end_time: string;
  is_all_day: number;
  status: string;
  recurring_event_id: string | null;
  last_updated: string;
  hash: string;
  source_json?: string | null;
  desired?: number;
  seen_scan?: string | null;
  start_ms?: number | null;
  end_ms?: number | null;
}

export interface CopyRow {
  id: string;
  event_id: string;
  target_account_id: string;
  google_event_id: string;
  last_synced: string;
  applied_hash?: string;
  verified_at?: string | null;
  remote_state?: 'pending' | 'present' | 'deleted';
  remote_etag?: string | null;
  needs_repair?: number;
  applied_json?: string | null;
  applied_start?: number | null;
  applied_end?: number | null;
}

export interface Activity {
  source: string;
  target?: string;
  found?: number;
  created?: number;
  updated?: number;
  deleted?: number;
  error?: string;
}

export interface SyncLogRow {
  id: number;
  timestamp: string;
  account_id: string;
  events_found: number;
  copies_created: number;
  copies_updated: number;
  copies_deleted: number;
  errors: string | null;
  activity?: string | null;
}

export interface SyncRepairCountRow {
  account_id: string;
  repairs_remaining: number;
  incoming?: number;
  privacy?: number;
  incoming_errors?: number;
}

export interface AccountDashboardStats {
  account_id: string;
  events_tracked: number;
  busy_blocks: number;
}

// Google Calendar API types

export interface GoogleTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
}

export interface GoogleCalendarEvent {
  id: string;
  etag?: string;
  summary?: string;
  description?: string;
  start?: {
    dateTime?: string;
    date?: string;
    timeZone?: string;
  };
  end?: {
    dateTime?: string;
    date?: string;
    timeZone?: string;
  };
  status?: string;
  visibility?: string;
  transparency?: string;
  eventType?: string;
  recurringEventId?: string;
  updated?: string;
  attendees?: Array<{
    email?: string;
    optional?: boolean;
    self?: boolean;
    responseStatus?: string;
  }>;
  creator?: {
    email?: string;
    self?: boolean;
  };
  organizer?: {
    email?: string;
    self?: boolean;
  };
  reminders?: {
    useDefault: boolean;
    overrides?: Array<{ method: string; minutes: number }>;
  };
  extendedProperties?: {
    private?: Record<string, string>;
  };
}

export interface GoogleEventsListResponse {
  timeZone?: string;
  items?: GoogleCalendarEvent[];
  nextSyncToken?: string;
  nextPageToken?: string;
}
