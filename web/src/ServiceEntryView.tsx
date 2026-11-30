import { useEffect, useState } from "react";
import { api, ApiError, type Client, type ServiceTarget, type Vehicle } from "./api";
import { ServiceHistoryPanel } from "./ServiceHistoryPanel";

/** The workshop's home: find a car by plate (or owner), then log work and see its history. */
export function ServiceEntryView() {
  const [picked, setPicked] = useState<ServiceTarget | null>(null);
  if (picked) return <VehicleWork target={picked} onBack={() => setPicked(null)} onOpen={setPicked} />;
  return <CarSearch onPick={setPicked} />;
}

/** A newly created/edited vehicle, as a ServiceTarget under the same owner. */
type Owner = Pick<
  ServiceTarget,
  "client_id" | "client_name" | "client_nickname" | "client_vat_number" | "client_doy" | "client_address" | "client_profession" | "client_phone"
>;
const vehicleToTarget = (v: Vehicle, owner: Owner): ServiceTarget => ({
  id: v.id,
  plate: v.plate,
  make: v.make,
  model: v.model,
  vehicle_type: v.vehicle_type,
  engine: v.engine,
  vin: v.vin,
  engine_no: v.engine_no,
  year: v.year,
  ...owner,
});
const clientToOwner = (c: Client): Owner => ({
  client_id: c.id,
  client_name: c.name,
  client_nickname: c.nickname ?? null,
  client_vat_number: c.vat_number ?? null,
  client_doy: c.doy ?? null,
  client_address: c.address ?? null,
  client_profession: c.profession ?? null,
  client_phone: c.phone ?? null,
});

// --- Search a car by plate or owner, or add a new customer + car ---------------

