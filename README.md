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

## Verification

Three checks, each through a swappable provider. **All of them fall back to a
deterministic mock when no API key is set**, so the whole flow runs offline.

| Env var | Default | Meaning |
|---|---|---|
| `PULSIVE_IDENTITY_PROVIDER` | `mock` | `dojah`, `mono`, `verifyme`, `checkmyninbvn`, `mock` |
| `PULSIVE_CAC_PROVIDER` | `mock` | `dojah`, `verifyme`, `mock` |
| `PULSIVE_GEO_PROVIDER` | `mock` | `geoapify`, `google`, `mock` |
| `DOJAH_SECRET_KEY` / `DOJAH_APP_ID` | | Dojah credentials |
| `MONO_SECRET_KEY` | | Mono secret key |
| `VERIFYME_API_KEY` | | VerifyMe bearer token |
| `CHECKMYNINBVN_KEY` | | CheckMyNINBVN key (NIN checks are billed per call) |
| `GEOAPIFY_KEY` / `GOOGLE_MAPS_KEY` | | Reverse geocoding |
| `PULSIVE_TICKET_SECRET` | dev value | HMAC secret for verification tickets |
| `PULSIVE_RATE_LIMIT` | `5` | Identity checks per ID per hour |

### Running in demo mode

With no key set, `PULSIVE_IDENTITY_PROVIDER` defaults to `mock`. The mock knows four
sample NINs and nothing else, so **any real NIN comes back "No identity record found"**.
That is the expected result, not a broken lookup. While demo mode is on, every form shows
a banner saying so, the check panel says "Sample lookup passed" rather than "Identity
confirmed", and the stored verification record carries `demo: true`.

Sample NINs that work offline:

| NIN | Resolves to |
|---|---|
| `12345678901` | Amina Chioma Okafor, 1994-06-12, Oyo |
| `70123456789` | Jane Doe, 1988-03-04, Lagos (Dojah's own sandbox NIN) |
| `98765432109` | Chukwuemeka Eze, 1979-11-30 |
| `11122233344` | Bola Ayodele Adeyemi, 1996-02-20, Lagos |
| vNIN `VNIN1234567890AB` | the first record, via the virtual-NIN path |

### Going live

1. Pick an identity provider and sign up. All four need a Nigerian business; the
   onboarding is the slow part, not the code.
2. Create the app in their dashboard and copy the key.
3. Start the server with the key set:

```bash
# Windows PowerShell
$env:PULSIVE_IDENTITY_PROVIDER = "checkmyninbvn"
$env:CHECKMYNINBVN_KEY = "your-key"
node server.js

# macOS / Linux
PULSIVE_IDENTITY_PROVIDER=checkmyninbvn CHECKMYNINBVN_KEY=your-key node server.js
```

4. Confirm it took: `curl localhost:3000/api/verify/config` should report
   `"live": true` and the banner disappears from the forms.

The same pattern applies to `PULSIVE_CAC_PROVIDER` and `PULSIVE_GEO_PROVIDER`.
See the env var table above for the exact names.

Before you go live with real people's data, two things matter: the NIN and the CAC
result are personal data under the NDPA, so serve the app over HTTPS, keep the
provider keys in environment variables rather than in the repo, and prefer the **vNIN**
path over collecting raw 11-digit numbers.

### NIN and vNIN

NIMC's own Verification Service is a SOAP web service reached over an approved VPN, so it
is not something a small product can call directly. We go through an aggregator that
already holds NIMC access, and normalise every response to one shape:

- **Dojah** - `GET /api/v1/kyc/nin/advance` (sandbox NIN `70123456789`)
- **Mono** - `POST https://api.withmono.com/v3/lookup/nin` (needs KYB)
- **VerifyMe** - `POST /vapi.verifyme.ng/v1/verifications/identities/nin/{nin}`
- **CheckMyNINBVN** - `POST /api/nin-verification`, requires `"consent": true`, roughly
  NGN 150 per lookup

Both identifier forms are accepted:

- **Raw NIN** - 11 digits from the NIMC slip. Hashed immediately, never stored.
- **vNIN** - the 16-character token NIMC issues through their app or portal. NIMC has
  moved to this model under the NDPA, so it is the recommended path. Tokens expire after
  72 hours and we never write one to disk.

### Cross-checking the person against the NIN

The name typed into the form is compared with the name on the NIN record:

- tokens are compared order-independently, so `Okafor Amina` matches `AMINA OKAFOR`
- Nigerian nickname variants expand in both directions (`Tunde` / `Olatunde`)
- per-token edit distance absorbs a typo: `Amaina` still matches at 92%
- a middle name the user leaves out does not fail the check
- date of birth and phone are checked too, in several Nigerian formats
- **a field the user did not supply is skipped, never scored as a failure**

Only a full match issues a ticket. A mismatch is refused with a message naming the
detail that disagrees.

### Tickets

A successful check returns an HMAC-signed ticket that expires in 15 minutes and carries
the hash of the NIN that was checked. `POST /api/donors` and `POST /api/hospitals` refuse
to run without one, so a verification cannot be skipped or reused for another person.

### Hospitals

The RC number is looked up on the Corporate Affairs Commission register. The hospital
name is compared against the registered name, the CAC status must be active, and the
health licence format is checked. All three pass before the account goes live; anything
weaker lands in manual review.

### Live location

With explicit consent, the browser's GPS position is reverse geocoded to a state and LGA
(Geoapify or Google, or nearest-city in the mock). We check the resolved state against
the one the user selected, and measure the distance to the hospital. Someone who claims
Lagos while standing in Abuja is flagged rather than quietly accepted. Positions outside
Nigeria's bounding box are rejected outright.

### Audit

Every attempt is recorded in `data/db.json` with provider, reference, outcome and the
hashed identifier, never the raw NIN. Read it with `GET /api/verify/audit`.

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
| POST | `/api/hospitals` | Register a hospital (needs a CAC ticket) |
| GET | `/api/lgas?state=` | LGAs for a state (767 across 36 states + FCT) |
| GET | `/api/verify/config` | Which verification providers are live |
| POST | `/api/verify/nin` | Check a NIN / vNIN and cross-check the person |
| POST | `/api/verify/hospital` | Confirm a hospital on the CAC register |
| POST | `/api/verify/location` | Resolve GPS to state / LGA and distance |
| GET | `/api/verify/audit` | Recent verification attempts |

Errors return `{ "error": "human readable", "field": "input name" }` so forms can show
the message inline under the right input.

## Matching rules

- A donor can only pledge to a request matching their registered blood type.
- One pledge per donor per request.
- `unitsFulfilled` counts pledges; the request closes when every unit is pledged.

## Data

Stored in `data/db.json` (gitignored, seeded on first run). Swap the `load()` / `save()`
pair in `server.js` for a real database when you outgrow it.

## Tests

```bash
npm test          # boots the server on a spare port against a throwaway database
```

47 assertions covering the rules that matter: NIN format and consent, the name
cross-check (typos, name order, a different person), vNIN handling, ticket issue,
replay and expiry, LGA/state agreement, donor age limits, CAC lookups, hospital
gating, location resolution and the state mismatch, patient verification on blood
requests, blood-type enforcement on pledges, and that no raw NIN reaches the audit log.

## Design

Built from the Figma file: Sora for display, Instrument Sans for body, `#BE123C`
crimson on warm paper, 16px cards, 12px inputs, full-pill buttons.
