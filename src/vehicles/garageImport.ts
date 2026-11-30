import type { Db } from "../db/db";
import { normalizeGreek } from "../intent-parsing/greekText";
import { normalizePlate } from "./vehicles";

/**
 * One imported row from the workshop's existing records (e.g. a Microsoft Access
 * export): one row is one car, carrying both the owner's details and the car's.
 * Importing only populates local clients and vehicles — nothing is ever sent to
 * AADE.
 */
export interface ImportRow {
  name?: string;
  nickname?: string;
  vat_number?: string;
  doy?: string;
  address?: string;
  profession?: string;
  phone?: string;
  email?: string;
  plate?: string;
  make?: string;
  model?: string;
  vehicle_type?: string;
  engine?: string;
  vin?: string;
  engine_no?: string;
  year?: string;
  notes?: string;
}

export interface ImportSummary {
  clientsCreated: number;
  clientsMatched: number;
  vehiclesCreated: number;
  vehiclesUpdated: number;
  vehiclesSkipped: number;
  rowsSkipped: number;
}

const s = (v: string | undefined, max: number): string | null => {
  const t = v?.trim();
  return t ? t.slice(0, max) : null;
};

/** A client dedup key: normalized name plus VAT (VAT distinguishes namesakes). */
function clientKey(name: string, vat: string | null): string {
  return `${normalizeGreek(name).replace(/\s+/g, " ").trim()}|${vat ?? ""}`;
}

function parseYear(v: string | undefined): number | null {
  const n = Math.trunc(Number((v ?? "").trim()));
  return Number.isFinite(n) && n >= 1900 && n <= 2100 ? n : null;
}

/**
 * Imports rows into clients and vehicles, de-duplicating as it goes: rows with
 * the same owner collapse onto one client, and a car already on file (same
 * plate for that client) is not added twice. Runs in a single transaction.
 */