function CarSearch({ onPick }: { onPick: (t: ServiceTarget) => void }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ServiceTarget[]>([]);
  const [searching, setSearching] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const term = query.trim();
    if (!term) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    let active = true;
    const id = setTimeout(async () => {
      try {
        const { targets } = await api.serviceTargets(term);
        if (active) setResults(targets);
      } catch (e) {
        if (active) setError(e instanceof ApiError ? e.message : "Σφάλμα αναζήτησης.");
      } finally {
        if (active) setSearching(false);
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(id);
    };
  }, [query]);

  return (
    <section className="service-entry">
      <div className="panel">
        <h2>Νέα εργασία</h2>
        <p className="note">Γράψε πινακίδα ή όνομα πελάτη και διάλεξε το αμάξι.</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <input
          className="service-search"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Πινακίδα ή όνομα…"
          aria-label="Αναζήτηση αμαξιού ή πελάτη"
        />
      </div>

      <div className="panel">
        {adding ? (
          <NewCustomerForm initialName={query.trim()} onCancel={() => setAdding(false)} onCreated={onPick} />
        ) : query.trim().length === 0 ? (
          <p className="note">Ξεκίνα να γράφεις για να βρεις αμάξι.</p>
        ) : (
          <>
            {searching && results.length === 0 && <p className="note">Αναζήτηση…</p>}
            {results.length > 0 && (
              <ul className="target-list">
                {results.map((t) => (
                  <li key={t.id}>
                    <button className="target-row" onClick={() => onPick(t)}>
                      <span className="plate">{t.plate}</span>
                      <span className="target-main">
                        <strong>{t.client_name}</strong>
                        {(t.make || t.model) && <span className="note"> {[t.make, t.model].filter(Boolean).join(" ")}</span>}
                      </span>
                      <span className="target-go">›</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {!searching && (
              <button className="primary add-new" onClick={() => setAdding(true)}>
                ➕ Νέος πελάτης & όχημα
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}

// --- One car: its history and a quick "new service" --------------------------

function VehicleWork({ target, onBack, onOpen }: { target: ServiceTarget; onBack: () => void; onOpen: (t: ServiceTarget) => void }) {
  const [addingCar, setAddingCar] = useState(false);
  const [editing, setEditing] = useState(false);
  return (
    <section className="service-entry">
      <div className="panel">
        <button className="link-back" onClick={onBack}>
          ← Πίσω στην αναζήτηση
        </button>
        <h2>
          <span className="plate">{target.plate}</span> {target.client_name}
        </h2>
        {editing ? (
          <EditDetailsForm
            target={target}
            onCancel={() => setEditing(false)}
            onSaved={(t) => {
              setEditing(false);
              onOpen(t);
            }}
          />
        ) : addingCar ? (
          <VehicleForm
            clientId={target.client_id}
            onCancel={() => setAddingCar(false)}
            onCreated={(v) => {
              setAddingCar(false);
              onOpen(vehicleToTarget(v, target));
            }}
          />
        ) : (
          <>
            <VehicleDetails target={target} />
            <div className="actions">
              <button onClick={() => setEditing(true)}>✏️ Επεξεργασία στοιχείων</button>
              <button onClick={() => setAddingCar(true)}>➕ Άλλο αμάξι αυτού του πελάτη</button>
            </div>
          </>
        )}
        <ServiceHistoryPanel vehicleId={target.id} />
      </div>
    </section>
  );
}

// --- Edit the customer + car details of the open car, in one place ------------

function EditDetailsForm({ target, onCancel, onSaved }: { target: ServiceTarget; onCancel: () => void; onSaved: (t: ServiceTarget) => void }) {
  const [name, setName] = useState(target.client_name);
  const [phone, setPhone] = useState(target.client_phone ?? "");
  const [vat, setVat] = useState(target.client_vat_number ?? "");
  const [doy, setDoy] = useState(target.client_doy ?? "");
  const [address, setAddress] = useState(target.client_address ?? "");
  const [profession, setProfession] = useState(target.client_profession ?? "");
  const [plate, setPlate] = useState(target.plate);
  const [make, setMake] = useState(target.make ?? "");
  const [model, setModel] = useState(target.model ?? "");
  const [vtype, setVtype] = useState(target.vehicle_type ?? "");
  const [engine, setEngine] = useState(target.engine ?? "");
  const [year, setYear] = useState(target.year != null ? String(target.year) : "");
  const [vin, setVin] = useState(target.vin ?? "");
  const [engineNo, setEngineNo] = useState(target.engine_no ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (!name.trim()) {
      setError("Γράψε όνομα πελάτη.");
      return;
    }
    if (!plate.trim()) {
      setError("Γράψε πινακίδα.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { client } = await api.updateClient(target.client_id, {
        name: name.trim(),
        phone: phone.trim() || null,
        vat_number: vat.trim() || null,
        doy: doy.trim() || null,
        address: address.trim() || null,
        profession: profession.trim() || null,
      });
      const { vehicle } = await api.updateVehicle(target.id, {
        plate: plate.trim(),
        make: make.trim() || null,
        model: model.trim() || null,
        vehicle_type: vtype.trim() || null,
        engine: engine.trim() || null,
        year: year.trim() || null,
        vin: vin.trim() || null,
        engine_no: engineNo.trim() || null,
      });
      onSaved(vehicleToTarget(vehicle, clientToOwner(client)));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Σφάλμα αποθήκευσης.");
    } finally {
      setBusy(false);
    }
  };

  const f = (label: string, value: string, set: (v: string) => void, props: Record<string, unknown> = {}) => (
    <label>
      {label}
      <input value={value} onChange={(e) => set(e.target.value)} {...props} />
    </label>
  );

  return (
    <div className="form-grid">
      <h3>Επεξεργασία στοιχείων</h3>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {f("Όνομα πελάτη", name, setName)}
      {f("Τηλέφωνο", phone, setPhone, { inputMode: "tel" })}
      {f("ΑΦΜ", vat, setVat, { inputMode: "numeric" })}
      {f("ΔΟΥ", doy, setDoy)}
      {f("Διεύθυνση", address, setAddress)}
      {f("Επάγγελμα", profession, setProfession)}
      {f("Πινακίδα", plate, setPlate, { autoCapitalize: "characters" })}
      {f("Μάρκα", make, setMake)}
      {f("Μοντέλο", model, setModel)}
      {f("Τύπος", vtype, setVtype, { placeholder: "π.χ. ΙΧΕ" })}
      {f("Κυβικά", engine, setEngine)}
      {f("Έτος", year, setYear, { inputMode: "numeric" })}
      {f("Αρ. πλαισίου (VIN)", vin, setVin)}
      {f("Αρ. κινητήρα", engineNo, setEngineNo)}
      <div className="actions">
        <button className="primary" disabled={busy || !name.trim() || !plate.trim()} onClick={save}>
          Αποθήκευση
        </button>
        <button disabled={busy} onClick={onCancel}>
          Άκυρο
        </button>
      </div>
    </div>
  );
}

/** All the customer + car details, shown at a glance under the plate. */
function VehicleDetails({ target }: { target: ServiceTarget }) {
  const rows: Array<[string, string]> = [];
  // Customer
  if (target.client_phone) rows.push(["Τηλέφωνο", target.client_phone]);
  if (target.client_vat_number) rows.push(["ΑΦΜ", target.client_vat_number]);
  if (target.client_doy) rows.push(["ΔΟΥ", target.client_doy]);
  if (target.client_address) rows.push(["Διεύθυνση", target.client_address]);
  if (target.client_profession) rows.push(["Επάγγελμα", target.client_profession]);
  // Car
  const mm = [target.make, target.model].filter(Boolean).join(" ");
  if (mm) rows.push(["Αμάξι", mm]);
  if (target.vehicle_type) rows.push(["Τύπος", target.vehicle_type]);
  if (target.engine) rows.push(["Κυβικά", target.engine]);
  if (target.year != null) rows.push(["Έτος", String(target.year)]);
  if (target.vin) rows.push(["Αρ. πλαισίου", target.vin]);
  if (target.engine_no) rows.push(["Αρ. κινητήρα", target.engine_no]);
  if (rows.length === 0) return null;
  return (
    <dl className="vehicle-details">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

// --- A full "add a car" form (all fields, not just the plate) ------------------

function VehicleForm({ clientId, onCancel, onCreated }: { clientId: string; onCancel: () => void; onCreated: (v: Vehicle) => void }) {
  const [plate, setPlate] = useState("");
  const [make, setMake] = useState("");
  const [model, setModel] = useState("");
  const [vtype, setVtype] = useState("");
  const [engine, setEngine] = useState("");
  const [vin, setVin] = useState("");
  const [engineNo, setEngineNo] = useState("");
  const [year, setYear] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (!plate.trim()) {
      setError("Γράψε πινακίδα.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { vehicle } = await api.createVehicle(clientId, {
        plate: plate.trim(),
        make: make.trim() || undefined,
        model: model.trim() || undefined,
        vehicle_type: vtype.trim() || undefined,
        engine: engine.trim() || undefined,
        vin: vin.trim() || undefined,
        engine_no: engineNo.trim() || undefined,
        year: year.trim() || undefined,
      });
      onCreated(vehicle);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Σφάλμα δημιουργίας.");
    } finally {
      setBusy(false);
    }
  };

  const f = (label: string, value: string, set: (v: string) => void, props: Record<string, unknown> = {}) => (
    <label>
      {label}
      <input value={value} onChange={(e) => set(e.target.value)} {...props} />
    </label>
  );

  return (
    <div className="form-grid">
      <h3>Νέο αμάξι</h3>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {f("Πινακίδα", plate, setPlate, { autoFocus: true, autoCapitalize: "characters", placeholder: "π.χ. ΑΒΓ-1234" })}
      {f("Μάρκα", make, setMake, { placeholder: "Toyota" })}
      {f("Μοντέλο", model, setModel, { placeholder: "Yaris" })}
      {f("Τύπος", vtype, setVtype, { placeholder: "π.χ. ΙΧΕ" })}
      {f("Κυβικά", engine, setEngine, { placeholder: "1400" })}
      {f("Έτος", year, setYear, { inputMode: "numeric", placeholder: "2015" })}
      {f("Αρ. πλαισίου (VIN)", vin, setVin)}
      {f("Αρ. κινητήρα", engineNo, setEngineNo)}
      <div className="actions">
        <button className="primary" disabled={busy || !plate.trim()} onClick={save}>
          Αποθήκευση & άνοιγμα
        </button>
        <button disabled={busy} onClick={onCancel}>
          Άκυρο
        </button>
      </div>
    </div>
  );
}

// --- New customer together with their car, in one step ------------------------

function NewCustomerForm({ initialName, onCancel, onCreated }: { initialName: string; onCancel: () => void; onCreated: (t: ServiceTarget) => void }) {
  const [name, setName] = useState(initialName);
  const [phone, setPhone] = useState("");
  const [vat, setVat] = useState("");
  const [doy, setDoy] = useState("");
  const [address, setAddress] = useState("");
  const [profession, setProfession] = useState("");
  const [plate, setPlate] = useState("");
  const [make, setMake] = useState("");
  const [model, setModel] = useState("");
  const [vtype, setVtype] = useState("");
  const [engine, setEngine] = useState("");
  const [vin, setVin] = useState("");
  const [engineNo, setEngineNo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (!name.trim()) {
      setError("Γράψε όνομα πελάτη.");
      return;
    }
    if (!plate.trim()) {
      setError("Γράψε πινακίδα για να ανοίξεις το αμάξι.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { client } = await api.createClient({
        name: name.trim(),
        phone: phone.trim() || undefined,
        vat_number: vat.trim() || undefined,
        doy: doy.trim() || undefined,
        address: address.trim() || undefined,
        profession: profession.trim() || undefined,
      });
      const { vehicle } = await api.createVehicle(client.id, {
        plate: plate.trim(),
        make: make.trim() || undefined,
        model: model.trim() || undefined,
        vehicle_type: vtype.trim() || undefined,
        engine: engine.trim() || undefined,
        vin: vin.trim() || undefined,
        engine_no: engineNo.trim() || undefined,
      });
      onCreated(vehicleToTarget(vehicle, clientToOwner(client)));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Σφάλμα δημιουργίας.");
    } finally {
      setBusy(false);
    }
  };

  const f = (label: string, value: string, set: (v: string) => void, props: Record<string, unknown> = {}) => (
    <label>
      {label}
      <input value={value} onChange={(e) => set(e.target.value)} {...props} />
    </label>
  );

  return (
    <div className="form-grid">
      <h3>Νέος πελάτης & όχημα</h3>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {f("Όνομα πελάτη", name, setName, { autoFocus: true })}
      {f("Τηλέφωνο", phone, setPhone, { inputMode: "tel", placeholder: "προαιρετικό" })}
      {f("ΑΦΜ", vat, setVat, { inputMode: "numeric", placeholder: "προαιρετικό" })}
      {f("ΔΟΥ", doy, setDoy, { placeholder: "προαιρετικό" })}
      {f("Διεύθυνση", address, setAddress, { placeholder: "προαιρετικό" })}
      {f("Επάγγελμα", profession, setProfession, { placeholder: "προαιρετικό" })}
      {f("Πινακίδα", plate, setPlate, { autoCapitalize: "characters", placeholder: "π.χ. ΑΒΓ-1234" })}
      {f("Μάρκα", make, setMake, { placeholder: "Toyota" })}
      {f("Μοντέλο", model, setModel, { placeholder: "Yaris" })}
      {f("Τύπος", vtype, setVtype, { placeholder: "π.χ. ΙΧΕ" })}
      {f("Κυβικά", engine, setEngine, { placeholder: "1400" })}
      {f("Αρ. πλαισίου (VIN)", vin, setVin)}
      {f("Αρ. κινητήρα", engineNo, setEngineNo)}
      <div className="actions">
        <button className="primary" disabled={busy || !name.trim() || !plate.trim()} onClick={save}>
          Αποθήκευση & άνοιγμα
        </button>
        <button disabled={busy} onClick={onCancel}>
          Άκυρο
        </button>
      </div>
    </div>
  );
}
