import type { Db } from "../db/db";
import { normalizeGreek, tokenize } from "../intent-parsing/greekText";

export interface Client {
  id: string;
  name: string;
  /** User-set nickname ("Γιώργος σίδερα"), for voice matching only. Never sent to AADE. */
  nickname: string | null;
  /** Vehicle licence plate, for a car workshop to find a client by car. Never sent to AADE. */
  plate: string | null;
  vat_number: string | null;
  /** Tax office (ΔΟΥ). */
  doy: string | null;
  /** Postal address (διεύθυνση). */
  address: string | null;
  /** Occupation (επάγγελμα). */
  profession: string | null;
  phone: string | null;
  email: string | null;
}

const COLUMNS = "id, name, nickname, plate, vat_number, doy, address, profession, phone, email";

const TITLES = new Set(["κ", "κοσ", "κα", "κυριοσ", "κυριο", "κυριου", "κυρια", "κυριασ", "δρ", "δοκτωρ", "τον", "την", "τη", "του", "τησ", "ο", "η"]);
// Greek case endings, longest first. Stripping them lets "Μαρίας" match "Μαρία" and "Νίκο" match "Νίκος".
const ENDINGS = ["ουσ", "ων", "οσ", "ου", "ον", "εσ", "ησ", "ασ", "ισ", "α", "η", "ο", "ε", "ι", "σ"];

/** Case-insensitive, accent-insensitive stems of a person or company name. */
export function nameStems(name: string): string[] {
  return tokenize(normalizeGreek(name.replace(/\./g, " ")))
    .filter((t) => !TITLES.has(t))
    .map((t) => {
      if (!/\p{Script=Greek}/u.test(t)) return t;
      const ending = ENDINGS.find((e) => t.endsWith(e) && t.length - e.length >= 2);
      return ending ? t.slice(0, -ending.length) : t;
    });
}

/** Stems a client can be recognized by: its official name and its nickname. */
function clientStems(c: Client): string[] {
  return [...new Set([...nameStems(c.name), ...(c.nickname ? nameStems(c.nickname) : [])])];
}

/** A plate reduced to its letters and digits, uppercased, so "αβγ-1234" == "ΑΒΓ 1234". */
function normalizePlate(value: string): string {
  return value.toUpperCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Clients whose name or nickname contains every stem of the spoken name, best
 * first: "Μαρία" matches "Μαρία Παπαδοπούλου"; "Γιώργος σίδερα" matches the
 * client named "Γιώργος Παπαδόπουλος" with that nickname. A spoken licence plate
 * ("στο ΑΒΓ-1234") matches the client that car belongs to.
 */
export function matchClients(spoken: string, clients: Client[]): Client[] {
  // A plate is specific, so prefer it when the command clearly contains one.
  const spokenPlate = normalizePlate(spoken);
  if (spokenPlate.length >= 4) {
    const byPlate = clients.filter((c) => c.plate && spokenPlate.includes(normalizePlate(c.plate)));
    if (byPlate.length > 0) return byPlate;
  }
  const wanted = nameStems(spoken);
  if (wanted.length === 0) return [];
  return clients
    .map((c) => ({ c, stems: clientStems(c) }))
    .filter(({ stems }) => wanted.every((w) => stems.includes(w)))
    .sort((a, b) => a.stems.length - b.stems.length)
    .map(({ c }) => c);
}

export async function listClients(db: Db, userId: string): Promise<Client[]> {
  return db.query<Client>(`select ${COLUMNS} from clients where user_id = $1 order by name limit 5000`, [userId]);
}

// Accent/case-fold a column in SQL the same way normalizeGreek folds the query,
// so a search typed without accents ("δοκιμη") matches stored text with them
// ("Δοκιμή"). translate() strips accents (both cases), lower() handles case.
const G_FROM = "άέήίϊΐόύϋΰώΆΈΉΊΪΌΎΫΏς";
const G_TO = "αεηιιιουυυωΑΕΗΙΙΟΥΥΩσ";
export const sqlFold = (col: string) => `lower(translate(${col}, '${G_FROM}', '${G_TO}'))`;

/** Normalized plate matcher: strip separators and uppercase, like normalizePlate. */
export const sqlPlate = (col: string) => `upper(replace(replace(replace(${col}, '-', ''), ' ', ''), '.', ''))`;

/**
 * Clients matching a search term: by name, nickname, VAT or phone, or by the
 * plate of any car they own. Accent- and case-insensitive. Runs on the server
 * and is capped, so it stays fast however large the customer list grows.
 */
export async function searchClients(db: Db, userId: string, q: string, limit = 25): Promise<Client[]> {
  const term = q.trim();
  if (!term) return [];
  const folded = `%${normalizeGreek(term)}%`;
  const plate = term.toUpperCase().replace(/[^\p{L}\p{N}]/gu, "");
  return db.query<Client>(
    `select ${COLUMNS} from clients c
     where c.user_id = $1 and (
       ${sqlFold("c.name")} like $2 or ${sqlFold("coalesce(c.nickname, '')")} like $2
       or ${sqlFold("coalesce(c.vat_number, '')")} like $2 or ${sqlFold("coalesce(c.phone, '')")} like $2
       or ($3 <> '' and ${sqlPlate("coalesce(c.plate, '')")} like '%' || $3 || '%')
       or ($3 <> '' and exists (
         select 1 from vehicles v where v.client_id = c.id and v.user_id = c.user_id
           and ${sqlPlate("v.plate")} like '%' || $3 || '%'))
     )
     order by c.name limit $4`,
    [userId, folded, plate, Math.min(Math.max(limit, 1), 50)],
  );
}

export async function getClient(db: Db, userId: string, id: string): Promise<Client | null> {
  if (!isUuid(id)) return null;
  const [row] = await db.query<Client>(`select ${COLUMNS} from clients where user_id = $1 and id = $2`, [userId, id]);
  return row ?? null;
}

export interface ClientInput {
  name: string;
  nickname?: string | null;
  plate?: string | null;
  vat_number?: string | null;
  doy?: string | null;
  address?: string | null;
  profession?: string | null;
  phone?: string | null;
  email?: string | null;
}

export class ClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientError";
  }
}

