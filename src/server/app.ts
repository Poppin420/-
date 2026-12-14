import { DateTime } from "luxon";
import type { AppContext } from "./context";
import {
  authenticate,
  clearSessionCookie,
  createSession,
  destroySession,
  login,
  sessionCookie,
  signup,
  type SessionUser,
} from "../auth/auth";
import { parseCommand, MAX_TRANSCRIPT_CHARS, type ParseResult } from "../intent-parsing";
import { MAX_AUDIO_BYTES } from "../transcription/groqWhisper";
import { CardInput, executeCard, previewCard, rebuildCard, type CardPreview } from "../actions/actions";
import { cancelAppointment, getAppointment, listAppointments } from "../calendar/appointments";
import { disconnect, finishConnect, isConnected, startConnect, syncToGoogle } from "../calendar/google";
import { createClient, getClient, listClients, searchClients, updateClient, ClientError } from "../clients/clients";
import { createManualInvoice, ManualInvoiceError } from "../invoicing/manual";
import {
  createVehicle,
  deleteVehicle,
  findVehiclesByPlate,
  getVehicle,
  searchServiceTargets,
  listVehicles,
  updateVehicle,
  VehicleError,
} from "../vehicles/vehicles";
import {
  createServiceItem,
  deleteServiceItem,
  listServiceItems,
  updateServiceItem,
  ServiceItemError,
} from "../vehicles/serviceItems";
import {
  createServiceRecord,
  deleteServiceRecord,
  listServiceRecords,
  updateServiceRecord,
  ServiceRecordError,
} from "../vehicles/serviceRecords";
import { importGarage, type ImportRow } from "../vehicles/garageImport";
import { importServiceHistory, type ServiceHistoryRow } from "../vehicles/serviceHistoryImport";
import { ZONE } from "../intent-parsing/greekDate";
import { verifyPassword } from "../security/password";
import { exportUserData } from "../privacy/privacy";
import { BusinessProfile, loadProfile, profileIssues, saveProfile } from "../invoicing/profile";
import { deleteDraft, getInvoice, issueChecks, listInvoices, type InvoiceStatus } from "../invoicing/invoices";
import { credentialStatus, deleteCredentials, saveCredentials, CredentialsError } from "../aade/credentials";
import { SPEC, specReady } from "../aade/spec";
import { issueInvoice, IssueError } from "../aade/issue";
import { XsdValidationError } from "../aade/validate";

type Handler = (req: Request, ctx: AppContext, user: SessionUser | null, params: Record<string, string>) => Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  auth: boolean;
  handler: Handler;
}

