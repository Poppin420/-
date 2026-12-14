import type { Db } from "../db/db";
import { isUuid } from "../clients/clients";

export interface ServiceRecord {
  id: string;
  vehicle_id: string;
  /** null for imported historical records with no recorded date. */
  serviced_on: string | null;
  /** When the car left (ημερομηνία εξόδου); null if not recorded. */
  exit_on: string | null;
  odometer: number | null;
  work_type: string | null;
  /** Labels of the checklist items done at this visit (free strings, not ids). */
  items: string[];
  notes: string | null;
  /** What the customer was charged, as a decimal string (e.g. "65.00"); not a tax amount. */
  amount: string | null;
}

const COLUMNS = "id, vehicle_id, serviced_on, exit_on, odometer, work_type, items, notes, amount";

export class ServiceRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceRecordError";
  }
}

export interface ServiceRecordInput {
  serviced_on?: string | null;
  exit_on?: string | null;
  odometer?: number | string | null;
  work_type?: string | null;
  items?: unknown;
  notes?: string | null;
  amount?: number | string | null;
}

/** A nullable date input reduced to YYYY-MM-DD (or null); throws if present but invalid. */
function optDate(v: unknown): string | null {
  const s = (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "")).trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new ServiceRecordError("Η ημερομηνία δεν είναι έγκυρη.");
  return s;
}

/** Validates and normalizes a service record's fields; throws on bad input. */
function clean(data: ServiceRecordInput): { serviced_on: string; exit_on: string | null; odometer: number | null; work_type: string | null; items: string[]; notes: string | null; amount: string | null } {
  // The driver may hand dates back as Date objects; reduce to a plain YYYY-MM-DD.
  const raw = data.serviced_on as unknown;
  const serviced_on = (raw instanceof Date ? raw.toISOString().slice(0, 10) : String(raw ?? "")).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(serviced_on) || Number.isNaN(Date.parse(serviced_on))) {
    throw new ServiceRecordError("Η ημερομηνία δεν είναι έγκυρη.");
  }
  const exit_on = optDate(data.exit_on);
  let odometer: number | null = null;
  if (data.odometer != null && String(data.odometer).trim() !== "") {
    odometer = Math.trunc(Number(data.odometer));
    if (!Number.isFinite(odometer) || odometer < 0 || odometer > 10_000_000) throw new ServiceRecordError("Τα χιλιόμετρα δεν είναι έγκυρα.");
  }
  const work_type = data.work_type?.trim() || null;
  if (work_type && work_type.length > 200) throw new ServiceRecordError("Το είδος εργασίας είναι πολύ μεγάλο.");
  const items = Array.isArray(data.items)
    ? [...new Set(data.items.map((i) => String(i).trim()).filter((i) => i.length > 0 && i.length <= 80))]
    : [];
  const notes = data.notes?.trim() || null;
  if (notes && notes.length > 4000) throw new ServiceRecordError("Οι σημειώσεις είναι πολύ μεγάλες.");
  let amount: string | null = null;
  if (data.amount != null && String(data.amount).trim() !== "") {
    amount = String(data.amount).replace(/[€\s]/g, "").replace(",", ".");
    if (!/^\d+(\.\d+)?$/.test(amount) || Number(amount) < 0 || Number(amount) > 100_000_000) throw new ServiceRecordError("Το ποσό χρέωσης δεν είναι έγκυρο.");
  }
  return { serviced_on, exit_on, odometer, work_type, items, notes, amount };
}

/** The driver may return a date column as a Date; present it as a plain YYYY-MM-DD string (or null). */
function dayStr(d: unknown): string | null {
  if (d == null) return null;
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}
function normalizeRow(row: ServiceRecord): ServiceRecord {
  const amount = row.amount == null ? null : String(row.amount);
  return { ...row, serviced_on: dayStr(row.serviced_on), exit_on: dayStr(row.exit_on), amount };
}

async function ownsVehicle(db: Db, userId: string, vehicleId: string): Promise<boolean> {
  if (!isUuid(vehicleId)) return false;
  const rows = await db.query("select 1 from vehicles where user_id = $1 and id = $2", [userId, vehicleId]);
  return rows.length > 0;
}

/** Service history of one vehicle, newest first. */
export async function listServiceRecords(db: Db, userId: string, vehicleId: string): Promise<ServiceRecord[]> {
  if (!isUuid(vehicleId)) return [];
  const rows = await db.query<ServiceRecord>(
    `select ${COLUMNS} from service_records where user_id = $1 and vehicle_id = $2 order by serviced_on desc nulls last, created_at desc`,
    [userId, vehicleId],
  );
  return rows.map(normalizeRow);
}

export async function createServiceRecord(db: Db, userId: string, vehicleId: string, data: ServiceRecordInput): Promise<ServiceRecord> {
  if (!(await ownsVehicle(db, userId, vehicleId))) throw new ServiceRecordError("Το όχημα δεν βρέθηκε.");
  const v = clean(data);
  const [row] = await db.query<ServiceRecord>(
    `insert into service_records (user_id, vehicle_id, serviced_on, exit_on, odometer, work_type, items, notes, amount)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning ${COLUMNS}`,
    [userId, vehicleId, v.serviced_on, v.exit_on, v.odometer, v.work_type, JSON.stringify(v.items), v.notes, v.amount],
  );
  return normalizeRow(row!);
}

export async function updateServiceRecord(db: Db, userId: string, id: string, data: ServiceRecordInput): Promise<ServiceRecord | null> {
  if (!isUuid(id)) return null;
  const [current] = await db.query<ServiceRecord>(`select ${COLUMNS} from service_records where user_id = $1 and id = $2`, [userId, id]);
  if (!current) return null;
  const v = clean({
    serviced_on: data.serviced_on ?? current.serviced_on,
    exit_on: data.exit_on !== undefined ? data.exit_on : current.exit_on,
    odometer: data.odometer !== undefined ? data.odometer : current.odometer,
    work_type: data.work_type !== undefined ? data.work_type : current.work_type,
    items: data.items !== undefined ? data.items : current.items,
    notes: data.notes !== undefined ? data.notes : current.notes,
    amount: data.amount !== undefined ? data.amount : current.amount,
  });
  const [row] = await db.query<ServiceRecord>(
    `update service_records set serviced_on = $3, exit_on = $4, odometer = $5, work_type = $6, items = $7, notes = $8, amount = $9
     where user_id = $1 and id = $2 returning ${COLUMNS}`,
    [userId, id, v.serviced_on, v.exit_on, v.odometer, v.work_type, JSON.stringify(v.items), v.notes, v.amount],
  );
  return row ? normalizeRow(row) : null;
}

export async function deleteServiceRecord(db: Db, userId: string, id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const rows = await db.query(`delete from service_records where user_id = $1 and id = $2 returning id`, [userId, id]);
  return rows.length > 0;
}
