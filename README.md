# Pulsive

NIN-verified blood donation network for Nigeria. Patients request blood, hospitals
register with their license ID, and verified donors get matched by blood type,
distance, availability and cooldown.

## Stack

The API is the Node server already in this repo (`server.js`). It is the same
process that serves `public/` locally. On Vercel it is one serverless function,
`api/[...path].js`, which calls that same handler. The static pages stay in
`public/` and keep calling relative `/api/...` URLs, so the frontend does not
need a second host or a second repository.

Express would only add another router in front of handlers that already exist.
A separate long-running service would split the deployment the frontend is
already on. The local process still runs the escalation sweeper in-process.
Vercel does not keep a process warm, so production climbs the same ladder from
a cron (`GET /api/alerts/escalate` every 10 minutes).

Data is Prisma. Locally that is a SQLite file (`data/pulsive.db`) with no extra
process. On Vercel set `DATABASE_URL` to Postgres (Neon or Supabase): the
serverless disk is wiped between invocations, so SQLite there would not last.
`PULSIVE_DATA_FILE` still selects the JSON file, which is what the durability
tests use and what the server falls back to if the Prisma client has not been
generated.

Auth is HS256 JWT for donors, hospitals, and admins. NIN values are stored only
as HMAC-SHA256 keyed with `PULSIVE_PEPPER`. Phone OTP and email both go through
the notifier; with `PULSIVE_NOTIFY_TRANSPORT` unset they are recorded and not sent.

## Run it locally

```bash
npm install             # generates the Prisma client
cp .env.example .env    # optional; SQLite is the default with no DATABASE_URL
npm start               # http://localhost:3000
npm test
npm run preflight       # what is still missing before a public launch
```

`npm start` creates `data/pulsive.db` on first boot and loads the seed donors
and facilities. Set `PULSIVE_ALLOW_MOCK=1` to verify the sample NINs in the
readme below. Without that flag the server refuses identity checks rather than
inventing a result.

To point at Postgres instead:

```bash
# .env
DATABASE_URL=postgresql://USER:PASSWORD@HOST/pulsive?sslmode=require
PULSIVE_PRISMA_PROVIDER=postgres
npm run db:prepare
npm start
```

## Deploy it on Vercel, beside the frontend

The site at `https://pulsive-hazel.vercel.app` is this repository. Pushing to
the connected branch deploys `public/` as the static site and `api/[...path].js`
as the API on the same origin.

1. In the Vercel project, set `DATABASE_URL` to a Neon or Supabase Postgres URL
   (the pooled URL, if Neon gives you one). Set `PULSIVE_PEPPER`,
   `PULSIVE_TICKET_SECRET`, `PULSIVE_AUTH_SECRET`, and `PULSIVE_ADMIN_TOKEN`
   to long random values. Do not set `PULSIVE_DATA_FILE`.
2. `vercel.json` already builds the Prisma client for Postgres
   (`PULSIVE_PRISMA_PROVIDER=postgres`) and schedules
   `GET /api/alerts/escalate`.
3. Apply the schema once, from a machine that has the production URL:

```bash
DATABASE_URL="postgresql://..." PULSIVE_PRISMA_PROVIDER=postgres npm run db:prepare
```

4. Redeploy. `GET /api/health` should report `"store": "postgres"`.

The first request seeds the database when it is empty. Sample NIN checks stay
off until `PULSIVE_ALLOW_MOCK=1` or a real identity provider is configured.

## Next step

The pages still post to the API the way they did before this change. The
important follow-up is to send the donor and hospital JWTs on every mutating
call, and to require the phone OTP (`PULSIVE_REQUIRE_PHONE_OTP=1`) once the
registration form asks for the code. Until then, registration works without
OTP so the current forms keep working.

## Going live in three steps

1. `cp .env.example .env` and fill in the keys. `.env` is gitignored.
2. `npm run preflight` until it stops reporting misses.
3. `node server.js`

There is no code change between mock and live. A provider key selects the real
integration; without one the app refuses to verify rather than inventing a
result. `preflight` also checks the things that are not code: the privacy notice
placeholders, the secrets, and whether alerts are pointed at a transport that
would actually reach a phone.

