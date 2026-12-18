# home-finance

A local household finance database (SQLite) with a web UI and a CLI for putting data in, and
a read-only MCP server for asking an AI questions about it.

Needs Node 22.18 or newer. There is no build step: Node runs the TypeScript directly.

```sh
pnpm install
pnpm test
```

## Where the data lives

`~/.local/share/home-finance/finance.db`, readable only by you, and outside this repo so
it can't be committed by accident. Set `FIN_DB` to use a different file.

### Backups

`fin backup` copies the database into `backups/` beside it, with SQLite's `VACUUM INTO`, which is
safe while the app runs. The copy is checked (SQLite's integrity check, the schema version, and the
rows in every table against the database) before it gets its name, `hearth-<YYYYMMDDTHHMMSSZ>.db`,
so a failed one never looks like a backup. Then older ones are deleted: the newest of each of the last
7 days and of the last 4 weeks are kept. `fin backup --before`, for before an upgrade, makes one
that is kept for 30 days. Only files with those names are ever deleted, and nothing when the new
backup failed.

While a backup is being copied and checked, nothing else can save a change, so that the copy and the
check see the same rows. Reading goes on as usual. A change waits for the backup, for up to 5 seconds,
and the backup waits up to 5 seconds to begin. That is a limit on waiting, not on the backup: on a large
database a change that would have to wait longer fails with "database is locked" and changes nothing,
and can be made again once the backup is done.

Backups are **not encrypted**. Each is the whole household's data, 0600 in a 0700 folder, readable
by anyone who has the file. If you copy them off this computer, encrypt them first, and consider
full-disk encryption too.

`fin backup drill <file>` restores one into a new temporary folder, opens it as the app would,
prints how many rows each table has and nothing else, and deletes the folder. Do it once before
relying on backups, and every few months after. The app shows a notice when the newest backup is
more than 3 days old.

