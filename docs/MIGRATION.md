# Migrating a platform's names into the registry

For the day a platform joins the registry with names it already has (R11, amalit-registry#19; D-2026-12-25-001, -011). The plan:
the operator imports the names the platform gave up, the platform's server joins **alone** and claims the names it holds, and only
then is any other server approved.

This is an operator procedure. Nothing here is a route, and nothing runs by itself.

## What goes in

Two kinds of name, both loaded by `names-import`:

- **Retired names**: names people released. A retired name is never given to anyone else, so these must be in the registry before
  any server can claim them. Export them from the platform: on amalit-server a released name is a `principals` row with
  `status = 'released'`, for people and organizations alike. One name a line.
- **Reserved words**: the platform's own words (rows with `status = 'reserved'`). Compare them with `pnpm admin:names-reserved`
  and import what is missing with `--as reserved`.

The file lists names people gave up. **Keep it out of the repository and out of chat, and delete it after the import.** The command
never prints a name, the file's path or a hash of either, and the event row holds counts only.

## The command

```
OPERATOR=<you> pnpm admin:names-import --file <path> --as retired|reserved [--skip-invalid] [--dry-run]
```

The file is UTF-8, one name a line. A name is trimmed; an empty line and a line that starts with `#` are skipped, but they count in
the line numbers. Nothing is lower-cased for you.

**Always run `--dry-run` first.** It runs the whole import and rolls it back: no row, no event, the same counts. It takes under a
second for 10,000 names. A real run is one transaction, so it either loads everything or nothing.

What it prints (counts and line numbers only):

| Line | Meaning |
| --- | --- |
| `inserted` | new rows |
| `taken-over` | an expired reservation (`reserved` or `pending`, its window passed) that became the state asked for, as a claim takes it over |
| `present` | the name already is in the state asked for (so a second run of the same file says `present` for every name and changes nothing) |
| `invalid` | lines that are not loadable; their numbers follow as `invalid lines:` |
| `conflicts` | names left as they are; their numbers follow as `conflict lines:` |
| `lines` | lines read, blank and comment lines included |

**Invalid lines.** A name outside the root rule (upper case, a character not allowed, an id-shaped name), a `tmp-` name (the registry
refuses every such name already), and, with `--as reserved`, a word the URN library already reserves (`ama`, `hrn`, `urn`, `platform`,
`server` and the like: no row of it could ever be removed). Any invalid line stops the import: nothing is loaded, the command prints
`failed: names-invalid` and exits 1. Fix the lines, or pass `--skip-invalid` to load the rest and exit 0. Skipping leaves no gap: a
name the registry refuses cannot be claimed either. With `--as retired` a library-reserved word is valid and is loaded.

**Conflicts.** An existing row decides:

| The name is already | `--as retired` | `--as reserved` |
| --- | --- | --- |
| retired | present | conflict |
| a reserved word | conflict | present |
| an expired reservation | taken over | taken over |
| a live reservation | conflict | conflict |
| `active` | conflict | conflict |

A conflict is left exactly as it is. The rest of the file **is** loaded, one event is written with the conflict count, and the command
prints `failed: names-conflicts` and **exits 1**, so that a script cannot go on to approve a server by mistake. Deal with each one,
then run the same file again (a second run changes nothing it already did):

- a live reservation lapses within `RESERVATION_TTL_SECONDS` (an hour at most); run the file again after that;
- an `active` name in the retired export is a finding for the operator, not for this command: someone claimed it (or it was
  imported wrongly). It is never changed by an import;
- a reserved word that should be retired: `pnpm admin:name-unreserve --word <w>`, then the file again. The five words the spec fixes
  stay reserved, which is what you want.

The command never touches `identities`, and the sweep never touches an imported row (a `retired` row has no window; an imported
`reserved` word has the three window columns empty).

## The procedure

1. Import the retired names: `names-import --as retired`, dry run first. Then any reserved words that are missing, `--as reserved`.
   Clear every conflict until a run exits 0.
2. Add and approve **the first server only** (`server-add`, `server-approve`).
3. Raise that server's claim limit to the number of names it must claim plus a margin:
   `pnpm admin:server-set --id <server> --claim-limit-per-day <n>`. The next request reads it. `server-set` has no `--note` and an
   event holds no free text; the event row records who changed which setting and when, and the reason belongs in your own change log.
4. The server runs its preflight and backfill (amalit-server S6). **For the platform's own server, run `pnpm admin:server-set --id <server> --can-claim-platform-roots true` before this step** (one server at most): the registry refuses `hadronmemory.com` and `amalit.ai` (and every `amalit.*` and `*.amalit.*` name) to every other server, and to everyone while it is set on none, so the backfill of the platform's organization cannot claim them until it is. Run `pnpm admin:names-platform-holders` on a copy first. **The claim order** is `hadronmemory.com` first, as a first claim, then the rename from it to `amalit.ai` (the claim carries the receipt of `hadronmemory.com`); a server whose organization already renamed before it joined claims `amalit.ai` directly. Both are confirmed as an organization: a user-kind claim of either is refused `NAME_TAKEN`, and so is a rename the other way or from any other name.

   **The operator scripts** judge the same rule where they write names (amalit-registry#169, merged in #175). A covered name, per state:
   - `names-import --as retired` loads it, as before: a retired row only adds a refusal, and nothing can claim it.
   - `names-import --as reserved` loads it too (a word row that no confirm can reach) and prints its line number (`platform-covered: <n>`, `platform-covered lines: …`, never the name; a covered line whose row is left as it is, like any name, is a conflict and the command exits 1 as usual), so you know of it.
   - `name-restore` refuses it as the restored name (`failed: platform-name-reserved`, nothing written, the whole pass rolled back): it would make an `active` holder that no server can claim. The exception is `hadronmemory.com` or `amalit.ai` while a joined server is named with `--can-claim-platform-roots true`. An old name (`<name> <old name>`, `--retire`) may be a covered name: it is stored as `retired`.
   `names-platform-holders` still lists the rows of a covered name afterwards.
5. Set the limit back to 1,000 (`--claim-limit-per-day 1000`) and check the counts. `stats` comes with R8b (amalit-registry#14);
   until it lands, the counts of the last import and `pnpm admin:events` have to do.
6. Only then approve any other server.
7. Delete the file.

### Sizing the limit and the time

- **The claim limit counts a claim when it is reserved, not when it is confirmed.** A reservation that is released, or lapses, stays
  counted for the day. A backfill that is stopped and resumed will reserve some names twice, and each reservation counts. So the margin
  must cover the names the backfill may reserve twice: allow for every name that could have been in flight at a stop.
- **`names/reserve` allows 120 calls a minute per server** (`LIMIT_RESERVE_PER_MINUTE`), whatever the daily limit. That is about
  **84 minutes for 10,000 names**, at best. The daily limit does not make it faster; plan the window around this.

## Checking it

- A name you imported answers `NAME_TAKEN` on `names/reserve` and `taken` on `names/check`, like any retired name or reserved word.
- Two runs of the same file leave the table as it was (a checksum of `name, state` ordered by name does not change).
- Each real run writes one `names-import` event (target kind `names`, target the state asked for; the details are `inserted`,
  `takenOver`, `present`, `invalid`, `conflicts` and `lines`, all counts). `--dry-run` writes none.