Node 18+. `npm install` installs Prisma. The JSON store needs nothing else.

## Pages

| Page | What it does |
|---|---|
| `/` | Landing page with live open requests |
| `/donor.html` | Donor registration (NIN verification) |
| `/hospital.html` | Hospital registration (license ID) |
| `/request.html` | Post a blood request for a patient |
| `/requests.html` | Browse open requests, pledge as a donor |
| `/privacy.html` | Privacy notice, written to the NDPA's required contents |

### The privacy notice is not finished

`public/privacy.html` covers all seven items NDPA s.27(1) requires, but **10 bracketed
items still need your real details** before you open sign-ups: company name, RC
number, contact email, DPO, hosting provider and country, transfer mechanism, and
the retention period.

```bash
grep -c "REQUIRED BEFORE LAUNCH" public/privacy.html   # must be 0 before launch
```

The test suite fails if the notice loses a required section or a page stops
linking to it.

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
| GET | `/api/health` | Liveness, store (`json`, `sqlite`, or `postgres`), and auth mode |
| GET | `/api/meta` | Blood types, states, urgency levels |
| GET | `/api/stats` | Donor / hospital / state counts, open units |
| GET | `/api/lgas?state=` | LGAs for a state (767 across 36 states + FCT) |
| GET | `/api/consent/purposes` | The separate purposes consent is asked for |
| POST | `/api/auth/otp/request` | Send a phone OTP (stubbed while the notifier is `log`; `debugCode` is returned only then) |
| POST | `/api/auth/otp/verify` | Check the OTP and issue a phone ticket. The code is stored as an HMAC only |
| POST | `/api/admin/login` | Exchange `PULSIVE_ADMIN_TOKEN` for an admin JWT |
| POST | `/api/verify/nin` | Check a NIN / vNIN and cross-check the person. Raw NIN is not stored |
| POST | `/api/verify/hospital` | Confirm a hospital on the CAC register |
| POST | `/api/verify/location` | Resolve GPS to state / LGA and distance |
| GET | `/api/verify/config` | Which verification providers are live |
| GET | `/api/verify/audit` | Recent verification attempts |
| POST | `/api/donors` | Register a donor (identity ticket, consent, blood group, state/LGA, optional coordinates, phone, optional OTP ticket, optional last donation) |
| POST | `/api/donors/login` | Donor JWT from phone, NIN, or donor id |
| GET | `/api/donors` | Donor directory. Admin or test mode only |
| GET | `/api/donors/profile?id=` | One donor and their pledges, without patient names |
| GET | `/api/donors/pledges?donorId=` | Pledges for one donor |
| GET | `/api/donors/matches?bloodType=&state=` | Open requests ranked by urgency |
| POST | `/api/donors/respond` | Accept (`decision` omitted or `accept`) or `decline` a request. Cooldown and ABO/Rh are enforced on accept |
| POST | `/api/donors/toggle-availability` | Pause or resume matching |
| POST | `/api/donors/donation` | Record a donation and start the cooldown |
| POST | `/api/hospitals` | Register a facility (CAC number, licence, accreditation). Pending until verified |
| POST | `/api/hospitals/login` | Hospital JWT from licence id or CAC number. Pending facilities are refused |
| GET | `/api/hospitals` | Verified facilities only |
| GET | `/api/hospitals/posts?hospitalId=` | A facility's requests, including patient names and donor phones. Hospital JWT required |
| GET | `/api/admin/hospitals?status=` | Facilities in `pending`, `verified`, or `rejected`. Admin token or admin JWT |
| POST | `/api/admin/hospitals/approve` | Mark a facility verified |
| POST | `/api/admin/hospitals/reject` | Mark a facility rejected, with a reason |
| GET | `/api/requests?bloodType=&state=` | Open requests, filtered. No patient names |
| POST | `/api/requests` | A verified facility raises a request. Donors are ranked and the first wave is notified |
| GET | `/api/requests/:id/matches` | Ranked compatible donors for that request. Hospital JWT required |
| POST | `/api/requests/status` | The facility sets `open`, `fulfilled`, or `closed` |
| GET | `/api/alerts` | Escalation state |
| POST | `/api/alerts/escalate` | Climb the channel ladder and send the next donor wave if pledges are short |
| GET | `/api/alerts/escalate` | Same as POST. Vercel Cron calls this |
| GET | `/api/notifications` | What was sent, and whether it arrived |
| POST | `/api/notifications/dlr` | Delivery receipts from the SMS provider |
| POST | `/api/rights/access` | Everything held about a person (needs identity check) |
| POST | `/api/rights/export` | Portable copy in machine-readable JSON |
| POST | `/api/rights/withdraw` | Withdraw consent for one purpose, or all |
| POST | `/api/rights/erase` | Erase, severing identity from transfusion records |
| GET | `/api/simulation/presets` | Compatibility matrix and sample scenarios |
| POST | `/api/simulation/run` | Run the matcher against a scenario without writing a real request |