const routes: Route[] = [];
function route(method: string, path: string, auth: boolean, handler: Handler) {
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, k: string) => (keys.push(k), "([^/]+)"))}$`);
  routes.push({ method, pattern, keys, auth, handler });
}

/** Single entry point for all /api routes. */
export function createApp(ctx: AppContext): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url);
    const match = routes
      .map((r) => ({ r, m: r.method === req.method ? r.pattern.exec(url.pathname) : null }))
      .find((x) => x.m);
    if (!match) {
      const exists = routes.some((r) => r.pattern.test(url.pathname));
      return error(exists ? 405 : 404, exists ? "Μη επιτρεπτή μέθοδος." : "Δεν βρέθηκε.");
    }
    if (req.method !== "GET" && !sameOrigin(req, ctx)) return error(403, "Μη επιτρεπτή προέλευση αιτήματος.");
    try {
      const user = await authenticate(ctx, req);
      if (match.r.auth && !user) return error(401, "Απαιτείται σύνδεση.");
      const params = Object.fromEntries(match.r.keys.map((k, i) => [k, decodeURIComponent(match.m![i + 1]!)]));
      return await match.r.handler(req, ctx, user, params);
    } catch (e) {
      console.error(JSON.stringify({ stage: "api", path: url.pathname, kind: (e as Error).name }));
      return error(500, "Κάτι πήγε στραβά. Δοκίμασε ξανά.");
    }
  };
}

/** Browsers send Origin on cross-site POSTs; reject any that is not ours. */
function sameOrigin(req: Request, ctx: AppContext): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  return origin === (ctx.config.baseUrl ?? new URL(req.url).origin);
}

// --- auth -------------------------------------------------------------------

route("POST", "/api/auth/signup", false, async (req, ctx) => {
  const body = await readJson(req);
  const r = await signup(ctx, str(body.email), str(body.password), str(body.signupCode));
  if (!r.ok) return error(r.status, r.message);
  return withSession(ctx, r.userId, 201);
});

route("POST", "/api/auth/login", false, async (req, ctx) => {
  const body = await readJson(req);
  const r = await login(ctx, str(body.email), str(body.password));
  if (!r.ok) return error(r.status, r.message);
  return withSession(ctx, r.userId, 200);
});

route("POST", "/api/auth/logout", false, async (req, ctx) => {
  await destroySession(ctx, req);
  return json(200, { ok: true }, { "Set-Cookie": clearSessionCookie(ctx) });
});

route("GET", "/api/auth/me", true, async (_req, ctx, user) =>
  json(200, { user, google: { available: !!ctx.config.google, connected: await isConnected(ctx, user!.id) } }),
);

async function withSession(ctx: AppContext, userId: string, status: number): Promise<Response> {
  const token = await createSession(ctx, userId);
  return json(status, { ok: true }, { "Set-Cookie": sessionCookie(ctx, token) });
}

// --- voice and text commands ------------------------------------------------

route("POST", "/api/voice", true, async (req, ctx, user) => {
  if (!ctx.transcribe || !ctx.llm) return error(503, "Η φωνητική υπηρεσία δεν έχει ρυθμιστεί.");
  if (Number(req.headers.get("content-length") ?? "0") > MAX_AUDIO_BYTES + 64 * 1024) {
    return error(413, "Η ηχογράφηση είναι πολύ μεγάλη. Δοκίμασε κάτι συντομότερο.");
  }
  let audio: Blob | null = null;
  try {
    const entry = (await req.formData()).get("audio");
    audio = entry instanceof Blob ? entry : null;
  } catch {
    return error(400, "Μη έγκυρο αίτημα ήχου.");
  }
  if (!audio || audio.size === 0) return error(400, "Δεν λήφθηκε ήχος.");
  if (audio.size > MAX_AUDIO_BYTES) return error(413, "Η ηχογράφηση είναι πολύ μεγάλη. Δοκίμασε κάτι συντομότερο.");

  let transcript: string;
  try {
    transcript = await ctx.transcribe(audio, filenameFor(audio.type));
  } catch (e) {
    logFailure("transcription", e);
    return error(502, "Η μεταγραφή απέτυχε. Δοκίμασε ξανά.");
  } finally {
    audio = null; // audio is never stored
  }
  if (transcript.length === 0) return error(422, "Δεν αναγνωρίστηκε ομιλία. Δοκίμασε ξανά πιο κοντά στο μικρόφωνο.");
  return parseAndPreview(ctx, user!, transcript);
});

route("POST", "/api/parse", true, async (req, ctx, user) => {
  if (!ctx.llm) return error(503, "Η υπηρεσία ανάλυσης δεν έχει ρυθμιστεί.");
  const text = (await readJson(req)).text;
  if (typeof text !== "string" || text.trim().length === 0) return error(400, "Το κείμενο είναι κενό.");
  if (text.length > MAX_TRANSCRIPT_CHARS) return error(413, "Το κείμενο είναι πολύ μεγάλο.");
  return parseAndPreview(ctx, user!, text);
});

export interface CommandResponse extends Omit<ParseResult, "cards"> {
  previews: CardPreview[];
}

async function parseAndPreview(ctx: AppContext, user: SessionUser, transcript: string): Promise<Response> {
  let parsed: ParseResult;
  try {
    parsed = await parseCommand(transcript, ctx.llm!, ctx.now());
  } catch (e) {
    logFailure("intent", e);
    return json(502, { error: "Δεν μπόρεσα να καταλάβω την εντολή. Διόρθωσε το κείμενο και δοκίμασε ξανά.", transcript });
  }
  const previews = [];
  for (const card of parsed.cards) previews.push(await previewCard(ctx, user.id, card));
  const body: CommandResponse = { transcript: parsed.transcript, unrecognized: parsed.unrecognized, previews };
  return json(200, body);
}

// --- card preview / execution -----------------------------------------------

route("POST", "/api/actions/preview", true, async (req, ctx, user) => {
  const input = CardInput.safeParse(await readJson(req));
  if (!input.success) return error(400, "Μη έγκυρη κάρτα.");
  const card = rebuildCard(input.data, ctx.now());
  return json(200, await previewCard(ctx, user!.id, card, input.data.choices));
});

route("POST", "/api/actions/execute", true, async (req, ctx, user) => {
  const input = CardInput.safeParse(await readJson(req));
  if (!input.success) return error(400, "Μη έγκυρη κάρτα.");
  const outcome = await executeCard(ctx, user!.id, input.data);
  switch (outcome.kind) {
    case "done":
      return json(200, outcome.result);
    case "not_ready":
      return json(422, { error: "Η κάρτα έχει ακόμη ερωτήσεις χωρίς απάντηση.", preview: outcome.preview });
    case "blocked":
      return json(409, { error: outcome.preview.context.blockers.join(" "), preview: outcome.preview });
    case "conflict":
      return json(409, { error: outcome.message, preview: outcome.preview });
  }
});

// --- calendar ---------------------------------------------------------------

route("GET", "/api/appointments", true, async (req, ctx, user) => {
  const url = new URL(req.url);
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? from;
  const f = DateTime.fromISO(from, { zone: ZONE });
  const t = DateTime.fromISO(to, { zone: ZONE });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || !f.isValid || !t.isValid || t < f) {
    return error(400, "Μη έγκυρο διάστημα ημερομηνιών.");
  }
  if (t.diff(f, "days").days > 62) return error(400, "Το διάστημα είναι πολύ μεγάλο.");
  return json(200, { appointments: await listAppointments(ctx.db, user!.id, from, to) });
});

route("POST", "/api/appointments/:id/cancel", true, async (_req, ctx, user, { id }) => {
  const cancelled = await cancelAppointment(ctx.db, user!.id, id!);
  if (!cancelled) return error(404, "Το ραντεβού δεν βρέθηκε ή έχει ήδη ακυρωθεί.");
  cancelled.google_sync_status = await syncToGoogle(ctx, user!.id, cancelled);
  return json(200, { appointment: cancelled });
});

route("POST", "/api/appointments/:id/sync", true, async (_req, ctx, user, { id }) => {
  const appointment = await getAppointment(ctx.db, user!.id, id!);
  if (!appointment) return error(404, "Το ραντεβού δεν βρέθηκε.");
  appointment.google_sync_status = await syncToGoogle(ctx, user!.id, appointment);
  return json(200, { appointment });
});

route("GET", "/api/clients", true, async (_req, ctx, user) => json(200, { clients: await listClients(ctx.db, user!.id) }));

// Server-side client search (name, nickname, VAT, phone, or a car's plate) for the home hub.
route("GET", "/api/clients/search", true, async (req, ctx, user) => {
  const q = new URL(req.url).searchParams.get("q") ?? "";
  return json(200, { clients: await searchClients(ctx.db, user!.id, q) });
});

// A field is updated when it is a string (or null to clear it), left as-is when absent.
const optField = (v: unknown): string | null | undefined => (typeof v === "string" ? v : v === null ? null : undefined);

// Like optField but also keeps numbers, for fields a client may send as number or string (year, odometer).
const numField = (v: unknown): number | string | null | undefined =>
  typeof v === "number" || typeof v === "string" ? v : v === null ? null : undefined;

route("POST", "/api/clients", true, async (req, ctx, user) => {
  const body = await readJson(req);
  try {
    const client = await createClient(ctx.db, user!.id, {
      name: str(body.name),
      nickname: optField(body.nickname),
      plate: optField(body.plate),
      vat_number: optField(body.vat_number),
      doy: optField(body.doy),
      address: optField(body.address),
      profession: optField(body.profession),
      phone: optField(body.phone),
      email: optField(body.email),
    });
    return json(201, { client });
  } catch (e) {
    if (e instanceof ClientError) return error(400, e.message);
    throw e;
  }
});

route("PUT", "/api/clients/:id", true, async (req, ctx, user, { id }) => {
  if (!(await getClient(ctx.db, user!.id, id!))) return error(404, "Ο πελάτης δεν βρέθηκε.");
  const body = await readJson(req);
  try {
    const client = await updateClient(ctx.db, user!.id, id!, {
      name: optField(body.name) ?? undefined,
      nickname: optField(body.nickname),
      plate: optField(body.plate),
      vat_number: optField(body.vat_number),
      doy: optField(body.doy),
      address: optField(body.address),
      profession: optField(body.profession),
      phone: optField(body.phone),
      email: optField(body.email),
    });
    return json(200, { client });
  } catch (e) {
    if (e instanceof ClientError) return error(400, e.message);
    throw e;
  }
});

// --- Vehicles -----------------------------------------------------------------

// Vehicles of one client. The client is named in the path so each list stays scoped.
route("GET", "/api/clients/:id/vehicles", true, async (_req, ctx, user, { id }) => {
  if (!(await getClient(ctx.db, user!.id, id!))) return error(404, "Ο πελάτης δεν βρέθηκε.");
  return json(200, { vehicles: await listVehicles(ctx.db, user!.id, id!) });
});

route("POST", "/api/clients/:id/vehicles", true, async (req, ctx, user, { id }) => {
  if (!(await getClient(ctx.db, user!.id, id!))) return error(404, "Ο πελάτης δεν βρέθηκε.");
  const body = await readJson(req);
  try {
    const vehicle = await createVehicle(ctx.db, user!.id, {
      client_id: id!,
      plate: str(body.plate),
      make: optField(body.make),
      model: optField(body.model),
      vehicle_type: optField(body.vehicle_type),
      engine: optField(body.engine),
      vin: optField(body.vin),
      engine_no: optField(body.engine_no),
      year: numField(body.year),
      notes: optField(body.notes),
    });
    return json(201, { vehicle });
  } catch (e) {
    if (e instanceof VehicleError) return error(400, e.message);
    throw e;
  }
});

// Search vehicles by plate or owner for the quick service-entry picker. Server-side
// so only matches are returned — the whole table never loads, however large it gets.
route("GET", "/api/service-targets", true, async (req, ctx, user) => {
  const q = new URL(req.url).searchParams.get("q") ?? "";
  return json(200, { targets: await searchServiceTargets(ctx.db, user!.id, q) });
});

// Find a vehicle by (spoken or typed) plate, across every client — for voice matching.
route("GET", "/api/vehicles", true, async (req, ctx, user) => {
  const q = new URL(req.url).searchParams.get("plate") ?? "";
  return json(200, { vehicles: q.trim() ? await findVehiclesByPlate(ctx.db, user!.id, q) : [] });
});

route("PUT", "/api/vehicles/:id", true, async (req, ctx, user, { id }) => {
  const body = await readJson(req);
  try {
    const vehicle = await updateVehicle(ctx.db, user!.id, id!, {
      plate: optField(body.plate) ?? undefined,
      make: optField(body.make),
      model: optField(body.model),
      vehicle_type: optField(body.vehicle_type),
      engine: optField(body.engine),
      vin: optField(body.vin),
      engine_no: optField(body.engine_no),
      year: numField(body.year),
      notes: optField(body.notes),
    });
    if (!vehicle) return error(404, "Το όχημα δεν βρέθηκε.");
    return json(200, { vehicle });
  } catch (e) {
    if (e instanceof VehicleError) return error(400, e.message);
    throw e;
  }
});

route("DELETE", "/api/vehicles/:id", true, async (_req, ctx, user, { id }) =>
  (await deleteVehicle(ctx.db, user!.id, id!)) ? json(200, { ok: true }) : error(404, "Το όχημα δεν βρέθηκε."),
);

// --- Service checklist (configurable per workshop) ----------------------------

route("GET", "/api/service-items", true, async (req, ctx, user) => {
  const activeOnly = new URL(req.url).searchParams.get("active") === "1";
  return json(200, { items: await listServiceItems(ctx.db, user!.id, { activeOnly }) });
});

route("POST", "/api/service-items", true, async (req, ctx, user) => {
  const body = await readJson(req);
  try {
    const item = await createServiceItem(ctx.db, user!.id, { label: str(body.label), category: optField(body.category) });
    return json(201, { item });
  } catch (e) {
    if (e instanceof ServiceItemError) return error(400, e.message);
    throw e;
  }
});

route("PUT", "/api/service-items/:id", true, async (req, ctx, user, { id }) => {
  const body = await readJson(req);
  try {
    const item = await updateServiceItem(ctx.db, user!.id, id!, {
      label: optField(body.label) ?? undefined,
      category: optField(body.category),
      position: typeof body.position === "number" ? body.position : undefined,
      active: typeof body.active === "boolean" ? body.active : undefined,
    });
    if (!item) return error(404, "Η εργασία δεν βρέθηκε.");
    return json(200, { item });
  } catch (e) {
    if (e instanceof ServiceItemError) return error(400, e.message);
    throw e;
  }
});

route("DELETE", "/api/service-items/:id", true, async (_req, ctx, user, { id }) =>
  (await deleteServiceItem(ctx.db, user!.id, id!)) ? json(200, { ok: true }) : error(404, "Η εργασία δεν βρέθηκε."),
);

// --- Service history per vehicle ----------------------------------------------

route("GET", "/api/vehicles/:id/services", true, async (_req, ctx, user, { id }) => {
  if (!(await getVehicle(ctx.db, user!.id, id!))) return error(404, "Το όχημα δεν βρέθηκε.");
  return json(200, { records: await listServiceRecords(ctx.db, user!.id, id!) });
});

route("POST", "/api/vehicles/:id/services", true, async (req, ctx, user, { id }) => {
  if (!(await getVehicle(ctx.db, user!.id, id!))) return error(404, "Το όχημα δεν βρέθηκε.");
  const body = await readJson(req);
  try {
    const record = await createServiceRecord(ctx.db, user!.id, id!, {
      serviced_on: optField(body.serviced_on),
      exit_on: optField(body.exit_on),
      odometer: numField(body.odometer),
      work_type: optField(body.work_type),
      items: body.items,
      notes: optField(body.notes),
      amount: numField(body.amount),
    });
    return json(201, { record });
  } catch (e) {
    if (e instanceof ServiceRecordError) return error(400, e.message);
    throw e;
  }
});

route("PUT", "/api/services/:id", true, async (req, ctx, user, { id }) => {
  const body = await readJson(req);
  try {
    const record = await updateServiceRecord(ctx.db, user!.id, id!, {
      serviced_on: optField(body.serviced_on),
      exit_on: optField(body.exit_on),
      odometer: numField(body.odometer),
      work_type: optField(body.work_type),
      items: body.items !== undefined ? body.items : undefined,
      notes: optField(body.notes),
      amount: numField(body.amount),
    });
    if (!record) return error(404, "Η εγγραφή δεν βρέθηκε.");
    return json(200, { record });
  } catch (e) {
    if (e instanceof ServiceRecordError) return error(400, e.message);
    throw e;
  }
});

route("DELETE", "/api/services/:id", true, async (_req, ctx, user, { id }) =>
  (await deleteServiceRecord(ctx.db, user!.id, id!)) ? json(200, { ok: true }) : error(404, "Η εγγραφή δεν βρέθηκε."),
);

// --- Import existing workshop records (clients + vehicles) --------------------
// One row is one car. Local data only; this never contacts AADE.
const MAX_IMPORT_ROWS = 20000;

route("POST", "/api/import/garage", true, async (req, ctx, user) => {
  const body = await readJson(req);
  if (!Array.isArray(body.rows)) return error(400, "Λείπουν οι γραμμές προς εισαγωγή.");
  if (body.rows.length > MAX_IMPORT_ROWS) return error(400, `Πολλές γραμμές (όριο ${MAX_IMPORT_ROWS}). Χώρισε το αρχείο.`);
  const rows = (body.rows as unknown[]).map((r): ImportRow => {
    const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const field = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : o[k] == null ? undefined : String(o[k]));
    return {
      name: field("name"),
      nickname: field("nickname"),
      vat_number: field("vat_number"),
      doy: field("doy"),
      address: field("address"),
      profession: field("profession"),
      phone: field("phone"),
      email: field("email"),
      plate: field("plate"),
      make: field("make"),
      model: field("model"),
      vehicle_type: field("vehicle_type"),
      engine: field("engine"),
      vin: field("vin"),
      engine_no: field("engine_no"),
      year: field("year"),
      notes: field("notes"),
    };
  });
  const summary = await importGarage(ctx.db, user!.id, rows);
  return json(200, { summary });
});

// Import historical service records, matched to vehicles by plate.
route("POST", "/api/import/service", true, async (req, ctx, user) => {
  const body = await readJson(req);
  if (!Array.isArray(body.rows)) return error(400, "Λείπουν οι γραμμές προς εισαγωγή.");
  if (body.rows.length > MAX_IMPORT_ROWS) return error(400, `Πολλές γραμμές (όριο ${MAX_IMPORT_ROWS}). Χώρισε το αρχείο.`);
  const rows = (body.rows as unknown[]).map((r): ServiceHistoryRow => {
    const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const field = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : o[k] == null ? undefined : String(o[k]));
    return {
      plate: field("plate") ?? "",
      serviced_on: field("serviced_on"),
      exit_on: field("exit_on"),
      odometer: field("odometer"),
      work_type: field("work_type"),
      items: Array.isArray(o.items) ? o.items : field("items"),
      notes: field("notes"),
      amount: field("amount"),
    };
  });
  const summary = await importServiceHistory(ctx.db, user!.id, rows);
  return json(200, { summary });
});

// --- Export to CSV (to carry the shop's data to another computer) --------------
const csvCell = (v: unknown): string => {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvResponse = (filename: string, header: string[], rows: Array<Array<unknown>>): Response => {
  const body = "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  return new Response(body, { status: 200, headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${filename}"` } });
};
const isoDay = (v: unknown): string => (v == null ? "" : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

route("GET", "/api/export/clients.csv", true, async (_req, ctx, user) => {
  const rows = await ctx.db.query<{ name: string; vat_number: string | null; doy: string | null; address: string | null; profession: string | null; phone: string | null; plate: string | null; make: string | null; model: string | null; vehicle_type: string | null; engine: string | null; vin: string | null; engine_no: string | null }>(
    `select c.name, c.vat_number, c.doy, c.address, c.profession, c.phone,
            v.plate, v.make, v.model, v.vehicle_type, v.engine, v.vin, v.engine_no
     from clients c left join vehicles v on v.client_id = c.id and v.user_id = c.user_id
     where c.user_id = $1 order by c.name, v.plate`,
    [user!.id],
  );
  const header = ["Όνομα πελάτη", "ΑΦΜ", "ΔΟΥ", "Διεύθυνση", "Επάγγελμα", "Τηλέφωνο", "Πινακίδα", "Μάρκα", "Μοντέλο", "Τύπος", "Κυβικά", "Αρ. πλαισίου", "Αριθμός κινητήρα"];
  const data = rows.map((r) => [r.name, r.vat_number, r.doy, r.address, r.profession, r.phone, r.plate, r.make, r.model, r.vehicle_type, r.engine, r.vin, r.engine_no]);
  return csvResponse("pelates.csv", header, data);
});

route("GET", "/api/export/history.csv", true, async (_req, ctx, user) => {
  const rows = await ctx.db.query<{ plate: string; serviced_on: unknown; exit_on: unknown; odometer: number | null; work_type: string | null; items: unknown; notes: string | null; amount: string | null }>(
    `select v.plate, s.serviced_on, s.exit_on, s.odometer, s.work_type, s.items, s.notes, s.amount
     from service_records s join vehicles v on v.id = s.vehicle_id and v.user_id = s.user_id
     where s.user_id = $1 order by v.plate, s.serviced_on`,
    [user!.id],
  );
  const header = ["ΠΙΝΑΚΙΔΑ", "ΗΜΕΡΟΜΗΝΙΑ", "ΗΜΕΡΟΜΗΝΙΑ ΕΞΟΔΟΥ", "ΧΙΛΙΟΜΕΤΡΑ", "ΕΙΔΟΣ ΕΡΓΑΣΙΑΣ", "ΕΡΓΑΣΙΕΣ", "ΣΗΜΕΙΩΣΕΙΣ", "ΧΡΕΩΣΗ"];
  const data = rows.map((r) => [r.plate, isoDay(r.serviced_on), isoDay(r.exit_on), r.odometer ?? "", r.work_type, Array.isArray(r.items) ? r.items.join(";") : "", r.notes, r.amount]);
  return csvResponse("istoriko.csv", header, data);
});

// --- Google Calendar ----------------------------------------------------------

route("POST", "/api/google/connect", true, async (_req, ctx, user) => {
  if (!ctx.config.google) return error(503, "Η σύνδεση με Google Calendar δεν έχει ρυθμιστεί.");
  return json(200, { url: await startConnect(ctx, user!.id) });
});

route("GET", "/api/google/callback", true, async (req, ctx, user) => {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  let outcome = "error";
  if (code && state && ctx.config.google) {
    try {
      await finishConnect(ctx, user!.id, state, code);
      outcome = "connected";
    } catch (e) {
      logFailure("google-connect", e);
    }
  }
  return new Response(null, { status: 303, headers: { Location: `/#/settings?google=${outcome}`, "Cache-Control": "no-store" } });
});

route("POST", "/api/google/disconnect", true, async (_req, ctx, user) => {
  await disconnect(ctx, user!.id);
  return json(200, { ok: true });
});

// --- business profile ------------------------------------------------------------

function specInfo() {
  return { version: SPEC.version, verified: specReady() };
}

route("GET", "/api/profile", true, async (_req, ctx, user) => {
  const profile = await loadProfile(ctx.db, user!.id);
  return json(200, { profile, issues: profileIssues(profile), spec: specInfo() });
});

route("PUT", "/api/profile", true, async (req, ctx, user) => {
  const parsed = BusinessProfile.safeParse(await readJson(req));
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return error(400, `Μη έγκυρο προφίλ${first ? ` (${first.path.join(".")}: ${first.message})` : ""}.`);
  }
  await saveProfile(ctx.db, user!.id, parsed.data);
  return json(200, { profile: parsed.data, issues: profileIssues(parsed.data), spec: specInfo() });
});