A sample daily timer, for Hearth run as a system service by its own user, is in
`deploy/hearth-backup.service` and `deploy/hearth-backup.timer`, limited as the service is: see
[Hosting Hearth yourself](docs/self-hosting.md#running-hearth-as-a-service).

## Putting data in

With nothing in the database, the web UI (see below) first asks who it is for: your name and
year of birth, and optionally a partner or anyone else with how they relate to you (spouse,
registered domestic partner, unmarried partner, dependent). Just yourself is a complete answer,
and people can be added later from **Household** in the Settings menu (the gear beside the month). Every account then
belongs to one of those people or, once there are two, is joint. With two or more people a
switch at the top of the page shows everything together or only what is in one person's
name; a one-person view leaves joint accounts out and says how much that is. The person switch
changes what is shown. It isn't a permission: everyone who can open Hearth can see and change
everything, whichever name is picked. The year of birth and the relationship are recorded for
later tax work and are not used in any calculation yet.

Next comes a list of account kinds: tick every account the household has, name them, say whose
each is, and add them all at once. No numbers are needed at that point. You then get a checklist, grouped by institution, of what each account
still needs: a balance for every account, a transactions file for accounts you spend from,
and a positions file for investment accounts (which brings the balance with it). Each line
opens the right form. An upload you don't need or can't get can be skipped. The checklist
is among the things under **Needs you** on the Overview until every account is ready, and
under Accounts at any time.

Later, open **Accounts**, choose **Add account**, and select any account to record a new
balance, edit it, or close it.

Transactions come from your bank's CSV export. Select the account, open its **Transactions**
tab, and pick the file. You see what it would add before anything is written, and
can say which column is which if the guess is wrong. That choice is remembered per account,
so next month's file from the same bank imports in two clicks. Overlapping files are safe.
An import does not change the balance; record that separately. Exports with no header row
are not supported yet.

Holdings come from your broker's positions export, on the **Positions** tab of an investment
account. A positions file is a snapshot: it replaces what the account held, anything missing
from it is recorded as sold, and the balance can be set to the total. If one file covers
several accounts, you choose which rows are this account's. Say what kind of thing each
holding is (employer stock, a broad fund, cash) the first time; it is remembered per symbol.

Unvested shares (RSUs that haven't vested) go on the **Unvested** tab of a brokerage account.
They are potential, not wealth, so they are stored apart from holdings and never counted in a
balance, the investments total, or net worth; the Investments screen lists them in their own
panel with each vest date. Type vests in one at a time, or import the stock plan's vesting
schedule as an Excel (`.xlsx`) or CSV file, which replaces the vests still to come. They are
valued at the share price implied by the vested shares you hold of the same stock (a position
with a share count), or at a price you type in. Only share grants are handled; options are not.

Everything else, and accounts too if you prefer, goes through the `fin` command:

```sh
./bin/fin help

./bin/fin account add "Checking" --type checking --institution "My Bank"
./bin/fin account add "Car loan" --type loan
./bin/fin balance set "Checking" 8250.10
./bin/fin balance set "Car loan" 18400          # liabilities: the positive amount owed

./bin/fin holding set "Brokerage" ACME --value 24000 --quantity 120 --asset-class employer_stock
./bin/fin import "Checking" ~/Downloads/export.csv --dry-run

./bin/fin income source "Acme" --kind w2 --owner Alex
./bin/fin income add "Acme" --gross 5000 --federal 800 --state 300 --ss 310 --medicare 72.50 --k401 500
./bin/fin income add "Acme" --type rsu_vest --gross 20000 --federal 4400 --state 2046 --symbol ACME --shares 100
./bin/fin tax-payment add --year 2026 --jurisdiction federal --amount 1500
```

Conventions:

- Record a balance for every account on the day you start, so the history doesn't show a
  false jump when a late-added account first appears.
- A balance set twice for the same day replaces the earlier value.
- Holdings are the latest row per account and symbol. Set a sold position's value to 0.
- Transactions are negative for money out. Use `--invert` for card exports that list
  purchases as positive.
- Importing the same CSV twice, or an overlapping export, adds nothing new.

## Bank sync

Instead of exporting files by hand, a courier outside Hearth can drop batches of bank-feed
data into an inbox folder, and `fin sync` applies them. Hearth does not connect to a bank,
holds no bank login, and opens no network port for this: the courier writes a file, Hearth
reads it.

```sh
./bin/fin link                                   # the feed's accounts, and what each is linked to
./bin/fin link <feed account id> "Checking"      # tie one to an account here; the start of the id is enough
./bin/fin feed forget <feed account id>          # take one that is no longer used off that list
./bin/fin sync --dry-run                         # what applying the inbox would do; writes nothing
./bin/fin sync                                   # apply the inbox
./bin/fin sync --file batch.json                 # apply one file, leaving it where it is
./bin/fin sync status                            # last sync, unlinked accounts, anything to review
./bin/fin sync prune --older-than 30             # list batch files older than 30 days; --apply deletes them
```

The inbox is `inbox/` beside the database (`~/.local/share/home-finance/inbox/`, or set
`FIN_INBOX`). A batch is written as `<name>.tmp` and renamed to
`YYYYMMDDTHHMMSSZ_<batch_id>.json` when complete; applied files move to `inbox/processed/`,
refused ones to `inbox/failed/` with the reasons beside them.

The rules it keeps:

- **Linked by hand.** A feed account is tied to one of Hearth's once, with `fin link`. Rows
  for an account that is not linked are reported and not stored, and accounts are never
  created from a feed (the one exception is a database with no accounts at all: see
  "Starting from the feed" below). After linking, `fin sync reapply` picks up what earlier
  batches held.
- **Forgotten by hand.** When a bank connection is replaced, its old feed accounts stay listed
  as not linked. `fin feed forget <feed account id>` takes one off the list, as does Forget in
  the app. It refuses one that is linked (`fin unlink` first) and touches nothing else: no
  transaction, balance, holding, link or batch file. A new batch that mentions the account
  brings it back as not linked. A batch that was already applied doesn't, and nor does
  anything `fin sync reapply` goes back over.
- **One source per account.** An account takes its transactions from CSV files before its
  cutover date and from the feed from that day on. The cutover is the day after the last
  row that came from a file, fixed when the link is made (`--cutover` changes it). A CSV
  import into a linked account leaves out rows on or after the cutover and says so.
- **Only adds.** Applying a batch never deletes or rewrites a transaction. A row the feed
  no longer lists, or now reports with a different date, amount or description, is listed
  under `fin sync status` for you to look at, and stays as it was. `fin sync dismiss <id>`
  settles one. Applying the same batch twice changes nothing.
- **Posted rows only.** A batch with a pending row is refused.
- **Descriptions stay the bank's.** The raw description is what merchant, recurring and
  income rules key on, so corrections made in the app keep working. The feed's merchant
  name and category are kept beside it.
- **Categories.** The feed's categories are translated by a table (`DEFAULT_CATEGORY_MAP`
  in `src/sync.ts`), so a transfer or a card payment counts neither as income nor as
  spending. A category chosen for a merchant in the app always wins. Categories the table
  does not know are left uncategorised and listed by `fin sync`;
  `fin sync map <feed category> <category|none>` adds one, `fin category-map import <file.json>`
  adds many (a JSON object of feed category to category or `null`; ones already set are kept),
  and `fin sync remap` re-files rows already imported. The table in the code holds only the
  feed's own published categories; what is particular to a household stays in its database.
- **Balances.** Recorded on the feed's own date, a debt as the positive amount owed. A
  balance entered by hand for the same day is kept; a pay-stub estimate is replaced;
  between the feed and a positions file, whichever arrives later stands.
- **Holdings.** Recorded through the positions importer. A symbol keeps the kind it was
  given here (employer stock, say); the feed's own word is only a fallback. A position
  missing from a snapshot that claims to be complete is closed with a zero-value row, and
  a complete snapshot with nothing in it is ignored as a likely feed failure. Investment
  accounts take balances and holdings from the feed, not transactions.
- **No account numbers.** A batch carries the feed's opaque ids. A mask, an account
  number, or any field the contract does not name gets the whole batch refused, and runs
  of four or more digits are stripped from account names.

Batch files that have been dealt with stay in `inbox/processed/` and `inbox/failed/`,
readable only by you (files 0600, folders 0700). Each one holds everything the feed sent in
it: balances, holdings and every transaction. Nothing in the database depends on them, and
only `fin sync reapply` reads them again, so clear them out once a sync has settled:
`fin sync prune --older-than 30` lists the ones last written more than 30 days ago, and adding
`--apply` deletes them.

What `fin sync`, `fin link` and `fin sync status` print is ids, names, dates and counts, so
the output can be kept in a log. The amounts and descriptions of transactions under review
are shown only by `fin sync status --details`.

The batch format (`hearth-bank-batch`, version 1) is defined and checked in `src/batch.ts`:
money as decimal strings (`+` in, `-` out, up to four decimal places, rounded half-even to
cents), USD only, and every row's account listed under `accounts`. A batch that is wrong
anywhere is refused whole.

### Syncing from the app

The app can apply the inbox itself, so nobody has to run `fin sync` by hand.

- **Noticing.** When the app is opened, every minute while its tab is in view, and whenever
  the tab comes back into view, it asks the server what is waiting (`GET /api/sync`). That
  is a read: it validates the files in the inbox without applying or moving any of them,
  and answers in counts. Batches that are ready show as "N new batches ready (X accounts, Y
  transactions)" with a **Sync now** button; a file that would be refused shows as a
  warning with its reason, not as an error.