### Registering a hospital

With a CAC provider configured, the RC number is checked automatically and the
hospital goes live on a match. Without one, registration still works and the
hospital lands in manual review, so an operator can check the CAC public portal
by hand and approve it. Either way an unverified hospital cannot post a request.

```bash
curl -H "x-admin-token: $PULSIVE_ADMIN_TOKEN" localhost:3000/api/admin/hospitals
curl -X POST -H "x-admin-token: $PULSIVE_ADMIN_TOKEN" -H "Content-Type: application/json"   -d '{"hospitalId":"hosp_...","reference":"checked on icrp.cac.gov.ng"}'   localhost:3000/api/admin/hospitals/approve
```

Set `PULSIVE_ADMIN_TOKEN` or these endpoints refuse everything, and without it
nothing can ever go live.

### Alert escalation

An emergency alert that silently fails is worse than one that was never sent,
because everyone believes it arrived. A critical request therefore does not
rely on one channel:

| Rung | Channel | Waits |
|---|---|---|
| 0 | SMS (DND route) | sent immediately |
| 1 | Automated voice call | 15 minutes with no response |
| 2 | SMS again | 45 minutes with no response |

The ladder is capped, only runs for `critical` requests, stops the moment a
donor pledges, and closes if the request is fulfilled or withdrawn. A sweeper
climbs it every 30 seconds (`PULSIVE_SWEEP_MS`). In `log` mode nothing leaves
the machine, so the whole ladder is testable with no provider account.

The voice rung is the reason the SMS research mattered: MTN blocks the generic
route between 8pm and 8am, and only the DND route is exempt, so an overnight
emergency cannot rely on the first send.

### Consent and rights

A `consent: true` boolean is not consent evidence. Every purpose is recorded as its
own ledger entry with the notice version, the method, and a timestamp, and
withdrawal adds a record rather than deleting one, so the history is the proof.
Donor registration is refused unless consent exists for each purpose that applies.

Rights requests require a fresh identity check, so they cannot be used to look up
somebody else by guessing a NIN. Erasure severs identity from transfusion records
rather than destroying them: blood safety and haemovigilance need the event, and
the event no longer names anybody.

Errors return `{ "error": "human readable", "field": "input name" }` so forms can show
the message inline under the right input.

## Matching rules

- A donor can pledge when their red cells are ABO/Rh compatible with the
  request, not only when the types are identical. Rh-positive blood is never
  matched to an Rh-negative recipient.
- Donors who are paused, unverified, or inside the post-donation cooldown
  (56 days by default) are not ranked.
- Among eligible donors the score uses exact-versus-compatible type, distance
  (or state and LGA when there are no coordinates), urgency, and time since
  the last donation. A critical request will take a nearby compatible donor
  ahead of a distant exact one. A scheduled request prefers the exact type.
- The first wave of that ranking is notified. If pledges are still short when
  the wait elapses, the next wave is notified. Each person already contacted
  still climbs the SMS / voice ladder.
- One response per donor per request. A decline does not count as a unit.
- `unitsFulfilled` counts pledges; the request closes when every unit is pledged.
- Only a facility in `verified` can raise a request. `pending` and `rejected`
  cannot.

## Data