// --- AADE connection ----------------------------------------------------------------

function envParam(env: string | undefined): "test" | "prod" | null {
  return env === "test" || env === "prod" ? env : null;
}

route("GET", "/api/aade/credentials", true, async (_req, ctx, user) =>
  json(200, { credentials: await credentialStatus(ctx, user!.id), encryptionConfigured: !!ctx.config.secretBox, spec: specInfo() }),
);

route("PUT", "/api/aade/credentials/:env", true, async (req, ctx, user, { env }) => {
  const environment = envParam(env);
  if (!environment) return error(404, "Άγνωστο περιβάλλον.");
  const body = await readJson(req);
  // Production keys need an explicit, separate confirmation (the UI shows a warning first).
  if (environment === "prod" && body.confirmProduction !== true) {
    return error(400, "Για το πραγματικό περιβάλλον απαιτείται ρητή επιβεβαίωση.");
  }
  try {
    await saveCredentials(ctx, user!.id, environment, { username: str(body.username), subscriptionKey: str(body.subscriptionKey) });
  } catch (e) {
    if (e instanceof CredentialsError) {
      return error(e.message.includes("encryption") ? 503 : 400, e.message.includes("encryption") ? "Η κρυπτογράφηση δεν έχει ρυθμιστεί στον server." : "Μη έγκυρα στοιχεία σύνδεσης.");
    }
    throw e;
  }
  return json(200, { credentials: await credentialStatus(ctx, user!.id) });
});

