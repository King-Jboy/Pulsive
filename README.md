# Pulsive

NIN-verified blood donation network for Nigeria. Patients request blood, hospitals
register with their license ID, and verified donors get matched by blood type and state.

## Run it

```bash
node server.js          # http://localhost:3000
```

No dependencies, no build step. Node 18+.

## Pages

| Page | What it does |
|---|---|
| `/` | Landing page with live open requests |
| `/donor.html` | Donor registration (NIN verification) |
| `/hospital.html` | Hospital registration (license ID) |
| `/request.html` | Post a blood request for a patient |
| `/requests.html` | Browse open requests, pledge as a donor |

## Identification

- **People are identified by NIN.** 11 digits, validated on the server. We store a
  SHA-256 hash plus the last 4 digits, never the raw number. A NIN can register once.
- **Hospitals are identified by license ID.** Format `MOH-LAG-00113` (state ministry of
  health). Hashed at rest, unique per hospital, and the account starts as `pending`
  until a Pulsive admin verifies it.
- Blood requests require the patient's NIN to stop fake or duplicate asks.

## API

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/health` | Liveness |
| GET | `/api/meta` | Blood types, states, urgency levels |
| GET | `/api/stats` | Donor / hospital / state counts, open units |
| GET | `/api/requests?bloodType=&state=` | Open requests, filtered |
| POST | `/api/requests` | Post a request (patient NIN + verified hospital) |
| GET | `/api/donors/matches?bloodType=&state=` | Requests ranked by urgency |
| POST | `/api/donors` | Register a donor with NIN |
| POST | `/api/donors/respond` | Pledge to a request (blood type enforced) |
| GET | `/api/hospitals` | Verified hospitals |
| POST | `/api/hospitals` | Register a hospital with license ID |

Errors return `{ "error": "human readable", "field": "input name" }` so forms can show
the message inline under the right input.

## Matching rules

- A donor can only pledge to a request matching their registered blood type.
- One pledge per donor per request.
- `unitsFulfilled` counts pledges; the request closes when every unit is pledged.

## Data

Stored in `data/db.json` (gitignored, seeded on first run). Swap the `load()` / `save()`
pair in `server.js` for a real database when you outgrow it.

## Design

Built from the Figma file: Sora for display, Instrument Sans for body, `#BE123C`
crimson on warm paper, 16px cards, 12px inputs, full-pill buttons.
