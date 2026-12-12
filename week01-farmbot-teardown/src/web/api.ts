import type { Device } from "../shared/thresholds.ts";

export interface DeviceRow extends Device {
  last_measured_at: string | null;
  last_ph: number | null;
  last_ec: number | null;
  last_temp_c: number | null;
}

export interface HistoryPoint {
  t: string;
  ph: number;
  ec: number;
  temp_c: number;
}

export interface Rejected {
  id?: number;
  device_id: string | null;
  reason: string;
  raw_excerpt?: string;
  received_at: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body);
  return body as T;
}

export const api = {
  devices: () => fetch("/api/devices").then((r) => json<{ devices: DeviceRow[]; read_only?: boolean }>(r)),
  history: (id: string, minutes: number) =>
    fetch(`/api/devices/${encodeURIComponent(id)}/readings?minutes=${minutes}`).then((r) =>
      json<{ points: HistoryPoint[] }>(r),
    ),
  rejected: () => fetch("/api/rejected?limit=20").then((r) => json<{ rejected: Rejected[] }>(r)),
  update: (id: string, body: unknown) =>
    fetch(`/api/devices/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => json<{ device: Device }>(r)),
};
