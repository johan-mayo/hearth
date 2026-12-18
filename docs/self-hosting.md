# Hosting Hearth yourself

Hearth holds your household's finances. It answers only the computer it runs on until you set up a sign-in,
and no setting gets around that. This guide covers the setups there are, safest first.

Every name in it is an example: `box` for the computer, `example-tailnet` for the tailnet, `alex@example.com`
for a login. Use your own, and see [the machine's name](#3-turn-on-https-with-a-dull-name) before choosing it.

## Which one do I need?

- **Only on this computer: [Local only](#local-only).** No sign-in, and nothing else can reach it.
- **Also on my phone or laptop: [Private network](#private-network-with-tailscale)**, with Tailscale and a
  sign-in. Recommended.
- **From any browser, with nothing installed: [Public internet](#public-internet-planned).** Planned, not
  available yet.

Anything off this computer needs a sign-in, so it is one of the last two.

## Before you start

- **Try it with made-up data first:** `pnpm demo` starts Hearth at `http://127.0.0.1:4781` with a sample
  household, in `.demo/` beside the code, never in your own data.
- **Set up backups, and restore one,** before anything else: see [Backups](#backups).
- **Recommended, not required:** full-disk encryption, swap included, on the computer and on whatever holds
  the backups. Hearth doesn't encrypt anything itself.
- **Run a release, as a user of its own,** not the development folder: see the next section. A local-only
  setup can skip this and run `pnpm start` from the folder, as long as nothing else there changes under it.

## Running Hearth as a service

Run from a development folder, Hearth serves whatever is checked out and built there: switching branches,
or a build, changes it. A service runs a **release** instead: one tagged commit, built once, in a folder of
its own that only root can change. It runs as a system user made for Hearth alone (`hearth`), with its data
in `/var/lib/hearth`, whose files only that user can open.

You need Node 22.18 or newer at `/usr/bin/node`, from your distribution or Node's own packages (root's, not
in a home folder), pnpm, and `pdftotext` (poppler) for pay stubs.

### Build and install a release

`scripts/release.ts` builds a release, installs it, and switches between releases:

```sh
pnpm install                                       # once, in the development folder: fills pnpm's store
git tag v0.2.0                                     # the commit to release
node scripts/release.ts build v0.2.0 --out ~/hearth-v0.2.0
sudo install -d -m 0755 /opt/hearth                # once
sudo node scripts/release.ts install ~/hearth-v0.2.0 --prefix /opt/hearth
sudo node scripts/release.ts switch v0.2.0 --prefix /opt/hearth
node scripts/release.ts list --prefix /opt/hearth  # * marks the one current points at
```

- **build** runs as you, **never as root or under sudo**: it runs pnpm and the web build, which run code from
  the package store. It works in a temporary folder beside `--out`, and takes the commit from git, not from
  the folder, so nothing uncommitted goes in. Dependencies come from the lockfile and the local package
  store, without running any package's install scripts (`--online` lets it download). What it keeps is
  only what the app runs: `src/`, `web/dist/`, the runtime dependencies as real files, `package.json`,
  `LICENSE`, the README and `RELEASE.json` (version, commit, when it was built). No links, and nothing
  naming the folder it was built in. A commit without a tag needs `--untagged`.
- **install** copies it to `/opt/hearth/<version>`, folders 0755 and files 0644, and never over a release
  already there. The prefix must be a real folder owned by whoever installs, which nobody else can write to,
  and so must every folder above it.
- **switch** points `/opt/hearth/current` at a release in one step. A running Hearth keeps the release it
  started with until it is restarted.

### A user of its own

The files in `deploy/`, beside this guide's folder, are samples for this. Read each before you put it in place, and change
the paths in it if yours differ.

| File | Goes to | What it is |
| --- | --- | --- |
| [`hearth.service`](../deploy/hearth.service) | `/etc/systemd/system/` | Hearth itself, as `hearth`. Its data is `/var/lib/hearth`, 0700 and that user's alone, and everything in it is 0600. Settings come from `/etc/hearth/hearth.env`, root's and 0600, which `hearth` can't read back. It can write nowhere else, can't see home folders, and has no capabilities |
| [`hearth-backup.service`](../deploy/hearth-backup.service), [`hearth-backup.timer`](../deploy/hearth-backup.timer) | `/etc/systemd/system/` | The daily `fin backup`, as the same user, limited the same way |
| [`fin`](../deploy/fin), [`hearth-mcp`](../deploy/hearth-mcp) | `/usr/local/bin/`, root's, 0755 | `fin` and the MCP server for you, run as `hearth` through sudo |
| [`fin-as-hearth`](../deploy/fin-as-hearth), [`mcp-as-hearth`](../deploy/mcp-as-hearth) | `/usr/local/libexec/hearth/`, root's, 0755. That folder and `/usr/local/libexec` are root's too, and writable by nobody else | What sudo runs. They start in `/`, with an empty environment but `FIN_DB`, `PATH` and `LANG`, and run Node on the current release |
| [`hearth.sudoers`](../deploy/hearth.sudoers) | `/etc/sudoers.d/hearth`, root's, 0440 | Lets you run those two as `hearth`, and nothing else. Change `OWNER` to your login. Needs sudo 1.9.3 or newer (`sudo -V`) |

As root, with the samples read and changed:

```sh
useradd --system --user-group --home-dir /var/lib/hearth --no-create-home --shell /usr/sbin/nologin hearth
install -d -o hearth -g hearth -m 0700 /var/lib/hearth
install -d -m 0755 /etc/hearth /usr/local/libexec/hearth
install -m 0600 /dev/null /etc/hearth/hearth.env      # settings go here: see Settings
install -m 0644 deploy/hearth.service deploy/hearth-backup.service deploy/hearth-backup.timer /etc/systemd/system/
install -m 0755 deploy/fin deploy/hearth-mcp /usr/local/bin/
install -m 0755 deploy/fin-as-hearth deploy/mcp-as-hearth /usr/local/libexec/hearth/
install -m 0440 deploy/hearth.sudoers /etc/sudoers.d/hearth
visudo -cf /etc/sudoers.d/hearth                     # must say "parsed OK"; if not, remove the file at once
systemctl daemon-reload
systemctl enable --now hearth hearth-backup.timer
systemd-analyze security hearth
```

To bring an existing database along, stop whatever uses it first, then, as root:
`install -o hearth -g hearth -m 0600 <your finance.db> /var/lib/hearth/finance.db`. Check first that
nothing was left beside the old one: no `finance.db-journal`, `finance.db-wal` or `finance.db-shm`. If
one was, open the database with the old Hearth once more, so that SQLite finishes with it, and stop it
again before copying.

Everything that writes to the database runs as `hearth`, with umask 0077: the service, `fin`, the MCP server
and the backup timer. Nobody gets at the data folder through a group.

**Why sudo runs a script, not Node.** sudo matches a command's arguments as one string, so a rule for
`/usr/bin/node … src/cli.ts *` would also let through an argument that *ends* with `src/cli.ts`, followed by
Node's `-e` and any code. A fixed script can only hand what it is given to `fin`. As a second line, `fin`
and the MCP server stop before doing anything if Node was started with any option but
`--disable-warning=ExperimentalWarning`, if `NODE_OPTIONS` is set, or if `fin` is given one of Node's own
options. A socket-activated unit running as `hearth` would do the same work as the sudo rule; the samples
use sudo because it is less to set up.

**Files go in on standard input.** `fin` here is `/usr/local/bin/fin`, the wrapper above: it runs `fin` as
`hearth`, starting in `/`, which can't read your files, as it should be. What you pipe into it is read as
`hearth`, so nothing has to be shared, through a group or an open folder:

```sh
fin inbox add < batch.json            # checked, then put in the inbox as hearth's, 0600; fin sync applies it
fin import Checking - < export.csv    # - in place of the file
fin category-map import - < map.json
```

Whatever fetches bank batches for you hands each one over with `fin inbox add`, through the same wrapper. A batch that wouldn't be
applied is refused, and nothing is added. `fin sync --file`, `fin link --file` and `fin backup drill <file>`
still take a path: a full path to a file `hearth` can read, such as a backup in `/var/lib/hearth/backups/`.

**Check what `hearth` runs.** `/usr/bin/tailscale` and `/usr/bin/pdftotext` must be root's, writable by
nobody else, and runnable by `hearth`. The units set `PATH=/usr/bin:/bin`, and Hearth calls
`/usr/bin/tailscale` by its full path.

```sh
ls -l /usr/bin/node /usr/bin/pdftotext /usr/bin/tailscale
sudo -u hearth /usr/bin/pdftotext -v
sudo -u hearth /usr/bin/tailscale serve status --json > /dev/null && echo can read Serve
```

If Tailscale won't show `hearth` the Serve status, Hearth says at each start that it couldn't check Funnel.
That is fine: **never make `hearth` the Tailscale operator**, which would let it change Serve. Check Funnel
by hand instead (see [Turn on Serve](#6-turn-on-serve-never-funnel)).

### Upgrading, and going back

1. `fin backup --before`. That one is kept for 30 days.
2. Build and install the new release, switch to it, and `sudo systemctl restart hearth`.
3. Check that the app opens, and that the log (`journalctl -u hearth`) says at start what it always says.

To go back, switch to the release before and restart. If the new one changed the database (`fin backup
drill` on a new backup shows a higher schema version), the old one won't run on it: the app stops at start
(and isn't restarted over and over), and `fin` and the MCP server refuse, each saying the database is from a
later release. `fin backup` still works. Put the `--before` backup back first: drill it, stop Hearth, and
as root remove whatever SQLite left beside the database, which belongs to the one being replaced and would
otherwise be applied to the backup, then put the backup in its place:

```sh
rm -f /var/lib/hearth/finance.db-journal /var/lib/hearth/finance.db-wal /var/lib/hearth/finance.db-shm
install -o hearth -g hearth -m 0600 /var/lib/hearth/backups/<the backup> /var/lib/hearth/finance.db
```

Anything entered since the upgrade is lost. A release, once installed, is never changed, so going back runs
exactly what ran before.

## Local only

```text
this computer
┌──────────────────────────────────────────────────────────────┐
│ browser ──────────► 127.0.0.1:4780  Hearth ──► finance.db    │
│ AI client ─ stdio ► mcp ───────── read-only ──► finance.db   │
└──────────────────────────────────────────────────────────────┘
```

Open `http://127.0.0.1:4780`. There is no sign-in.

**What it protects against:** everyone who isn't at this computer. Hearth listens on 127.0.0.1 only, answers
only requests addressed to this computer by its own name, and takes changes only from its own page, so a
website open in your browser can't use it either.

**What it doesn't:** anyone, or any program, on this computer, under any account, can open
`http://127.0.0.1:4780` and see everything, since it has no sign-in. Use it on a computer only you and people
you trust use. Anyone holding the disk or a backup can read everything too, unless they are encrypted.

It can't be opened to other devices as it is: given an address other devices could reach and no sign-in,
Hearth won't start, and no setting changes that.

## Private network with Tailscale

Your devices reach Hearth through [Tailscale](https://tailscale.com), a private network between them, and
Tailscale tells Hearth who is asking. Hearth lets in only the logins you list.

```text
phone, laptop                           this computer
┌─────────────────────┐                 ┌──────────────────────────────────────────────────────────┐
│ Tailscale app       │                 │ tailscaled: Serve, tailnet address, port 443             │
│ https://box.        │ ── encrypted ─► │   removes any identity header it was sent,               │
│  example-tailnet.   │                 │   adds its own Tailscale-User-Login                      │
│  ts.net             │                 │        │                                                 │
└─────────────────────┘                 │        ▼                                                 │
 only devices the                       │ 127.0.0.1:4788  remote entrance ─┐                       │
 access rules let in                    │   on the list? if not, 403       ├─► Hearth ─► finance.db│
                                        │ 127.0.0.1:4780  local entrance ──┘                       │
                                        │        ▲                                                 │
                                        │ browser on this computer, no login                       │
                                        └──────────────────────────────────────────────────────────┘
```

No port is opened on your router, and nothing is reachable from the internet. **Who sees what:** Tailscale
sees which devices connect and when, not what Hearth shows them. Anyone can see the machine's name, from
public certificate logs. Each login on your list sees **everything** in Hearth: the person switch changes
what is shown, and isn't a permission.

### 1. A Google account to sign in with

Turn on 2-step verification, with a passkey or security key rather than text messages. **That account now
controls who gets in**, so treat it like the key to the house.

### 2. Make the tailnet

Make the tailnet with **Sign in with Google**. In its admin console:

- Turn on **device approval**, so a new device can't join until you approve it.
- Keep **key expiry** on. Each device signs in again every 180 days, unless you shorten it.
- Later, once two of your devices are in: turn on
  [Tailnet Lock](https://tailscale.com/docs/features/tailnet-lock), with two of them as signing devices, and keep
  its disablement secrets in your password manager. Device approval doesn't help if someone takes over the
  Google account, since that account can approve devices. Tailnet Lock does.

### 3. Turn on HTTPS, with a dull name

Turn on MagicDNS and HTTPS. Before that, give the computer a dull name (`box`) and pick the tailnet's name.
**Neither should contain a person's name**: the
[certificate puts both in a public log](https://tailscale.com/docs/how-to/set-up-https-certificates).

### 4. Access rules

The default rules let every device reach everything. Replace them with rules that let your login reach
port 443 on this computer, and nothing else:

```jsonc
{
  "hosts": { "hearth-box": "100.64.0.10" },            // this computer's tailnet address
  "grants": [
    { "src": ["alex@example.com"], "dst": ["hearth-box"], "ip": ["tcp:443"] }
  ],
  "tests": [
    { "src": "alex@example.com",
      "accept": ["hearth-box:443"],
      "deny": ["hearth-box:22", "hearth-box:4780", "hearth-box:4788"] }
  ]
}
```

The `tests` make Tailscale refuse a later edit that opens more. Check the rules hold none of these: an
allow-all grant, `autogroup:member`, a `funnel` attribute, or tags. Without the `funnel` attribute nobody in
the tailnet can turn Funnel on. These rules were put together from Tailscale's documentation: check them
against it.

### 5. This computer: Tailscale and Hearth's settings

Install Tailscale from its own package repository, sign in, and approve the device. Leave Tailscale SSH off.

Then Hearth's settings, in `/etc/hearth/hearth.env` (root's, 0600). For now the list names **nobody real**,
so that you can see the door is shut before you are let in:

```sh
HEARTH_AUTH=tailscale
HEARTH_ORIGIN=https://box.example-tailnet.ts.net
HEARTH_ALLOWED_LOGINS=nobody@example.com
```

`sudo systemctl restart hearth`, then `journalctl -u hearth`: the log says where both entrances are, that
Hearth answers on none of the computer's other addresses, and that Serve isn't passing anything on yet.

### 6. Turn on Serve, never Funnel

```sh
sudo tailscale serve --bg --https=443 http://127.0.0.1:4788
tailscale serve status
```

It must show one line, to `http://127.0.0.1:4788`, and say *tailnet only*. Restart Hearth: the log should
say that Serve passes requests to the remote entrance only, and that Funnel is off.

**Never turn on Funnel**, and never point Serve at 4780, the entrance with no sign-in. Hearth checks both at
every start and warns loudly; a Funnel visitor has no login and gets 403, but don't rely on that. If the log
says it couldn't check, look yourself: `tailscale serve status` and `tailscale funnel status` must show no
Funnel.

On this computer, keep using `http://127.0.0.1:4780`. Tailscale may send no login for requests a computer
makes to itself, so the ts.net address might answer 403 here.

### 7. Laptop

- Screen lock on. Disk encryption recommended.
- Install Tailscale, sign in with Google, approve the device.
- Open `https://box.example-tailnet.ts.net`: **403**, because the list names nobody real. This shows that
  being on the tailnet isn't enough.
- Claim to be the listed login:
  `curl -H 'Tailscale-User-Login: nobody@example.com' https://box.example-tailnet.ts.net/api/month` gives
  **403**. Serve replaced the forged login with yours.
- Put your login on the list, and no one else's: `HEARTH_ALLOWED_LOGINS=alex@example.com`. Restart Hearth
  and reload: Hearth opens.
- `curl -H 'Host: 127.0.0.1' https://box.example-tailnet.ts.net/api/month` gives **403**.
- With Tailscale off, the address doesn't connect. Neither do ports 443, 4780 and 4788 at the computer's
  home network address.

### 8. Phone

- Screen lock with a 6-digit code or better, plus fingerprint or face.
- Install Tailscale from the app store, sign in with Google, approve the device.
- Open the address in the browser, and add it to the home screen.
- On mobile data: it works with Tailscale on, and **doesn't connect with it off**.
- Consider a browser that doesn't sync history: addresses can hold a person's name, a category or a search.

### Adding someone else

They will see **everything**. Each person needs:

- their own Google account with 2-step verification, as a tailnet **member**, never an admin;
- an access rule that reaches port 443 on this computer only, key expiry on, and a screen lock on their
  devices;
- the 403 check from their device **before** their login is added to `HEARTH_ALLOWED_LOGINS`;
- written steps for removing them: take the login off the list and restart Hearth, and remove their devices
  from the tailnet.

### If a phone or laptop is lost

1. From another device, remove it in the Tailscale admin console. That ends its access.
2. Sign it out of the Google account, then erase it remotely.
3. Read Hearth's log for refusals, and look over recent changes.

Hearth has no session to end, and tells browsers not to keep its pages. Practise step 1 once: check that the
address stops opening on that device, then add it back.

### Turning it off

`sudo tailscale serve --https=443 off` closes the door at once. Taking `HEARTH_AUTH` and the settings that
go with it out of the settings file, and restarting, makes Hearth local only again.

### Other private networks

Not tried by us. **WireGuard** gives a private network but doesn't say who is asking, so it would need the
sign-in proxy of the public-internet setup. **Headscale**
[lacked HTTPS for Serve](https://github.com/juanfont/headscale/issues/1921) when last checked, so treat it
like WireGuard.

## Public internet (planned)

**Not available yet, and not recommended for real data.** Hearth refuses to start with `HEARTH_AUTH=proxy`
in this version. What it will be:

```text
 anyone ──► :443 Caddy ──► 127.0.0.1:4180 oauth2-proxy ──► 127.0.0.1:4788 Hearth
            TLS, adds        Google sign-in, session,      remote entrance: proxy's secret,
            the secret       adds X-Forwarded-Email        then login on the list
```

What you would take on: anyone on the internet can try the door, and two more programs, Caddy and
oauth2-proxy, need prompt updates. **Never** use Funnel or another public tunnel in place of this.

## Who can do what

| Threat | Local only | Private network |
| --- | --- | --- |
| Stranger on the internet | Can't connect | Can't connect |
| Someone on your home network | Can't connect | Can't connect |
| A website open in your browser | Refused: wrong host, or not Hearth's own page | The same, with stricter checks at the remote entrance |
| Lost, unlocked device | That computer | **Sees everything** until removed from the tailnet |
| Google account taken over | No effect | Could add a device, unless Tailnet Lock is on |
| Tailscale itself compromised | Not used | The same: Tailnet Lock keeps added devices out |
| Malware, or another user, on this computer | **Everything**: the local entrance, `127.0.0.1:4780`, has no sign-in, and any account on the computer can open it. Hearth's own user keeps them from the files, not from the page | The same |
| This computer or a backup drive stolen | **Everything**, unless the disk and backups are encrypted | The same |
| A wrong setting | Hearth refuses to start | Refuses to start, then 403 |
| What outsiders learn | Nothing | The machine's and tailnet's names, from certificate logs. Tailscale sees devices and connection times, not content |
| The AI connection (MCP) | Never served | Never served |

## Backups

`fin backup` copies the database into `backups/` beside it, checks the copy (SQLite's integrity check, the
schema version, and the rows in every table) and only then names it `hearth-<time>.db`. It keeps the newest
of each of the last 7 days and 4 weeks. `fin backup --before`, for before an upgrade, makes one kept for 30
days. The sample timer runs `fin backup` every day.

`fin backup drill <file>` restores one into a temporary folder, opens it as Hearth would, prints how many
rows each table has and nothing else, and deletes the folder. Do it once before relying on backups, and
every few months after. Hearth shows a notice when the newest backup is more than 3 days old.

Backups are **not encrypted**: each is the whole household's data, 0600, readable by anyone who has the file.
Encrypting the copies is a good idea; **copies that leave the house (off-site, cloud) must be encrypted**
first. Copies to an external drive go through `fin` or a job run by root, never through shared access to
`/var/lib/hearth`.

## The AI connection (MCP)

The MCP server runs on your computer, started by your AI client, and reads the database read-only. **It is
never served over a network, in any setup.** With Hearth as a service, connect it through the wrapper:

```sh
claude mcp add home-finance -- /usr/local/bin/hearth-mcp
```

Whatever a tool returns is sent to your AI provider.

## Settings

Environment variables, read once at start. For a service they go in `/etc/hearth/hearth.env`.

| Setting | Values | Default |
| --- | --- | --- |
| `FIN_DB` | The database file | `~/.local/share/home-finance/finance.db`; the service sets `/var/lib/hearth/finance.db` |
| `PORT` | The local entrance's port | `4780` |
| `HOST` | The local entrance's address. Only this computer's own: anything else stops the start | `127.0.0.1` |
| `HEARTH_AUTH` | `none` or `tailscale` (`proxy` is planned, and refused for now) | `none` |
| `HEARTH_ORIGIN` | The address other devices open, `https://` and a name in lower case, nothing after it | None. Required with a sign-in |
| `HEARTH_ALLOWED_LOGINS` | Whole logins, separated by commas. Upper or lower case doesn't matter. No wildcards or domains | None. Required with a sign-in |
| `HEARTH_REMOTE_LISTEN` | Address and port of the remote entrance, on this computer | `127.0.0.1:4788` |

Hearth **refuses to start**, and says which setting is why, when:

- a setting that starts with `HEARTH_` is unknown, misspelled or empty;
- `HOST` isn't this computer's own address, with a sign-in or without;
- `HEARTH_AUTH=tailscale` is missing `HEARTH_ORIGIN` or `HEARTH_ALLOWED_LOGINS`, or `HEARTH_ORIGIN` is this
  computer's own address;
- a sign-in setting is given without `HEARTH_AUTH`;
- the remote entrance would be on the same port as the local one, or at an address other devices can reach;
- a port is taken;
- the database was changed by a later release (after going back to an older one).

A change to the list of logins takes effect at the next restart.

## When it doesn't work

- **"Hearth didn't let this in."** (403) Hearth's log says why, once an hour at most. Usually the login
  isn't on the list (the log names it), or the list was changed without a restart, or `HEARTH_ORIGIN` isn't
  exactly the address you opened. Devices that sign in with a tag, not a person's login, are never let in.
- **The page doesn't open at all.** Check that Tailscale is on, on both devices; that the device is approved
  and the access rules let it reach port 443; and that `tailscale serve status` still shows the line to
  `127.0.0.1:4788`. The computer may be asleep: a computer that sleeps can't answer.
- **Hearth doesn't start.** `journalctl -u hearth` gives the reason: a setting (named), a port taken, or a
  database from a later release (see [Upgrading, and going back](#upgrading-and-going-back)).
- **A device stopped connecting after months.** Its key expired: sign it in to Tailscale again, and approve
  it.
- **A warning at start** that Funnel is on, that Serve points at 4780, or that Hearth answers at another
  address: stop and fix it before using Hearth from other devices.

## Reporting a security problem

Please don't open a public issue. Use this repository's private vulnerability reporting (the *Security*
tab, *Report a vulnerability*), and say what you found and how to see it happen. Leave real financial data
out of the report.
