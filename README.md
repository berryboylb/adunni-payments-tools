# Adunni Events payments tools

A Cloudflare Worker that gives a [Chord](https://www.chordhq.xyz) AI teammate six payment tools for **Adunni Events**,
a made-up event-rentals business in Lagos. The teammate talks to Adunni (the owner) on WhatsApp; the tools create
Paystack invoices, check payments, list who owes what, draft reminders, cancel invoices and refund duplicate payments.

Paystack **test mode only**: the Worker refuses to start with anything but an `sk_test_` key.

Deployed at `https://adunni-payments-tools.phemmynesce4life.workers.dev`.

## Tools

| Tool | What it does | Writes? |
|---|---|---|
| `create_invoice` | Creates an invoice and a Paystack payment link, returns a message to forward | yes |
| `check_payment` | Asks Paystack whether an invoice is paid; spots duplicate payments (`paid_twice`) | records payments |
| `list_invoices` | Unpaid / overdue / paid / all, re-checked with Paystack (max 5 calls at once) | updates statuses |
| `draft_reminder` | Drafts a reminder with the stored payment link; never sends anything | records the draft |
| `cancel_invoice` | Cancels an unpaid invoice after the owner confirms; never deletes | yes |
| `refund_duplicate` | Refunds a duplicate payment in full after the owner confirms, up to a limit | yes (money) |

Plus `GET /health`, `GET /openapi.json` (no auth) and `POST /webhooks/paystack` (Paystack signature, no tool key).

Every tool answers HTTP 200 with either `{"ok": true, ...fields}` or
`{"ok": false, "error": {"code": "...", "message_for_agent": "..."}}`, so the model always gets a readable result.
Codes: `VALIDATION`, `NOT_FOUND`, `PAYSTACK_UNAVAILABLE`, `PAYSTACK_REJECTED`, `NOT_A_DUPLICATE`, `NEEDS_APPROVAL`,
`OVER_REFUND_LIMIT`, `ALREADY_PAID`, `ALREADY_CANCELLED`. A missing or wrong `X-Tool-Key` is a 401.

## Setup

Needs Node 22+ and a Cloudflare account.

```sh
npm install
npx wrangler login
```

**Local development**

```sh
cp .dev.vars.example .dev.vars        # then fill in PAYSTACK_SECRET_KEY (sk_test_...) and TOOL_API_KEY (16+ chars)
npm run db:migrate:local
npm run dev                           # http://localhost:8787
npm test                              # 162 tests, no network: Paystack and D1 are faked
npm run typecheck
```

**Deploy**

```sh
npx wrangler d1 create adunni-payments          # once; put the database_id in wrangler.jsonc
npm run db:migrate:remote
npx wrangler secret put PAYSTACK_SECRET_KEY     # sk_test_... only
npx wrangler secret put TOOL_API_KEY            # e.g. openssl rand -hex 24; the same value goes into Chord
npm run deploy
curl -s https://<worker>/health                 # {"ok":true,...,"db":"ok"}
npm run openapi -- https://<worker>             # writes openapi.json for Chord (default: the URL above)
```

`REFUND_LIMIT_NAIRA` (default 100000) and `BUSINESS_NAME` are plain vars in `wrangler.jsonc`.
Secrets never go in the repo; `.dev.vars` is git-ignored.

**Paystack webhook (optional).** In the Paystack dashboard, Settings → API Keys & Webhooks → Test Webhook URL:
`https://<worker>/webhooks/paystack`. The tools never depend on it; it just records payments and refund outcomes sooner.

## Calling the tools

```sh
URL=https://adunni-payments-tools.phemmynesce4life.workers.dev
KEY=<your TOOL_API_KEY>
tool() { curl -s "$URL/tools/$1" -H "X-Tool-Key: $KEY" -H 'Content-Type: application/json' -d "$2"; echo; }

tool create_invoice '{"customer_name":"Tunde Bakare","customer_email":"tunde.bakare@example.com","amount_naira":85000,"description":"chairs and canopy","due_date":"2026-10-30"}'
tool check_payment '{"invoice_id":"INV-001"}'
tool check_payment '{"customer_name":"Tunde"}'
tool list_invoices '{"filter":"overdue"}'         # open (default) | overdue | paid | all
tool draft_reminder '{"invoice_id":"INV-001"}'
tool cancel_invoice '{"invoice_id":"INV-001","reason":"Event postponed","owner_confirmed":false}'   # NEEDS_APPROVAL
tool cancel_invoice '{"invoice_id":"INV-001","reason":"Event postponed","owner_confirmed":true}'
tool refund_duplicate '{"invoice_id":"INV-001","transaction_reference":"<ref from check_payment>","owner_confirmed":false}'
tool refund_duplicate '{"invoice_id":"INV-001","transaction_reference":"<ref from check_payment>","owner_confirmed":true}'
```

## Importing into Chord

1. **Admin → Channels & Tools → Tools → Custom tools (API) → Import OpenAPI**, upload `openapi.json`.
   Six operations appear. Re-importing after a change updates them in place.
2. **Admin → Channels & Tools → Developer → API credentials → Add token**: type **Custom**, header `X-Tool-Key`,
   value = your `TOOL_API_KEY`. (The default type, Bearer, sends `Authorization: Bearer …`, which the Worker rejects.)
   The credential applies to every API connection in the workspace.
3. **The teammate.** Custom API tools are available to all teammates (they don't appear in a teammate's own tool
   list); Chord's router picks one per request. **Developer → Route tester** shows which tool a request would pick.
   Leave the built-in **Paystack** opt-in disabled so Paystack is only reached through these tools.
4. **Skill.** Create the teammate with `skill/SKILL.md` as instructions and `skill/references/business.md` as a second
   file. Chord stores skill files by name only, so SKILL.md refers to it as `business.md`.
5. Test in the teammate's chat: "Bill Tunde Bakare ₦85,000 for chairs and canopy, due Friday", "Has Tunde paid?",
   "Who still owes me?", "Remind Bisi about her invoice", "Tunde says he paid twice", "Cancel Bisi's invoice".

## Why our own tools instead of Chord's built-in Paystack connector

- **Invoice records.** Adunni thinks in invoices (INV-004 for Tunde, due Friday), not Paystack transactions. The
  Worker keeps invoices, payments, refunds and reminders in D1, so the agent can answer "who owes me?" and spot a
  second payment for the same invoice.
- **Refund guards on the server.** A refund only happens if Paystack confirms the payment belongs to the invoice,
  another payment for it remains, the amount is within `REFUND_LIMIT_NAIRA`, and it hasn't been refunded before
  (enforced by a UNIQUE constraint). None of this relies on the model behaving.
- **Owner approval on the server.** `refund_duplicate` and `cancel_invoice` refuse with `NEEDS_APPROVAL` unless
  `owner_confirmed` is true. In testing, Chord's route tester executed every matching endpoint, including
  `refund_duplicate`, for "Who still owes me?"; only these guards stopped that from doing anything.
- **Answers written for the model.** Every result has a plain-English summary in naira and "Fri 23 Oct" dates.

## Design notes

- **Paystack is the source of truth.** Tools verify with Paystack on every call; D1 is a record, not proof.
  If Paystack can't be reached the tool says so (`PAYSTACK_UNAVAILABLE`) and changes nothing.
- **Money is integer kobo** everywhere (`src/money.ts`), with `CHECK (amount_kobo > 0)` in the schema.
- **Time budget.** Chord gives a chat turn 60 s. Paystack calls time out at 8 s, retry once on network errors/5xx
  (never on 4xx), and share an 18 s deadline per tool call.
- **Refunds whose outcome is unknown** (timeout, 5xx) are kept as `unconfirmed`. The next call looks the refund up
  in Paystack's refund list before ever sending it again. A 4xx releases the reservation.
- **Known gap:** a Paystack payment link can't be revoked, so a cancelled invoice can still be paid. Any tool or
  the webhook that sees this marks it `paid_after_cancel` and tells the owner to refund or reopen it.

## Layout

```
src/index.ts              app, config check, routes
src/tools/*.ts            one file per tool (route + logic); schemas.ts holds the zod schemas = OpenAPI
src/invoices/             repo.ts (all SQL), service.ts (Paystack checks shared by tools)
src/paystack/             typed client with timeouts, retries and deadline
src/webhooks/paystack.ts  signed webhook
src/openapi.ts            GET /openapi.json; scripts/writeOpenapi.ts writes openapi.json
migrations/               D1 schema
skill/                    SKILL.md and references/business.md for Chord
test/                     vitest; fake Paystack and an SQLite-backed D1
```

## How AI was used

Built with Claude Code (Claude Opus) one step at a time: each tool, its tests and its commit were produced by the
assistant from a written spec, then reviewed before moving on. Product decisions were made by me: approval as a
boolean the server enforces, full refunds only, reminders drafted but never sent, how unconfirmed refunds are
resolved, and the build order. Live testing in Chord and the Paystack dashboard was done by me, with the assistant
reading the D1 and Paystack state to confirm each result. Problems found in Chord are in `FIELD_NOTES.md`.