- **Applying.** Sync now calls the same function `fin sync` does, so the checks, the
  all-or-nothing per batch, the cutover rule and the review queue are the same: a sync only
  adds, and a transaction the feed changed or no longer lists goes to review and is never
  overwritten or removed. The answer is a summary in counts.
- **The setting.** "Bank sync" in the Settings menu (the gear beside the month) opens the
  place for all of this. *Ask me first*, the default (stored as `manual`), waits for Sync
  now. *Apply automatically* (stored as `on_open`) applies what is waiting when the app is
  opened, and also when it notices something new while open. The choice is kept in the database (`settings`, key `bank_sync`). The server holds
  the rule: the app only says "something is waiting", and with Manual that changes nothing.
- **New accounts.** A feed account with no account here is shown as "New account found",
  and can be linked there to an existing account on the same side of the ledger, or to a new
  one of the kind the feed suggests. Linking then goes back over the batches already put
  away, as `fin link` followed by `fin sync reapply` would. From the app a link is only
  added; moving one that exists stays with `fin link`. **Forget**, beside Link, takes an old
  one off the list after asking.
- **Reviews.** The same sheet lists the transactions up for review, with what the feed now
  says, and "Keep it as it is" settles one. Nothing there deletes or rewrites a transaction.
- **One at a time.** A sync holds a lock on a file in the inbox (`.sync.lock.db`, which stays
  there, empty and readable only by you), so the app and `fin sync` cannot both be at it; the
  second is told at once that one is already running, without waiting. The operating system
  holds the lock, the way it does for the database, so it ends when the sync does, or the
  moment its process stops for any other reason. There is nothing left behind to clear.
- **A sync that hangs is shown.** Nothing takes the lock from a run that is still alive, so
  while one is at work the app's banner and `fin sync status` say "a sync is running" and
  when it started. After five minutes the banner says that is longer than a sync takes;
  stopping that process (`fin sync` in a terminal, or another copy of the app) frees the inbox.