route("DELETE", "/api/aade/credentials/:env", true, async (_req, ctx, user, { env }) => {
  const environment = envParam(env);
  if (!environment) return error(404, "Άγνωστο περιβάλλον.");
  await deleteCredentials(ctx, user!.id, environment);
  return json(200, { credentials: await credentialStatus(ctx, user!.id) });
});

route("POST", "/api/aade/test/:env", true, async () =>
  // TODO(spec): call a read-only myDATA endpoint once the official specification is loaded.
  error(503, "Η δοκιμή σύνδεσης ενεργοποιείται όταν φορτωθεί και επαληθευτεί η επίσημη προδιαγραφή myDATA."),
);

// --- invoices ---------------------------------------------------------------------

const INVOICE_STATUSES = new Set<InvoiceStatus>(["draft", "sending", "issued", "rejected", "unknown", "cancelled"]);

route("GET", "/api/invoices", true, async (req, ctx, user) => {
  const q = new URL(req.url).searchParams;
  const statusParam = q.get("status");
  const status = statusParam && INVOICE_STATUSES.has(statusParam as InvoiceStatus) ? (statusParam as InvoiceStatus) : undefined;
  const result = await listInvoices(ctx.db, user!.id, {
    search: q.get("q") ?? undefined,
    status,
    limit: Number(q.get("limit")) || undefined,
    offset: Number(q.get("offset")) || undefined,
  });
  return json(200, result);
});

