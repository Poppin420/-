import { beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/testDb";
import { call, makeContext, signedIn } from "./helpers/app";
import type { Db } from "../src/db/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

async function newClient(app: ReturnType<typeof makeContext>["app"], cookie: string, name = "Πελάτης συνεργείου") {
  return (await call(app, "POST", "/api/clients", { cookie, body: { name } })).json.client.id as string;
}

describe("vehicles API", () => {
  it("creates vehicles under a client, normalizes the plate and lists them", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const clientId = await newClient(app, cookie);

    const res = await call(app, "POST", `/api/clients/${clientId}/vehicles`, {
      cookie,
      body: { plate: "αβγ-1234", make: "Toyota", model: "Yaris", year: "2015" },
    });
    expect(res.status).toBe(201);
    expect(res.json.vehicle.plate).toBe("ΑΒΓ-1234");
    expect(res.json.vehicle.make).toBe("Toyota");
    expect(res.json.vehicle.year).toBe(2015);

    await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie, body: { plate: "ΖΗΘ-5678" } });
    const list = (await call(app, "GET", `/api/clients/${clientId}/vehicles`, { cookie })).json.vehicles;
    expect(list).toHaveLength(2);
  });

  it("keeps type, engine number, year and customer details through create, update and search", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const clientId = (
      await call(app, "POST", "/api/clients", {
        cookie,
        body: { name: "Θεόδωρος", phone: "2101234567", vat_number: "123456789", doy: "Νίκαιας", address: "Καποδιστρίου 11", profession: "Ιδιώτης" },
      })
    ).json.client;
    expect(clientId.doy).toBe("Νίκαιας");
    expect(clientId.address).toBe("Καποδιστρίου 11");
    expect(clientId.profession).toBe("Ιδιώτης");

    const created = (
      await call(app, "POST", `/api/clients/${clientId.id}/vehicles`, {
        cookie,
        body: { plate: "ΖΥΡ-3123", make: "Hyundai", model: "Getz", vehicle_type: "ΙΧΕ", engine: "1350", vin: "KMHBT51HP4U151331", engine_no: "G4EA", year: "2004" },
      })
    ).json.vehicle;
    expect(created.vehicle_type).toBe("ΙΧΕ");
    expect(created.engine_no).toBe("G4EA");
    expect(created.year).toBe(2004);

    // Update changes them and they persist.
    const updated = (await call(app, "PUT", `/api/vehicles/${created.id}`, { cookie, body: { plate: created.plate, vehicle_type: "ΙΧΦ", engine_no: "G4EB", year: "2005" } })).json.vehicle;
    expect(updated.vehicle_type).toBe("ΙΧΦ");
    expect(updated.engine_no).toBe("G4EB");
    expect(updated.year).toBe(2005);

    // The work-screen search returns them too.
    const [target] = (await call(app, "GET", `/api/service-targets?q=${encodeURIComponent("ΖΥΡ3123")}`, { cookie })).json.targets;
    expect(target.vehicle_type).toBe("ΙΧΦ");
    expect(target.engine_no).toBe("G4EB");
    expect(target.client_profession).toBe("Ιδιώτης");
    expect(target.client_doy).toBe("Νίκαιας");
  });

  it("exports clients and history to CSV for moving to another computer", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const client = (await call(app, "POST", "/api/clients", { cookie, body: { name: "Εξαγωγάκης", phone: "2100000000", profession: "Ιδιώτης" } })).json.client;
    const veh = (await call(app, "POST", `/api/clients/${client.id}/vehicles`, { cookie, body: { plate: "ΕΞ-1000", make: "Fiat", vehicle_type: "ΙΧΕ", engine_no: "X1" } })).json.vehicle;
    await call(app, "POST", `/api/vehicles/${veh.id}/services`, { cookie, body: { serviced_on: "2022-02-02", work_type: "Σέρβις", amount: "80" } });

    const clientsCsv = await call(app, "GET", "/api/export/clients.csv", { cookie });
    expect(clientsCsv.status).toBe(200);
    expect(clientsCsv.text).toContain("Όνομα πελάτη");
    expect(clientsCsv.text).toContain("Εξαγωγάκης");
    expect(clientsCsv.text).toContain("ΕΞ-1000");
    expect(clientsCsv.text).toContain("X1"); // engine number

    const histCsv = await call(app, "GET", "/api/export/history.csv", { cookie });
    expect(histCsv.status).toBe(200);
    expect(histCsv.text).toContain("ΧΡΕΩΣΗ");
    expect(histCsv.text).toContain("ΕΞ-1000");
    expect(histCsv.text).toContain("80"); // the charge travels too
  });

  it("rejects a vehicle with no plate", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const clientId = await newClient(app, cookie);
    const res = await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie, body: { plate: "  " } });
    expect(res.status).toBe(400);
  });

  it("rejects an invalid year", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const clientId = await newClient(app, cookie);
    const res = await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie, body: { plate: "ΑΑΑ-1", year: "1800" } });
    expect(res.status).toBe(400);
  });

  it("accepts a 1-2 digit year and expands it (04 -> 2004, 99 -> 1999)", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const clientId = await newClient(app, cookie);
    const a = await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie, body: { plate: "ΥΑ-04", year: "04" } });
    expect(a.json.vehicle.year).toBe(2004);
    const b = await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie, body: { plate: "ΥΑ-99", year: "99" } });
    expect(b.json.vehicle.year).toBe(1999);
  });

  it("updates a vehicle and can clear an optional field", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const clientId = await newClient(app, cookie);
    const id = (await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie, body: { plate: "ΚΛΜ-9", make: "Fiat" } })).json
      .vehicle.id as string;
    expect((await call(app, "PUT", `/api/vehicles/${id}`, { cookie, body: { model: "Panda" } })).json.vehicle.model).toBe("Panda");
    expect((await call(app, "PUT", `/api/vehicles/${id}`, { cookie, body: { make: "" } })).json.vehicle.make).toBe(null);
  });

  it("deletes a vehicle", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const clientId = await newClient(app, cookie);
    const id = (await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie, body: { plate: "ΝΞΟ-7" } })).json.vehicle.id as string;
    expect((await call(app, "DELETE", `/api/vehicles/${id}`, { cookie })).status).toBe(200);
    expect((await call(app, "GET", `/api/clients/${clientId}/vehicles`, { cookie })).json.vehicles).toHaveLength(0);
  });

  it("finds a vehicle by spoken plate across clients", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const clientId = await newClient(app, cookie, "Αναζήτηση πινακίδας");
    await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie, body: { plate: "ΥΧΨ-4321" } });
    const found = (await call(app, "GET", `/api/vehicles?plate=${encodeURIComponent("στο υχψ 4321 βάλε λάδια")}`, { cookie })).json.vehicles;
    expect(found).toHaveLength(1);
    expect(found[0].plate).toBe("ΥΧΨ-4321");
  });

  it("searches service targets by owner name and by plate, scoped per user", async () => {
    const { app } = makeContext(db);
    const cookie = await signedIn(app);
    const clientId = await newClient(app, cookie, "Κάτοχος Αυτοκινήτου");
    await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie, body: { plate: "ΤΑΡ-7777", make: "Seat" } });

    // No query → nothing (the whole table is never dumped).
    expect((await call(app, "GET", "/api/service-targets", { cookie })).json.targets).toHaveLength(0);

    // By owner name.
    const byName = (await call(app, "GET", "/api/service-targets?q=Κάτοχος", { cookie })).json.targets;
    expect(byName.find((t: { plate: string }) => t.plate === "ΤΑΡ-7777")?.client_name).toBe("Κάτοχος Αυτοκινήτου");

    // By plate, ignoring the dash the way it is typed.
    const byPlate = (await call(app, "GET", `/api/service-targets?q=${encodeURIComponent("ταρ7777")}`, { cookie })).json.targets;
    expect(byPlate).toHaveLength(1);
    expect(byPlate[0].client_name).toBe("Κάτοχος Αυτοκινήτου");

    // Another fresh user sees none of them.
    const other = await signedIn(app);
    expect((await call(app, "GET", "/api/service-targets?q=Κάτοχος", { cookie: other })).json.targets).toHaveLength(0);
  });

  it("does not let a user touch another user's vehicle", async () => {
    const { app } = makeContext(db);
    const owner = await signedIn(app);
    const other = await signedIn(app);
    const clientId = await newClient(app, owner);
    const id = (await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie: owner, body: { plate: "ΠΡΣ-1" } })).json.vehicle.id as string;
    expect((await call(app, "PUT", `/api/vehicles/${id}`, { cookie: other, body: { make: "x" } })).status).toBe(404);
    expect((await call(app, "DELETE", `/api/vehicles/${id}`, { cookie: other })).status).toBe(404);
    // Another user cannot add a vehicle to a client they do not own.
    expect((await call(app, "POST", `/api/clients/${clientId}/vehicles`, { cookie: other, body: { plate: "ΧΧΧ-9" } })).status).toBe(404);
  });
});