- **What a request can say.** `POST /api/sync` passes the same gate as every other write
  (this machine's address, this app's own page) and takes `apply`, `auto`, `mode`,
  `dismiss`, `link` or `forget`, and nothing else: any other field is refused. The folder it reads is
  the inbox that goes with the server's database, fixed when the server starts. Batch
  contents are not logged, and the MCP server still reports counts only.

### Starting from the feed

A new database can take its accounts from the feed instead of having each one entered and
linked by hand:

```sh
./bin/fin init --fresh --owner "Sam" --dry-run   # what would happen; creates and renames nothing
./bin/fin init --fresh --owner "Sam"             # a new, empty database, with one person in the household
./bin/fin sync --bootstrap --dry-run             # the accounts that would be made, their kinds, symbols and counts
./bin/fin sync --bootstrap                       # make them, link them, apply the inbox
```

- **`fin init --fresh` never overwrites or deletes a database.** If one is already at
  `FIN_DB` (or the usual place) it refuses and changes nothing. With `--force-new` the old
  file is first renamed to `finance.db.bak-<YYYYMMDDTHHMMSSZ>` in the same folder, readable
  only by you, and a new one is created in its place. To go back, stop the app and rename
  the backup to `finance.db`. Restart the app and the MCP server after either: a running
  one still holds the old file.
- **`fin sync --bootstrap` works only while the database has no accounts.** For the first
  batch it makes one account per feed account: the feed's name for it (the bank's name is
  put in front when two share a name or one has none), a kind worked out from the feed's
  own (`hearthType` in `src/sync.ts`; one it does not recognise is filed by its broad class
  and marked as a guess in the output), the institution, and the owner. Each is linked with
  no cutover, since there are no earlier files for the feed to overlap. Names go through the
  same scrubbing as everywhere else: no account number, mask or last four digits is kept.
- **The owner** is the one person in the household, or `--owner <name>`; with nobody in the
  household yet, `--owner` adds that person. With one person, the app shows no per-person
  tabs or splits, and leaves the owner's name off accounts and income.
- **Files while the feed is silent.** An account started this way has no cutover, so a CSV
  import would leave every row out. Until the feed has sent the account its first
  transaction, the import form (Accounts, the account, Transactions) offers "take files up
  to and including" a day, defaulting to the last day in the file. Importing with that
  choice stores the rows up to that day and sets the cutover to the day after; bank sync
  then leaves alone anything dated that day or earlier, however far back its history goes.
  The day can be moved forward with a later file while the feed is still silent, never back
  behind rows already imported, and not at all once the feed has sent a transaction. The
  setup list shows such an account's transactions as waiting on bank sync, with nothing
  asked of you.
- After that first batch the normal rules are back: a feed account that turns up later is
  reported as unlinked and waits for `fin link`, and running `fin sync --bootstrap` again
  is refused.
- Both dry runs print names, kinds, symbols and counts only, never an amount. The dry run
  of the inbox applies every waiting batch in order and then takes all of it back, so a
  second batch is judged against what the first would have made.

## Asking questions (MCP)

The server opens the database read-only, so nothing a model sends can change it. It does not
create the database or bring it up to date either: if a newer version's changes have not been
made yet, every tool answers "schema behind, start Hearth" until Hearth has been started once.

```sh
claude mcp add home-finance -- node --disable-warning=ExperimentalWarning /absolute/path/to/src/mcp.ts
```