/** Validates and normalizes the writable fields; throws ClientError on bad input. */
function clean(data: ClientInput): Required<Omit<ClientInput, "name">> & { name: string } {
  const name = data.name.trim();
  if (!name) throw new ClientError("Το όνομα του πελάτη είναι υποχρεωτικό.");
  const nickname = data.nickname?.trim() || null;
  if (nickname && nickname.length > 80) throw new ClientError("Το ψευδώνυμο είναι πολύ μεγάλο.");
  const plate = data.plate?.trim().toUpperCase() || null;
  if (plate && plate.length > 20) throw new ClientError("Η πινακίδα είναι πολύ μεγάλη.");
  const vat_number = data.vat_number?.trim() || null;
  if (vat_number && !/^[0-9]{9}$/.test(vat_number)) throw new ClientError("Ο ΑΦΜ πρέπει να έχει 9 ψηφία.");
  const cap = (v: string | null | undefined, max: number) => v?.trim().slice(0, max) || null;
  return {
    name,
    nickname,
    plate,
    vat_number,
    doy: cap(data.doy, 80),
    address: cap(data.address, 200),
    profession: cap(data.profession, 120),
    phone: data.phone?.trim() || null,
    email: data.email?.trim() || null,
  };
}

export async function createClient(db: Db, userId: string, data: ClientInput): Promise<Client> {
  const c = clean(data);
  const [row] = await db.query<Client>(
    `insert into clients (user_id, name, nickname, plate, vat_number, doy, address, profession, phone, email)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning ${COLUMNS}`,
    [userId, c.name, c.nickname, c.plate, c.vat_number, c.doy, c.address, c.profession, c.phone, c.email],
  );
  return row!;
}

/** Updates a client's writable fields. Fields left undefined keep their value. */
export async function updateClient(db: Db, userId: string, id: string, data: Partial<ClientInput>): Promise<Client | null> {
  const current = await getClient(db, userId, id);
  if (!current) return null;
  const c = clean({
    name: data.name ?? current.name,
    nickname: data.nickname !== undefined ? data.nickname : current.nickname,
    plate: data.plate !== undefined ? data.plate : current.plate,
    vat_number: data.vat_number !== undefined ? data.vat_number : current.vat_number,
    doy: data.doy !== undefined ? data.doy : current.doy,
    address: data.address !== undefined ? data.address : current.address,
    profession: data.profession !== undefined ? data.profession : current.profession,
    phone: data.phone !== undefined ? data.phone : current.phone,
    email: data.email !== undefined ? data.email : current.email,
  });
  const [row] = await db.query<Client>(
    `update clients set name = $3, nickname = $4, plate = $5, vat_number = $6, doy = $7, address = $8, profession = $9, phone = $10, email = $11
     where user_id = $1 and id = $2 returning ${COLUMNS}`,
    [userId, id, c.name, c.nickname, c.plate, c.vat_number, c.doy, c.address, c.profession, c.phone, c.email],
  );
  return row ?? null;
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
