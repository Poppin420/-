import type { Db } from "../db/db";
import { normalizePlate } from "./vehicles";

/**
 * One historical service record from the workshop's old system, matched to a
 * vehicle by its plate. Local data only; nothing is sent to AADE.
 */
export interface ServiceHistoryRow {
  plate: string;
  serviced_on?: string | null;
  exit_on?: string | null;
  odometer?: string | number | null;
  work_type?: string | null;
  /** Checklist labels, as an array or a ";"-separated string. */
  items?: unknown;
  notes?: string | null;
  /** What the customer was charged (decimal), so charges travel with the history. */
  amount?: string | number | null;
}

export interface ServiceHistorySummary {
  created: number;
  updated: number;
  skippedDuplicate: number;
  skippedNoVehicle: number;
}

function text(v: unknown, max: number): string | null {
  const s = v == null ? "" : String(v).trim();
  return s ? s.slice(0, max) : null;
}

function isoDate(v: unknown): string | null {
  const s = v == null ? "" : String(v).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : null;
}

function odometer(v: unknown): number | null {
  if (v == null || String(v).trim() === "") return null;
  const n = Math.trunc(Number(String(v).replace(/[^0-9]/g, "")));
  return Number.isFinite(n) && n >= 0 && n <= 10_000_000 ? n : null;
}

function itemList(v: unknown): string[] {
  const arr = Array.isArray(v) ? v.map((x) => String(x)) : String(v ?? "").split(";");
  return [...new Set(arr.map((s) => s.trim()).filter((s) => s.length > 0 && s.length <= 80))].slice(0, 100);
}

/** A charge as a plain decimal string ("65.00"), or null. Accepts "65", "65,00", "65 €". */
function amountStr(v: unknown): string | null {
  if (v == null || String(v).trim() === "") return null;
  const s = String(v).replace(/[€\s]/g, "").replace(",", ".");
  return /^\d+(\.\d+)?$/.test(s) && Number(s) >= 0 && Number(s) <= 100000000 ? s : null;
}

/**
 * Imports historical service records, matching each to a vehicle by plate. Runs
 * in one transaction. Rows whose plate is not on file are skipped and counted.
 */
export async function importServiceHistory(db: Db, userId: string, rows: ServiceHistoryRow[]): Promise<ServiceHistorySummary> {
  return db.transaction(async (tx) => {
    const vehicles = await tx.query<{ id: string; plate: string }>("select id, plate from vehicles where user_id = $1", [userId]);
    const byPlate = new Map<string, string>();
    for (const v of vehicles) {
      const key = normalizePlate(v.plate);
      if (key && !byPlate.has(key)) byPlate.set(key, v.id);
    }

    // Signatures of records already on file, so re-importing the same file adds
    // nothing. A record is "the same" when vehicle, date, km, work and notes match.
    const sig = (vehicleId: string, servicedOn: string | null, odo: number | null, work: string | null, items: string, notes: string | null) =>
      [vehicleId, servicedOn ?? "", odo ?? "", work ?? "", items, notes ?? ""].join("\u0001");
    // Keep the matching record's id and its exit date / charge, so a re-import can
    // backfill those blanks (e.g. an exit date now in the file) without duplicating.
    type ExRow = { id: string; exit_on: string | null; amount: string | null };
    const byKey = new Map<string, ExRow>();
    const existing = await tx.query<{ id: string; vehicle_id: string; serviced_on: string | null; exit_on: unknown; odometer: number | null; work_type: string | null; items: unknown; notes: string | null; amount: string | null }>(
      "select id, vehicle_id, serviced_on, exit_on, odometer, work_type, items, notes, amount from service_records where user_id = $1",
      [userId],
    );
    const toIso = (v: unknown): string | null => {
      if (v == null) return null;
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      return String(v).slice(0, 10);
    };
    for (const r of existing) {
      const itemsJson = JSON.stringify(Array.isArray(r.items) ? r.items.map((x) => String(x)) : itemList(r.items));
      const k = sig(r.vehicle_id, toIso(r.serviced_on), r.odometer, r.work_type, itemsJson, r.notes);
      if (!byKey.has(k)) byKey.set(k, { id: r.id, exit_on: toIso(r.exit_on), amount: r.amount == null ? null : String(r.amount) });
    }

    const summary: ServiceHistorySummary = { created: 0, updated: 0, skippedDuplicate: 0, skippedNoVehicle: 0 };
    for (const row of rows) {
      const vehicleId = byPlate.get(normalizePlate(String(row.plate ?? "")));
      if (!vehicleId) {
        summary.skippedNoVehicle++;
        continue;
      }
      const servicedOn = isoDate(row.serviced_on);
      const odo = odometer(row.odometer);
      const work = text(row.work_type, 200);
      const itemsJson = JSON.stringify(itemList(row.items));
      const notes = text(row.notes, 4000);
      const exit = isoDate(row.exit_on);
      const amount = amountStr(row.amount);
      const key = sig(vehicleId, servicedOn, odo, work, itemsJson, notes);
      const match = byKey.get(key);
      if (match) {
        // Record already there: fill only the blanks (exit date, charge); never overwrite.
        if ((match.exit_on == null && exit != null) || (match.amount == null && amount != null)) {
          await tx.query(
            "update service_records set exit_on = coalesce(exit_on, $2), amount = coalesce(amount, $3) where user_id = $1 and id = $4",
            [userId, exit, amount, match.id],
          );
          if (match.exit_on == null) match.exit_on = exit;
          if (match.amount == null) match.amount = amount;
          summary.updated++;
        } else {
          summary.skippedDuplicate++;
        }
        continue;
      }
      const [created] = await tx.query<{ id: string }>(
        `insert into service_records (user_id, vehicle_id, serviced_on, exit_on, odometer, work_type, items, notes, amount)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
        [userId, vehicleId, servicedOn, exit, odo, work, itemsJson, notes, amount],
      );
      byKey.set(key, { id: created!.id, exit_on: exit, amount });
      summary.created++;
    }
    return summary;
  });
}