With Hearth run as a service, by a user of its own, use `deploy/hearth-mcp` instead (see
[Hosting Hearth yourself](docs/self-hosting.md#running-hearth-as-a-service)):

```sh
claude mcp add home-finance -- /usr/local/bin/hearth-mcp
```

Tools: `list_accounts`, `net_worth`, `net_worth_history`, `cashflow`, `list_transactions`,
`spending_breakdown`, `portfolio_allocation`, `income_summary`, `sync_status`, `describe_schema`,
`query` (read-only SQL).

`query` can read the tables and columns that `describe_schema` lists, and nothing else. The list is
`MCP_TABLES` in `src/mcp-schema.ts`. What is not on it is refused, and so is whatever a later version
adds, until it is put there: notes, the feed's own ids, what bank sync has up for review, and settings
are all left out.

`spending_breakdown` also gives the Recurring list: bills and subscriptions, with what each section and
both come to. It can be read there and with `query`, and changed only in Hearth.

Whatever a tool returns is sent to the model provider. The database stores no account
numbers or bank logins; keep it that way.

## The web UI

A React app (Vite) in `web/`, served by a small local server that also answers `/api`.
The server listens on this machine only. It reads through a handle that cannot write; the
only changes it accepts are account setup (add, edit, close, record a balance), CSV
imports, budgets, and answers about what it found (below), and only from
the app it served itself, so another website open in your browser cannot alter anything.

```sh
pnpm demo        # made-up household, built UI, http://127.0.0.1:4781
pnpm demo:fresh  # empty database, to see the first-run setup, http://127.0.0.1:4782
pnpm start       # your real data, http://127.0.0.1:4780
pnpm dev         # API and Vite dev server with hot reload (open the Vite address)
```

The demos write to `.demo/` and never touch your real database. `demo:fresh` starts from
an empty database every time it is run. The demo seeder refuses to write anywhere but a demo
folder, replaces only a database it made itself (it leaves a marker in it), and refuses the data
folder whatever it is told. A demo made before there was a marker has to be deleted by hand once.

The app is six tabs (Overview, Spending, Budgets, Investing, Income, Accounts) along the top. On a phone
they float over the foot of the page, under whose money is shown, and fold into one pill as the page is
read: a small scroll up, a tap, or either end of the page brings them back. The Overview leads with how the month is going against its usual and
what needs you, then a tile for each of the rest; Net worth, Setup and the list of transactions
open from it and from the other pages.

The Spending page is one list: every charge of the month by day, the latest first, with what is
still to come above them. Everything else on the page narrows that list. **Month by month** goes
to another month; **Against your usual** shows how each category compares, and selecting one
leaves only its charges; **Recurring** leaves only bills and subscriptions, with the Recurring
list over them; and there is a search, a choice of account, and All / Recurring / One-off.
None of it asks the server for anything: the page has the whole month already.

Spending is split into bills, subscriptions, and one-off purchases. Recurring charges are
inferred: a merchant that charged once a month, for a similar amount, in three recent months.
Select any line on the Spending screen to correct it, or to give a merchant a category of
your own; the answer applies to every month and to later uploads. (From the command line:
`./bin/fin recurring set "merchant name" bill|subscription|adhoc`.) A one-off charge for
exactly what the same merchant charged a month or two earlier is suggested for the Recurring
list.

**Recurring**, on Spending, is also the list of what renews, in two sections: Bills and
Subscriptions. Hearth suggests what belongs there (charged in three recent months, the same
amount twice, or twice about a year apart) and adds nothing by itself: you press **Confirm** or
**Not recurring**, or add an item by hand. An item belongs to whoever owns the account that
pays it until you say otherwise, and one person's view shows theirs and the joint ones. The
totals are of active items only; a yearly price counts a twelfth of itself in a month and all
of itself in a year. Select an item to change it, move it to the other section, pause it, mark
it as cancelled or remove it. When the latest charge is another price (by more than 50 cents and 2
percent), the list asks whether to accept it and changes nothing until you do. A subscription
charged six months running that nobody has touched, or one that shares its category with
another, gets a "Still using this?" that can be answered for good or put off for three months.
All of that changes the list and nothing else: no transaction,
and not how a merchant is classified in the month's figures. It is kept in `recurring_items`,
and `GET`/`POST /api/recurring` read and change it.

**All transactions**, under the headline on Spending, lists the month line by line (date,
description, category, account, amount), which is where to see whether something was
charged twice or what an import brought in. It can be searched and narrowed by account and
category, follows the month and the Together/person choice, and loads a hundred lines at a
time. A merchant's dialog links to it, already searched for that merchant. The list only
reads: `GET /api/transactions` answers one page (at most 200 lines) of one month, with
each line's account by name, and accepts no other method. Nothing in it can be changed or
exported.

**Worth a second look**, at the top of Spending, is a queue of charges well over what the
merchant usually charges, payers seen for the first time, and new prices on the Recurring list.
One is open at a time, with what it was judged by beside the buttons (for a charge, a chart of
the merchant's earlier ones and the usual amount); answering it opens the next, and **Later**
moves it to the end of the line without saving anything. **Looks right** takes the flag off that
one charge (the merchant's next one is judged afresh), and it stays under "Already checked",
where that can be undone. New deposits can be answered one by one there, or all at once as
Hearth guessed them with **Confirm deposits** on the Overview, which offers Undo. Neither
changes a transaction: each is a row of its own, and undoing takes only that row away.
`POST /api/needs` does both, for nothing but what is being asked about at that moment.

**Undo**, there, on the Recurring list and for budgets, takes back the one change it belongs to.
The server gives each change a random receipt and keeps what there was before; Undo says which
change it means and sends the receipt, never an old amount or answer. It works once, and no
longer once the same thing has been changed again, so an old tab or a second device can't undo
what you have changed since.

**Budgets**, with a tab of their own, are an amount a month for a
category, for the whole household. Each is typed in and saved by you: Hearth can say what a
category usually comes to (the middle of the last three whole months, rounded up to the
next $10), and that only fills in the field. A category is marked as close from 85% of its
budget and as over past the whole of it. There is no rollover, no history (an earlier month
is measured against the budgets as they are now), and a category renamed in your
transactions leaves its budget behind, which the dialog points out. The tab sets each budget
against how far the month has got, says what comes next (about how much a day is left, or
which bills are still due), counts how many of the last six months would have been over, and
lists what has no budget yet beside what it usually comes to. The Overview has the short version.

Each transaction upload adds to the same record, so the Spending screen compares months as
they accumulate: money out by kind against money in for up to twelve months, and this month
against the average of the three before it, category by category, cut off at the same day while
the month is open.

Every deposit into a checking or savings account counts as money in, unless it is filed as a transfer
or you mark it as not income. Whether a payer is recurring is inferred (it paid in two of
the last three months, or it is new and reads like a paycheck or has paid twice already).
A payer seen for the first time is shown as a question until you answer it. These are
take-home amounts as they arrived.

Income & tax shows that bank income beside the income entered by hand (`fin income add`:
gross pay and what was withheld), each line marked "from bank" or "entered", and adds the
two for the month and the year. A payer is tied to an entered source by name, or by choosing
the source on the payer's form. In a month where cash pay has been entered for a source,
the entered figures stand and that source's deposits are not added again; in any other
month the deposits fill in. An income source is a revenue stream: one employer, client or
business, with a type (W-2, 1099, business, other). A bank payer with no stream yet gets a
type guessed from its description (payroll wording, contractor platforms, interest) and a
question on the Income screen; answering it creates the stream. Giving a payer the name of a
stream already on record ties it to that one. Hearth asks before changing the type of a stream
already on record, there or on the payer's form, since that changes your tax figures. 1099
and business income seen only in the bank counts toward the estimated-tax reminder.

Each deposit from a W-2 stream is its own paycheck and asks for its own pay stub on the
Income screen, so an employer that pays twice a month has two lines a month. Adding a stub
(a PDF, or the figures typed in) records gross pay and what was withheld for that one
deposit, which then counts as gross instead of take-home. The PDF is read on this machine
with `pdftotext` (the poppler-utils package), Social Security and account numbers are
stripped from its text before anything else sees it, and neither the file nor the text is
kept. Figures are found by the label on their line and shown for you to confirm, with two
checks: take-home against the deposit, and gross less deductions against take-home.

A stub does not have to wait for its deposit. "Add a pay stub" on the Income screen takes
one for a paycheck the bank records do not show yet: it names its employer (a W-2 stream
already here, or a new one, with whose pay it is when the household has more than one
person) and needs the pay date and the take-home pay. It counts as entered pay straight
away and its 401(k), HSA and RSU figures become suggestions as usual. When a deposit from
that employer turns up, from bank sync or an uploaded file, for the same take-home amount
and between three days before and ten days after the pay date, the stub and the deposit
each offer to be tied to the other. Nothing is tied until you say so.

Until it is tied, a stub with no deposit stands for its employer's whole month: that
month's deposits from the employer are not added on top of it, so the paycheck is never
counted twice, and each such deposit says on its line that it is not counted and why. The
other side of that rule is that a second paycheck in the same month is also left out until
the stub is tied to its own deposit; tying it makes the stub stand for that one paycheck,
and the other deposit counts again and asks for its stub.

A stub also says what went somewhere other than the bank: 401(k) (your part, Roth, and the
employer match), HSA (yours and the employer's) and RSU income. Each becomes a suggestion
under that paycheck, and a suggestion never changes anything until you accept it. You
choose which account it belongs to; the choice is kept per income stream, so the next stub
from the same employer arrives already pointed at that account, still waiting for you.
"Add to balance" writes a new balance for the account on the pay date (its latest balance
plus the contribution). It is not offered when the account already has a balance from after
the paycheck, or when the account's own transactions show the same deposit, since the money
is already counted. RSU income points you to uploading positions instead, because a stub
gives dollars, not shares.

Nothing is stored for the totals: it is worked out from the transactions each time, so an
upload or a correction shows up at once.

### What the server will and will not answer

Hearth has no accounts and no passwords of its own. As it comes, nobody is asked to sign in, and only
this machine can reach it. The one way to open it to other devices puts a sign-in in front: see
[Hosting Hearth yourself](docs/self-hosting.md).

- It listens on 127.0.0.1. With `HOST` set to an address other devices can reach it won't start, and
  no other setting changes that. Every setting is checked at start (`src/access.ts`): one that is
  misspelled, empty or of no use stops it, and the message says which.
- Every request passes one gate, `admit` in `src/gate.ts`, before anything is routed or read.
- Every request, reads included, must be addressed to this machine by its own name
  (`127.0.0.1`, `localhost` or `[::1]`). Another site whose domain has been pointed at
  127.0.0.1 is refused. A request that changes something must also come from the page this
  server served, going by its `Origin` and by what the browser reports in `Sec-Fetch-Site`. One that
  came through a proxy is refused whatever it says.
- With `HEARTH_AUTH=tailscale`, `HEARTH_ORIGIN` (the https address it is opened at) and
  `HEARTH_ALLOWED_LOGINS`, there is a second entrance at `127.0.0.1:4788`, for Tailscale Serve on the
  same machine to pass other devices on to. Nothing is answered there, the page included, without a
  login on that list, which is taken from the one header Serve sets. Changes, and reads of the data,
  must come from Hearth's own page at exactly that address. Everyone who is turned down gets the
  same sentence and a closed connection, with none of what they sent read; the log says why, once an
  hour at most, and names only a login that isn't on the list. A change to how bank sync runs or what
  it is linked to has to say it was confirmed (the page asks first), and the log says only that a
  bank sync setting was changed.
- No other site is ever given permission to read an answer or to send more than a browser lets any
  page send: no `Access-Control-*` header is sent, and `OPTIONS` is refused. Only `POST` and `PATCH`
  change anything, and only as JSON.
- Whose view is asked for (`owner` or `who` in a request) has no part in whether the request is
  let in. It only narrows the answer, and anyone who can ask for one person's view can ask for
  everyone's.
- Every response carries a content security policy (scripts, styles and data from this
  server only, no framing) and the usual no-sniff, no-referrer and same-origin headers.
- A malformed address or request gets a 400. A fault inside the server gets a plain 500
  with no detail. The log gets the kind of error and up to three places in the code it came
  from, as paths inside this repository, and never its message, which could hold a name, an
  amount or a line of a file.
- A request's headers have 30 seconds to arrive, or 10 at the entrance for other devices. Then its
  body has 30 seconds, and a file 120 seconds in all, as long as it never stops for 30. One that is
  still not all there is ended. A body may be 64 KB, or 8 MB for a file, and one that says it is larger
  is refused before any of it is read. One file comes in at a time, from either entrance: another
  gets a 429 until it is in. A 413 or 429 closes the connection behind it, so the rest of what was
  sent is never read. Files are read in memory and never saved, given back or logged.
- Once it is listening, Hearth tries its own ports at this machine's other addresses (its home
  network or tailnet address, say, read from `/proc/net`) and warns loudly if any of them answers there.
- With `HEARTH_AUTH=tailscale`, Hearth also asks `/usr/bin/tailscale serve status` once at start, and warns
  loudly if Funnel is on for any port, or if Serve passes requests anywhere but the second entrance
  (the first, with no sign-in, above all). If it can't tell, it says so, and never that Funnel is off.
  Neither check holds up the start.

The MCP server reads through a handle that is opened read-only and set to query only. Tools
that add things up return totals; individual transactions come only from `list_transactions`
and `query`. Any result that carries text written by a bank, merchant or payer comes wrapped
as `{ notice, untrusted_data }`, the notice saying that the text is data and never an
instruction. `sync_status` gives counts and times only. The `query` tool runs each query in
a separate process that is stopped after 5 seconds, returns at most 500 rows, and runs one
`SELECT` (or `WITH ... SELECT`) at a time. It runs against a copy in memory of the listed tables and
columns, made from a read-only handle that is closed first, so nothing else is there to be read however
the query is written; `ATTACH`, `PRAGMA`, several statements, anything that is not a read, and
functions that load code or touch files are turned away before they reach the database. That check
reads the query's text, so nothing rests on it alone: the copy has no room left for an attached
database, and extension loading is off, so SQLite refuses both as well.

## Hosting it yourself

Hearth answers only your own computer, with no sign-in. Anything else needs one: without it, Hearth refuses
to listen anywhere else, and no setting changes that.

- **Local only:** the way it comes. Open `http://127.0.0.1:4780` on this computer.
- **Private network**, for your phone and laptop too: Tailscale, with a sign-in and a list of who may come
  in. Recommended.
- **Public internet**, from any browser: planned, not available yet.

[Hosting Hearth yourself](docs/self-hosting.md) covers all three, and running Hearth as a service: a release
built from a tagged commit, as a user of its own, with samples in `deploy/`, and how to upgrade and go back.
The person switch changes what is shown. It isn't a permission.

## Layout

| File | Purpose |
| --- | --- |
| `src/db.ts` | Schema, migrations, read-write and read-only handles |
| `src/ledger.ts` | All writes |
| `src/queries.ts` | All reads, shared by the CLI and the MCP server |
| `src/import-csv.ts` | Bank CSV importer (transactions) |
| `src/import-positions.ts` | Broker positions importer (holdings) |
| `src/batch.ts` | Bank-sync batch contract: validation and normalisation |
| `src/sync.ts` | Bank sync: linking, applying batches, the inbox, category map, reviews, starting from a feed |
| `src/fresh.ts` | `fin init --fresh`: a new database, with the old one renamed aside |
| `src/import-vesting.ts` | Stock plan vesting schedule importer (unvested shares) |
| `src/xlsx.ts` | Minimal reader for Excel `.xlsx` files |
| `src/cli.ts` | The `fin` command |
| `src/mcp.ts` | The MCP server |
| `src/mcp-schema.ts` | The tables and columns the MCP `query` tool can read, and the copy it reads them from |
| `src/timed-query.ts` | Runs the MCP `query` tool's SQL in a separate process with a time limit |
| `src/spending.ts` | Bills, subscriptions and one-off detection; money in; month-to-month trends |
| `src/recurring.ts` | The Recurring list: what is on it, when each is next due, what it all comes to, and what is suggested for it |
| `src/recurring-actions.ts` | Every change to that list (`POST /api/recurring`), and the way back from each |
| `src/transactions.ts` | One month's transactions a page at a time, for the app's read-only list |
| `src/income.ts` | Bank deposits as income, tied to the income entered by hand |
| `src/paystub.ts` | Pay stub PDF reader: local text extraction, redaction, figures by label |
| `src/overview.ts` | One month's data for the UI |
| `src/home.ts` | What the Overview leads with: what needs you, unusual charges, who paid, bills coming up |
| `src/budgets.ts` | Budgets: setting and removing them, how a month stands against them, what a category usually comes to |
| `src/needs.ts` | What can be settled in one press and undone: confirming new deposits, marking an unusual charge as fine |
| `src/as-one.ts` | A change made whole or not at all |
| `src/access.ts` | Where Hearth listens and who may reach it: the settings, checked at start |
| `src/gate.ts` | The gate every request passes, at the entrance for this machine and at the one for other devices |
| `src/routes.ts` | The list of every address under `/api`, which the server and the test of the gate both go by |
| `src/receipt.ts` | The receipts that undoing goes by: made at random, compared in constant time |
| `src/fault.ts` | What the server's log says of a fault: the kind of error and where in the code, never its message |
| `src/names.ts` | Merchant and account names as they are shown: without anything that may be part of an account number |
| `src/guard.ts` | What stops `fin` and the MCP server from running Node with options of anyone else's choosing |
| `src/server.ts` | Local web server: `/api` plus the built UI |
| `src/setup.ts` | Checks and applies account setup and CSV imports sent from the UI |
| `src/seed-demo.ts` | Sample household for the demo. Its businesses and banks all have plainly made-up names ("Example", "Sample", "Demo"), and should keep them |
| `src/demo-path.ts` | Where the demo may be written, and what it may replace |
| `docs/self-hosting.md` | The guide to hosting Hearth yourself |
| `scripts/release.ts` | Builds a release from a tagged commit, installs it, and switches between releases |
| `deploy/` | Samples for running Hearth as a system service by a user of its own |
| `scripts/public-scan.ts` | `pnpm scan:public tree <dir>` or `history <dir>`: stops databases, bank files, images, unmarked fixtures and secrets from reaching the public repository |
| `scripts/hooks/real-identifiers.mts` | The public repository's pre-push check against a private list of real names, kept outside every repository |
| `.github/workflows/ci.yml` | What GitHub checks on a pull request: the scan above, gitleaks over the whole history, types, tests and the build |
| `web/` | The React UI |
| `web/src/icons/` | The drawings beside spending categories. `groups.tsx` is generated and kept as it came; `GroupIcon.tsx` is what the pages use |