// Create a one-line invoice/receipt draft from a plain form (no voice, no parser).
route("POST", "/api/invoices", true, async (req, ctx, user) => {
  const body = await readJson(req);
  try {
    const result = await createManualInvoice(ctx.db, user!.id, {
      client_id: str(body.client_id),
      description: str(body.description),
      amount: str(body.amount),
      quantity: optField(body.quantity) || undefined,
      price_basis: body.price_basis === "without_vat" ? "without_vat" : "with_vat",
      documentTypeId: optField(body.documentTypeId) || undefined,
      lineVatCategoryId: optField(body.lineVatCategoryId) || undefined,
    });
    if (!result) return error(404, "Ο πελάτης δεν βρέθηκε.");
    return json(result.invoice ? 201 : 200, result);
  } catch (e) {
    if (e instanceof ManualInvoiceError) return error(400, e.message);
    throw e;
  }
});

route("GET", "/api/invoices/:id", true, async (_req, ctx, user, { id }) => {
  const invoice = await getInvoice(ctx.db, user!.id, id!);
  if (!invoice) return error(404, "Το παραστατικό δεν βρέθηκε.");
  const profile = await loadProfile(ctx.db, user!.id);
  const checks = invoice.status === "draft" ? await issueChecks(ctx, user!.id, invoice, profile, { environment: "prod" }) : [];
  return json(200, { invoice, issuer: issuerOf(profile), checks });
});

