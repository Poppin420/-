import type { Db } from "../db/db";
import { isUuid, sqlFold, sqlPlate } from "../clients/clients";
import { normalizeGreek } from "../intent-parsing/greekText";

export interface Vehicle {
  id: string;
  client_id: string;
  plate: string;
  make: string | null;
  model: string | null;
  /** Vehicle category (τύπος), e.g. "ΙΧΕ", "ΙΧΦ", "ΜΟΤΟ". */
  vehicle_type: string | null;
  /** Engine size / type, e.g. "1600cc" or "diesel". */
  engine: string | null;
  vin: string | null;
  /** Engine serial number (αριθμός κινητήρα). */
  engine_no: string | null;
  year: number | null;
  notes: string | null;
}

const COLUMNS = "id, client_id, plate, make, model, vehicle_type, engine, vin, engine_no, year, notes";

export interface VehicleInput {
  client_id: string;
  plate: string;
  make?: string | null;
  model?: string | null;
  vehicle_type?: string | null;
  engine?: string | null;
  vin?: string | null;
  engine_no?: string | null;
  year?: number | string | null;
  notes?: string | null;
}

export class VehicleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VehicleError";
  }
}

/** A plate reduced to its letters and digits, uppercased, so "αβγ-1234" == "ΑΒΓ 1234". */
export function normalizePlate(value: string): string {
  return value.toUpperCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function text(value: string | null | undefined, max: number, label: string): string | null {
  const v = value?.trim();
  if (!v) return null;
  if (v.length > max) throw new VehicleError(`${label} είναι πολύ μεγάλο.`);
  return v;
}

/** Validates and normalizes a vehicle's writable fields; throws VehicleError on bad input. */
function clean(data: VehicleInput): Omit<VehicleInput, "year"> & { plate: string; year: number | null } {
  const plate = data.plate?.trim().toUpperCase();
  if (!plate) throw new VehicleError("Η πινακίδα είναι υποχρεωτική.");
  if (plate.length > 20) throw new VehicleError("Η πινακίδα είναι πολύ μεγάλη.");
  let year: number | null = null;
  if (data.year != null && String(data.year).trim() !== "") {
    year = Math.trunc(Number(String(data.year).trim()));
    if (!Number.isFinite(year)) throw new VehicleError("Το έτος δεν είναι έγκυρο.");
    // Allow a 1-2 digit year like "04" or "99": 0-30 → 2000-2030, 31-99 → 1931-1999.
    if (year >= 0 && year <= 99) year = year <= 30 ? 2000 + year : 1900 + year;
    if (year < 1900 || year > 2100) throw new VehicleError("Το έτος δεν είναι έγκυρο.");
  }
  return {
    client_id: data.client_id,
    plate,
    make: text(data.make, 60, "Η μάρκα"),
    model: text(data.model, 60, "Το μοντέλο"),
    vehicle_type: text(data.vehicle_type, 40, "Ο τύπος"),
    engine: text(data.engine, 40, "Ο κινητήρας"),
    vin: text(data.vin, 40, "Το VIN"),
    engine_no: text(data.engine_no, 40, "Ο αριθμός κινητήρα"),
    year,
    notes: text(data.notes, 2000, "Οι σημειώσεις"),
  };
}

async function clientExists(db: Db, userId: string, clientId: string): Promise<boolean> {
  if (!isUuid(clientId)) return false;
  const rows = await db.query("select 1 from clients where user_id = $1 and id = $2", [userId, clientId]);
  return rows.length > 0;
}

/** Vehicles of one client, oldest first. */
export async function listVehicles(db: Db, userId: string, clientId: string): Promise<Vehicle[]> {
  if (!isUuid(clientId)) return [];
  return db.query<Vehicle>(
    `select ${COLUMNS} from vehicles where user_id = $1 and client_id = $2 order by created_at`,
    [userId, clientId],
  );
}

export async function getVehicle(db: Db, userId: string, id: string): Promise<Vehicle | null> {
  if (!isUuid(id)) return null;
  const [row] = await db.query<Vehicle>(`select ${COLUMNS} from vehicles where user_id = $1 and id = $2`, [userId, id]);
  return row ?? null;
}

/** Vehicles whose plate matches a spoken command, best first (exact plate before partial). */
export async function findVehiclesByPlate(db: Db, userId: string, spoken: string): Promise<Vehicle[]> {
  const needle = normalizePlate(spoken);
  if (needle.length < 2) return [];
  const rows = await db.query<Vehicle>(`select ${COLUMNS} from vehicles where user_id = $1`, [userId]);
  return rows
    .map((v) => ({ v, norm: normalizePlate(v.plate) }))
    .filter(({ norm }) => norm.length > 0 && (needle.includes(norm) || norm.includes(needle)))
    .sort((a, b) => Number(b.norm === needle) - Number(a.norm === needle))
    .map(({ v }) => v);
}

/** A vehicle together with its owner, for the quick "log a service" picker. */
export interface ServiceTarget {
  id: string;
  plate: string;
  make: string | null;
  model: string | null;
  vehicle_type: string | null;
  engine: string | null;
  vin: string | null;
  engine_no: string | null;
  year: number | null;
  client_id: string;
  client_name: string;
  client_nickname: string | null;
  client_vat_number: string | null;
  client_doy: string | null;
  client_address: string | null;
  client_profession: string | null;
  client_phone: string | null;
}

/**
 * Vehicles matching a search term (plate or owner name/nickname), each with its
 * owner, capped so only a handful of rows travel to the client. The search runs
 * on the server so the whole table is never loaded — it stays fast as the
 * workshop's records grow to many thousands of cars.
 */
export async function searchServiceTargets(db: Db, userId: string, q: string, limit = 30): Promise<ServiceTarget[]> {
  const term = q.trim();
  if (!term) return [];
  const folded = `%${normalizeGreek(term)}%`;
  // Compare plates ignoring separators, matching the way they are typed/spoken.
  const plate = term.toUpperCase().replace(/[^\p{L}\p{N}]/gu, "");
  return db.query<ServiceTarget>(
    `select v.id, v.plate, v.make, v.model, v.vehicle_type, v.engine, v.vin, v.engine_no, v.year,
            v.client_id, c.name as client_name, c.nickname as client_nickname,
            c.vat_number as client_vat_number, c.doy as client_doy, c.address as client_address,
            c.profession as client_profession, c.phone as client_phone
     from vehicles v join clients c on c.id = v.client_id and c.user_id = v.user_id
     where v.user_id = $1
       and (${sqlFold("c.name")} like $2 or ${sqlFold("coalesce(c.nickname, '')")} like $2
            or ($3 <> '' and ${sqlPlate("v.plate")} like '%' || $3 || '%'))
     order by c.name, v.plate
     limit $4`,
    [userId, folded, plate, Math.min(Math.max(limit, 1), 50)],
  );
}

export async function createVehicle(db: Db, userId: string, data: VehicleInput): Promise<Vehicle> {
  const v = clean(data);
  if (!(await clientExists(db, userId, v.client_id))) throw new VehicleError("Ο πελάτης δεν βρέθηκε.");
  const [row] = await db.query<Vehicle>(
    `insert into vehicles (user_id, client_id, plate, make, model, vehicle_type, engine, vin, engine_no, year, notes)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning ${COLUMNS}`,
    [userId, v.client_id, v.plate, v.make, v.model, v.vehicle_type, v.engine, v.vin, v.engine_no, v.year, v.notes],
  );
  return row!;
}

/** Updates a vehicle's writable fields. Fields left undefined keep their value. The owning client never changes. */
export async function updateVehicle(db: Db, userId: string, id: string, data: Partial<VehicleInput>): Promise<Vehicle | null> {
  const current = await getVehicle(db, userId, id);
  if (!current) return null;
  const v = clean({
    client_id: current.client_id,
    plate: data.plate ?? current.plate,
    make: data.make !== undefined ? data.make : current.make,
    model: data.model !== undefined ? data.model : current.model,
    vehicle_type: data.vehicle_type !== undefined ? data.vehicle_type : current.vehicle_type,
    engine: data.engine !== undefined ? data.engine : current.engine,
    vin: data.vin !== undefined ? data.vin : current.vin,
    engine_no: data.engine_no !== undefined ? data.engine_no : current.engine_no,
    year: data.year !== undefined ? data.year : current.year,
    notes: data.notes !== undefined ? data.notes : current.notes,
  });
  const [row] = await db.query<Vehicle>(
    `update vehicles set plate = $3, make = $4, model = $5, vehicle_type = $6, engine = $7, vin = $8, engine_no = $9, year = $10, notes = $11, updated_at = now()
     where user_id = $1 and id = $2 returning ${COLUMNS}`,
    [userId, id, v.plate, v.make, v.model, v.vehicle_type, v.engine, v.vin, v.engine_no, v.year, v.notes],
  );
  return row ?? null;
}

export async function deleteVehicle(db: Db, userId: string, id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const rows = await db.query(`delete from vehicles where user_id = $1 and id = $2 returning id`, [userId, id]);
  return rows.length > 0;
}
