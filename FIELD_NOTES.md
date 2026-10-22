# Field notes

Problems hit while building and testing on Chord, best first. One section per issue.

---

## 1. The agent answered a payment question without calling the tool

**What happened** (including the exact error): Asked "Has X paid?", Femi answered straight away, with no
`check_payment` call under "How I did this". It guessed from earlier messages in the chat, then corrected itself on
the next turn. Payment status changes minute to minute, so an answer from memory can tell Adunni a customer paid
when Paystack says otherwise, or the reverse.

**How I found the cause:** Femi's own self-correction on the next turn, confirmed with "Why this reply", which
showed no tool call behind the first answer.

**Fix / workaround:** A mandatory-tool rule at the top of SKILL.md ("Every question about whether someone has paid,
what is owed, or a refund MUST call check_payment or list_invoices first, every time, even if you checked a minute
ago"), and `check_payment`'s OpenAPI description now starts "Always call this before saying anything about payment
status; results go stale within minutes."

**What Chord could change:** A way to mark a tool as required for certain kinds of question, or to flag replies
about money that used no tool call.

---

## 2. Route tester ran every matching tool live, including write tools

**What happened** (including the exact error): Admin → Channels & Tools → Developer → Route tester, request
"Who still owes me?", with "Execute the match (live call)" ticked. The dry run ranked `list_invoices` at 95% and the
rest far below (`create_invoice` 5%, `refund_duplicate` 3%). The live run reported "Successfully executed 5
endpoint(s)" with "Best match: Aggregated Results (5 sources)" and called all five tools, including the two that
create invoices and move money. They came back `{"ok":false,"error":{"code":"VALIDATION",...}}` and `check_payment`
returned "Give either invoice_id or customer_name."

**How I found the cause:** The result panel showed a response from every endpoint, not just the best match. I then
counted rows in the D1 database: 0 invoices, 0 payments, 0 refunds, 0 reminders, so nothing had changed.

**Fix / workaround:** Nothing broke only because the tools defend themselves: every write tool validates its input,
and `refund_duplicate` / `cancel_invoice` refuse unless `owner_confirmed` is true, checked on the server. Any tool
that relied on the AI behaving would have run with invented arguments. I now only tick Execute for read-only requests.

**What Chord could change:** Execute only the best match (or matches above a threshold), never auto-execute
write (POST) operations from a test without a confirmation, and label which tools change data.

---

## 3. Simulator blocked until "Allow Approved Apps" was turned on

**What happened** (including the exact error): [fill in: where you were, what you clicked, the exact message]

**How I found the cause:** [fill in: how you worked out that "Allow Approved Apps" was the setting]

**Fix / workaround:** Turned on "Allow Approved Apps" [fill in: where this setting lives].

**What Chord could change:** [fill in: e.g. say which setting is blocking access in the error itself]

---

## 4. The API credential defaults to "Authorization: Bearer", although the OpenAPI file declares an X-Tool-Key header

**What happened** (including the exact error): After importing `openapi.json` (which declares an `apiKey`
security scheme in the `X-Tool-Key` header), Developer → API credentials → Add token defaulted to type Bearer,
header `Authorization`, "Sent as "Bearer <value>"". Saved like that, every tool call would reach the Worker
without `X-Tool-Key` and get a 401 `UNAUTHORIZED`.

**How I found the cause:** The saved credential was listed as "X-Tool-Key · Bearer · Authorization": the name was
just a label. The type dropdown had a third option, Custom.

**Fix / workaround:** Type Custom, header `X-Tool-Key`, raw value ("Sent as the raw value"). The tool's Test
button then returned 200 `{"ok":true,...}`.

**What Chord could change:** Pre-fill the credential from the imported spec's `securitySchemes` (type apiKey, in
header, name X-Tool-Key). Also: the credential "Applies to every API connection in this workspace", so a second
connection would receive this key too; per-connection credentials would be safer.

---

## 5. Skill reference file paths are flat, and the model skips reference files

**What happened** (including the exact error): SKILL.md pointed to `skill/references/business.md`. Asked "What do
we charge for a Chiavari chair?", Femi called `cognition__skill_read_file` twice and got "Error: NOT_FOUND. The skill
operation could not be completed", then succeeded with plain `business.md`. After fixing the path, Femi still said
three times that a listed customer (Bisi Ade, then Emeka Eze) "isn't on the regular customers list", with no
file-read step in that turn, even after SKILL.md said to read the file before saying so.

**How I found the cause:** The "How I did this" steps under each reply: NOT_FOUND on the nested path, and no
`skill_read_file` step at all in the turns where it got the customer wrong. The file in Chord was complete (3,111
characters, the customer's row at character 1,989).

**Fix / workaround:** Refer to the file as `business.md`, and copy the regular-customers list into SKILL.md, which
is always loaded. A repo test keeps the two lists in step.

**What Chord could change:** Keep uploaded folder paths (or document that files are stored by name), and make it
clearer when reference files are read: e.g. let a skill mark a file "always include", or show a warning when a
reply makes claims about a file that wasn't read.

---

## 6. Skill name not taken from the SKILL.md frontmatter

**What happened** (including the exact error): SKILL.md starts with `name: adunni-payments`, and the editor's own
hint says a portable SKILL.md uses YAML frontmatter with name and description. The review page and the skill list
still showed "Untitled skill" for v1–v5.

**How I found the cause:** The frontmatter displayed correctly in the file preview; the name field in Edit skill
draft simply said "Untitled skill".

**Fix / workaround:** Typed the name into Edit skill draft → Skill name (v6/v7).

**What Chord could change:** Fill the skill name from the frontmatter `name` when it's present.

---

## 7. Memory carries over between conversations

**What happened** (including the exact error): In brand-new conversations, Femi kept apologising for a refund
approved in an earlier chat, and once said "I suggested this address once before and then asked for it as if I had
none", which never happened in that conversation.

**How I found the cause:** Earlier replies showed `cognition__search_memories` steps; content from old chats kept
appearing in new ones.

**Fix / workaround:** Added to SKILL.md: once an action is done, don't revisit it unless Adunni asks.

**What Chord could change:** Show which memories were used in a reply, and let an admin clear or scope them per
conversation.

---

## 8. Smaller UI points

- **Role field:** the 80-character limit only shows after "Create teammate", as "role_name exceeds max length of 80"
  (internal field name, no counter).
- **Per-teammate tools:** custom API tools don't appear in a teammate's Settings → Tools list; "Add tool" links back
  to the workspace tools page. There is no way to see or limit which teammate can call `refund_duplicate`.

---

## Not Chord: Paystack's refund list can't be filtered by transaction

**What happened:** Designing for a `POST /refund` that times out (the refund may or may not exist), I needed to look
up "is there a refund for this transaction?". Paystack's docs page returned 403 to automated fetching; its official
OpenAPI spec (PaystackOSS/openapi, `paths/refund.yaml`) lists only `perPage`, `page`, `from` and `to` for
`GET /refund`, with no transaction filter. This was found while designing, not hit live.

**Fix / workaround:** A refund whose outcome is unknown is stored as `unconfirmed`. Before ever retrying, the tool
lists refunds from just before the attempt and matches `transaction_reference` itself, up to 5 pages; if it can't
tell, it stays unconfirmed and never sends a second refund. The signed `refund.*` webhook also settles it.