route("POST", "/api/invoices/:id/delete", true, async (_req, ctx, user, { id }) => {
  if (!(await deleteDraft(ctx.db, user!.id, id!))) return error(409, "Μόνο προσχέδια διαγράφονται. Τα εκδοθέντα ακυρώνονται.");
  return json(200, { ok: true });
});

route("POST", "/api/invoices/:id/issue", true, async (req, ctx, user, { id }) => {
  const body = await readJson(req);
  // Issuing needs an explicit button press in the UI, never a voice "yes".
  if (body.confirm !== true) return error(400, "Απαιτείται ρητή επιβεβαίωση με το κουμπί «Έκδοση».");
  const invoice = await getInvoice(ctx.db, user!.id, id!);
  if (!invoice) return error(404, "Το παραστατικό δεν βρέθηκε.");
  const profile = await loadProfile(ctx.db, user!.id);
  const checks = await issueChecks(ctx, user!.id, invoice, profile, {
    environment: "prod",
    issueDate: typeof body.issueDate === "string" ? body.issueDate : undefined,
  });
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) return json(409, { error: failed.map((c) => c.message).join(" "), checks });
  // Payment method is mandatory for myDATA (required for retail types; AADE error 204).
  const paymentType = typeof body.paymentMethod === "string" ? body.paymentMethod : undefined;
  if (!paymentType || !/^[1-8]$/.test(paymentType)) return error(400, "Διάλεξε τρόπο πληρωμής.");
  try {
    const result = await issueInvoice(ctx, user!.id, invoice, profile, {
      environment: "prod",
      issueDate: typeof body.issueDate === "string" ? body.issueDate : undefined,
      paymentMethod: { type: paymentType },
    });
    const updated = await getInvoice(ctx.db, user!.id, id!);
    // issued -> 200, explicit rejection -> 409, unknown (timeout/network) -> 202 pending.
    const status = result.status === "issued" ? 200 : result.status === "rejected" ? 409 : 202;
    return json(status, { status: result.status, mark: result.mark, uid: result.uid, errors: result.errors, invoice: updated });
  } catch (e) {
    if (e instanceof IssueError) return error(e.kind === "numbering" ? 409 : 400, e.message);
    if (e instanceof XsdValidationError) return error(500, "Το παραγόμενο XML δεν περνά τον έλεγχο XSD· δεν στάλθηκε τίποτα στην ΑΑΔΕ.");
    throw e;
  }
});