export async function importGarage(db: Db, userId: string, rows: ImportRow[]): Promise<ImportSummary> {
  const summary: ImportSummary = { clientsCreated: 0, clientsMatched: 0, vehiclesCreated: 0, vehiclesUpdated: 0, vehiclesSkipped: 0, rowsSkipped: 0 };

  return db.transaction(async (tx) => {
    // Load existing clients once, keeping their fields so an import can backfill
    // blanks (ΔΟΥ, address, profession, phone) without overwriting filled values.
    type CliRow = { id: string; vat_number: string | null; doy: string | null; address: string | null; profession: string | null; phone: string | null };
    const existingClients = await tx.query<CliRow & { name: string }>(
      "select id, name, vat_number, doy, address, profession, phone from clients where user_id = $1",
      [userId],
    );
    const clientByKey = new Map<string, string>();
    const cliById = new Map<string, CliRow>();
    for (const c of existingClients) {
      clientByKey.set(clientKey(c.name, c.vat_number), c.id);
      cliById.set(c.id, { id: c.id, vat_number: c.vat_number, doy: c.doy, address: c.address, profession: c.profession, phone: c.phone });
    }
    const CLI_BACKFILL = ["vat_number", "doy", "address", "profession", "phone"] as const;

    // Index existing vehicles by owner+plate, keeping their current fields so an
    // import can backfill blanks (e.g. a VIN) without touching filled-in values.
    type VehRow = { id: string; make: string | null; model: string | null; vehicle_type: string | null; engine: string | null; vin: string | null; engine_no: string | null; year: number | null; notes: string | null };
    const vehByKey = new Map<string, VehRow>();
    const existingVehicles = await tx.query<VehRow & { client_id: string; plate: string }>(
      "select id, client_id, plate, make, model, vehicle_type, engine, vin, engine_no, year, notes from vehicles where user_id = $1",
      [userId],
    );
    const vehKey = (clientId: string, plate: string) => `${clientId}|${normalizePlate(plate)}`;
    for (const v of existingVehicles) {
      vehByKey.set(vehKey(v.client_id, v.plate), { id: v.id, make: v.make, model: v.model, vehicle_type: v.vehicle_type, engine: v.engine, vin: v.vin, engine_no: v.engine_no, year: v.year, notes: v.notes });
    }
    const BACKFILL = ["make", "model", "vehicle_type", "engine", "vin", "engine_no", "year", "notes"] as const;

    for (const row of rows) {
      const name = s(row.name, 200);
      const plate = row.plate?.trim().toUpperCase().slice(0, 20) || null;
      // A row with neither an owner name nor a plate carries nothing to import.
      if (!name && !plate) {
        summary.rowsSkipped++;
        continue;
      }

      const vat = /^[0-9]{9}$/.test((row.vat_number ?? "").trim()) ? row.vat_number!.trim() : null;
      // Without a name we cannot create a client; attach the car to a placeholder owner named by its plate.
      const effectiveName = name ?? `Όχημα ${plate}`;
      const key = clientKey(effectiveName, vat);

      const cli = {
        vat_number: vat,
        doy: s(row.doy, 80),
        address: s(row.address, 200),
        profession: s(row.profession, 120),
        phone: s(row.phone, 60),
      };
      let clientId = clientByKey.get(key);
      if (!clientId) {
        const [created] = await tx.query<{ id: string }>(
          `insert into clients (user_id, name, nickname, vat_number, doy, address, profession, phone, email, plate)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
          [userId, effectiveName, s(row.nickname, 80), cli.vat_number, cli.doy, cli.address, cli.profession, cli.phone, s(row.email, 120), plate],
        );
        clientId = created!.id;
        clientByKey.set(key, clientId);
        cliById.set(clientId, { id: clientId, ...cli });
        summary.clientsCreated++;
      } else {
        summary.clientsMatched++;
        // Backfill empty customer details on an existing client.
        const cur = cliById.get(clientId);
        if (cur) {
          const fill = CLI_BACKFILL.filter((f) => cur[f] == null && cli[f] != null);
          if (fill.length > 0) {
            await tx.query(
              `update clients set vat_number = coalesce(vat_number, $3), doy = coalesce(doy, $4),
                 address = coalesce(address, $5), profession = coalesce(profession, $6), phone = coalesce(phone, $7)
               where user_id = $1 and id = $2`,
              [userId, clientId, cli.vat_number, cli.doy, cli.address, cli.profession, cli.phone],
            );
            for (const f of fill) (cur[f] as CliRow[typeof f]) = cli[f];
          }
        }
      }

      if (!plate) continue;
      const incoming: VehRow = {
        id: "",
        make: s(row.make, 60),
        model: s(row.model, 60),
        vehicle_type: s(row.vehicle_type, 40),
        engine: s(row.engine, 40),
        vin: s(row.vin, 40),
        engine_no: s(row.engine_no, 40),
        year: parseYear(row.year),
        notes: s(row.notes, 2000),
      };
      const vKey = vehKey(clientId, plate);
      const existing = vehByKey.get(vKey);
      if (existing) {
        // Backfill only the fields that are still empty; never overwrite filled values.
        const toFill = BACKFILL.filter((f) => existing[f] == null && incoming[f] != null);
        if (toFill.length === 0) {
          summary.vehiclesSkipped++;
          continue;
        }
        await tx.query(
          `update vehicles set
             make = coalesce(make, $3), model = coalesce(model, $4), vehicle_type = coalesce(vehicle_type, $5),
             engine = coalesce(engine, $6), vin = coalesce(vin, $7), engine_no = coalesce(engine_no, $8),
             year = coalesce(year, $9), notes = coalesce(notes, $10), updated_at = now()
           where user_id = $1 and id = $2`,
          [userId, existing.id, incoming.make, incoming.model, incoming.vehicle_type, incoming.engine, incoming.vin, incoming.engine_no, incoming.year, incoming.notes],
        );
        for (const f of toFill) (existing[f] as VehRow[typeof f]) = incoming[f];
        summary.vehiclesUpdated++;
        continue;
      }
      const [created] = await tx.query<{ id: string }>(
        `insert into vehicles (user_id, client_id, plate, make, model, vehicle_type, engine, vin, engine_no, year, notes)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
        [userId, clientId, plate, incoming.make, incoming.model, incoming.vehicle_type, incoming.engine, incoming.vin, incoming.engine_no, incoming.year, incoming.notes],
      );
      vehByKey.set(vKey, { ...incoming, id: created!.id });
      summary.vehiclesCreated++;
    }

    return summary;
  });
}