Default store is Prisma. With no `DATABASE_URL`, the server uses SQLite at
`data/pulsive.db` (gitignored) and seeds it on first boot. Set `DATABASE_URL`
to a Postgres URL for Neon or Supabase. The snapshot row is what requests
mutate; donors, facilities, blood requests, and OTP hashes are also written
to their own tables. OTP rows hold an HMAC of the code, never the code. Donor
rows hold `ninHash`, never the NIN.

`PULSIVE_DATA_FILE` selects the JSON file instead. That file is gitignored,
seeded on first run, and is what `npm test` uses for the durability checks.

Writes are atomic: the file is written to a temporary name, flushed to disk, then
renamed, and the previous good copy is kept as `db.json.bak`. A process killed
part way through a write therefore cannot leave a half-written file, and if one
appears anyway the server recovers from the backup, restores the primary, and
says so in the log. Point `PULSIVE_DATA_FILE` somewhere else to run against a
different store.

The HTTP handlers still talk to one document (`load` / `save`). Prisma and the
JSON file are the two implementations of that pair. Nothing above that layer
knows which one is running.

The test suite runs against a temporary store of its own, so it can never
overwrite the data of a server you are running at the same time.

## Before you launch publicly

Research into Nigerian law surfaced blockers that no amount of code fixes. Work
through these with a Nigerian lawyer before opening sign-ups.

| Blocker | Why it matters | Where to start |
|---|---|---|
| **NIMC and raw NIN storage** | NIMC states storing or verifying a raw 11-digit NIN is illegal and that it disables API access for entities that do. vNIN is the sanctioned path, but it expires in 72 hours, is single use, and is welded to one relying party, so it cannot key a permanent donor record. | Get a **written position from NIMC** before launch. |
| **"Arranges to bleed"** | National Blood Service Commission Act 2021 s.18(1) makes it an offence to collect or **arrange to bleed** a donor without a registered practitioner supervising. Minimum ₦500,000 or 6 months, and **personally against directors**. | Get a **written NBSA no-objection** or a criminal-law opinion. This is why Pulsive notifies and coordinates but never schedules or transports a donor. |
| **NDPC registration** | You are almost certainly a Data Controller of Major Importance on the health limb, regardless of user count. ₦10,000 to ₦250,000 depending on tier, and a named DPO is required. | https://services.ndpc.gov.ng/ |
| **SMS Sender ID approval** | There is **no DLT portal in Nigeria** (that is India's TRAI system). The gate is a per-telco alphanumeric Sender ID, and the DND/transactional route takes **4-6 weeks** to approve. It is the only route that reaches numbers on the national do-not-disturb registry and the only one exempt from MTN's 8pm-8am blackout. | Start with two aggregators in parallel, today. |
| **Hospital licensing** | NBSA requires blood-handling facilities to register and be licensed on the NBMS. Do not onboard an unlicensed hospital. | https://nbms.gov.ng/ |

Why the code is shaped the way it is:

- The NIN digest is a **keyed HMAC**, not a plain SHA-256. Eleven digits is a
  small enough key space that a plain hash is reversible by brute force; a
  pepper held only in `PULSIVE_PEPPER` is not.
- No last-four digits and no exact date of birth are retained. Age is stored
  as a band. Coordinates are optional, kept only when the donor sends them,
  and rounded to about 111 metres so distance ranking does not need a precise fix.
- The site states plainly that Pulsive is a coordination layer and never makes
  medical determinations. That single sentence is the best available mitigation
  on both the NBSA and the NAFDAC software-as-a-medical-device questions.

## Tests

```bash
npm test          # compatibility, HMAC, matching, the API, and a SQLite boot
```

`test/core.test.js` covers ABO/Rh compatibility, ranking (distance, cooldown,
availability, urgency), wave escalation, the NIN HMAC, and the email stub.
The API suite then boots the server on a spare port against a throwaway store.
It covers the rules that matter: NIN format and consent, the name
cross-check (typos, name order, a different person), vNIN handling, ticket issue,
replay and expiry, LGA/state agreement, donor age limits, CAC lookups, hospital
gating, location resolution and the state mismatch, patient verification on blood
requests, blood-type enforcement on pledges, and that no raw NIN reaches the audit log.

## Design

Built from the Figma file: Sora for display, Instrument Sans for body, `#BE123C`
crimson on warm paper, 16px cards, 12px inputs, full-pill buttons.