function issuerOf(p: BusinessProfile) {
  return { afm: p.afm, legal_name: p.legal_name, trade_name: p.trade_name, doy: p.doy, address: p.address, branch: p.branch, activity: p.activity };
}

// --- account / GDPR -----------------------------------------------------------

route("GET", "/api/account/export", true, async (_req, ctx, user) => {
  const data = await exportUserData(ctx.db, user!.id);
  return new Response(JSON.stringify(data, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": 'attachment; filename="ta-dedomena-mou.json"',
      "Cache-Control": "no-store",
    },
  });
});

route("POST", "/api/account/delete", true, async (req, ctx, user) => {
  const password = str((await readJson(req)).password);
  const [row] = await ctx.db.query<{ password_hash: string }>("select password_hash from users where id = $1", [user!.id]);
  if (!row || !(await verifyPassword(password, row.password_hash))) return error(403, "Λάθος κωδικός.");
  const sent = await ctx.db.query("select 1 from invoices where user_id = $1 and status <> 'draft' and status <> 'rejected' limit 1", [user!.id]);
  if (sent.length > 0) {
    // TODO(legal): define the retention process for issued tax documents with a lawyer/accountant.
    return error(409, "Ο λογαριασμός έχει παραστατικά που στάλθηκαν στην ΑΑΔΕ και πρέπει να διατηρηθούν βάσει φορολογικής νομοθεσίας. Επικοινώνησε μαζί μας για τη διαγραφή.");
  }
  await disconnect(ctx, user!.id).catch(() => {});
  await ctx.db.query("delete from users where id = $1", [user!.id]);
  return json(200, { ok: true }, { "Set-Cookie": clearSessionCookie(ctx) });
});

// --- helpers ------------------------------------------------------------------

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function filenameFor(mime: string): string {
  if (mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac")) return "audio.m4a";
  if (mime.includes("ogg")) return "audio.ogg";
  if (mime.includes("wav")) return "audio.wav";
  if (mime.includes("mpeg")) return "audio.mp3";
  return "audio.webm";
}

/** Logs only the stage, error class and HTTP status: never transcripts, audio, tokens or keys. */
function logFailure(stage: string, e: unknown): void {
  const err = e as { name?: string; status?: number };
  console.error(JSON.stringify({ stage, kind: err.name ?? "Error", status: err.status }));
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function error(status: number, message: string): Response {
  return json(status, { error: message });
}
