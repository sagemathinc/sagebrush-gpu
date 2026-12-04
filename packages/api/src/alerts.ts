// Control's alerts, for staff (GET /v1/staff/alerts; control's staff-alerts.ts). Ids only: never an alert's text.

import type { IsoTime } from "./time.ts";
import type { MachineId, MemberId } from "./ids.ts";

/**
 * hold: a final save failed or ran past its deadline and the pod is kept (until `until`); hold-ended: a hold ran out
 * with its final save never completed; agent-silent: a pod's agent stopped answering and its 30-minute grace began;
 * heartbeat-lost: still silent at the grace's end, the pod is being ended; other: any other control alert.
 */
export const STAFF_ALERT_KINDS = ["hold", "hold-ended", "agent-silent", "heartbeat-lost", "other"] as const;
export type StaffAlertKind = (typeof STAFF_ALERT_KINDS)[number];

export interface StaffAlert {
  /** Increasing: a read passes the last id it saw as `since`. */
  id: number;
  at: IsoTime;
  kind: StaffAlertKind;
  machineId: MachineId | null;
  incarnation: number | null;
  memberId: MemberId | null;
  /** A hold's end; null for any other kind. */
  until: IsoTime | null;
}

export interface StaffAlertsResponse {
  /** Oldest first, at most 100, after `since`. */
  alerts: StaffAlert[];
  /** The `since` for the next read (the last id here, or the same `since` when there were none). */
  next: number;
}
