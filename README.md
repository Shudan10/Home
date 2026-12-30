# Quick Start Home

A personal home server in one command: a web control panel that installs, runs
and publishes the things you actually want on your own machine.

```bash
curl -fsSL https://raw.githubusercontent.com/Shudan10/Home/main/install.sh | bash
```

It installs Docker if it is missing, sets up the control panel, prints a
password, and stops. Nothing else is installed until you ask for it.

Today it carries **Nextcloud**, **Jellyfin**, **Family Hub** (the family board that grew out of Meal Plan)
**Email Aliases** (your own Hide My Email) and **Passwords** (a Bitwarden-compatible vault),
and puts them on your own domain through a **Cloudflare Tunnel**.
More apps will be added.

---

## What you get

**The panel** — one page for the whole machine. How much disk is left, what is
running, and a switch for each thing. It holds the Docker socket, so it is
password-protected and that is not optional.

**Nextcloud** — your own cloud for files and photos, installed as Nextcloud
ships it (Dashboard, Files, Photos and Activity; anything else, such as
Calendar or Contacts, is one click away on its Apps page), with its own database, Redis cache and preview generator. The panel switches the
preview providers on for you every time Nextcloud starts, so video thumbnails
(via ffmpeg), PDFs and the whole image set including iPhone HEIC and HEIF, TIFF
and SVG (via Imaginary) work without touching a config file. Nextcloud's own
default covers the common web image formats (PNG, JPEG, GIF, BMP, WebP) plus
text, Markdown, MP3 covers and OpenDocument files, with no HEIC, no video and
no PDF. Its background jobs (clean-up, preview pre-generation, notifications)
run from the panel every five minutes, through Nextcloud's own `cron.php` in
its container, so there is no cron entry to set up on this machine.

**Jellyfin** — your own media server for films, TV and music, streamed to
phones, browsers, smart TVs, Roku, Fire TV and Kodi. You give the panel the
folders your media is in and it mounts them **read-only**, so nothing here can
alter or delete your library. It checks each folder exists before saving —
Docker's own response to a path that is not there is to create an empty one and
mount that, which turns a typo into an empty library and a stray root-owned
directory. If the machine has a GPU, one checkbox hands it over for transcoding.

**Email Aliases** — Hide My Email on your own domain. One tap makes an
address like `quiet.river42@hide.yourdomain.com` that forwards to a real inbox,
through Cloudflare Email Routing; each person's aliases can go to their own
inbox, and one that starts getting spam is switched off or deleted. Aliases go
on a subdomain, so they never get in the way of email the domain already has.
It needs a Cloudflare token of its own, which can manage email routing and
nothing else, and refuses to work until the panel has set its password.
Forwarding only: replies come from your real address.

**Passwords** — the family's password vault: [Vaultwarden](https://github.com/dani-garcia/vaultwarden),
which the official Bitwarden apps talk to, so passwords and passkeys fill in
Safari and apps on iPhones and computers. Everyone has their own vault and
master password, with a shared Family organisation for the passwords the house
shares. **Home only**: it lives at a name like `vault.yourdomain.com` that
points at this machine's address on the home network, so it works at home and
over your router's VPN, and from the internet leads nowhere — it is never put
on the tunnel, not even as "something else on your network", and Caddy drops
any connection that does not come from a home address. It still has a real HTTPS certificate (the Bitwarden apps
insist), which Caddy gets from Let's Encrypt by proving the name through
Cloudflare DNS, with a token that can edit DNS and nothing else. The panel
makes the name's record, switches new accounts off once the family is in, and
downloads a backup of the whole vault on request. The Bitwarden apps keep an
encrypted copy, so passwords fill away from home even without the VPN; saving a
new one needs the vault.

**Tunnel and domains** — your apps on a domain you own, like
`meals.yourdomain.com`, through a Cloudflare Tunnel. A small connector on this
machine dials out to Cloudflare and visitors come back in through it, so there
are no ports to open on your router, no certificates to renew (Cloudflare serves
HTTPS), and it works even when your internet provider never gave you an address
of your own. You paste one Cloudflare API token; the panel makes the tunnel and
the DNS record for each name, and will not overwrite a DNS record it did not
make. Anything else on your network with a web page can be published the same
way, by its address and port.

**Tailscale** — if this machine is on a tailnet, the panel notices and lists
an "over Tailscale" address for every app next to the home-network and public
ones, using the machine's MagicDNS name. It also adds that name to Nextcloud's
trusted domains, which would otherwise turn it away.
The Tailscale page under Network shows this machine's status and every device
on the tailnet, walks through installing Tailscale on Windows, macOS, iPhone,
Android and Linux, and turns on HTTPS addresses for the apps with
`tailscale serve` (Nextcloud on 443, Jellyfin 8443, Meal Plan 8444, the panel
8445). It works through the Tailscale daemon already on this machine, so there
is no Tailscale token to make; HTTPS certificates have to be switched on once
in Tailscale's admin console first, and the page says where.

Tailscale is optional, and the same page installs it on this machine (with
Tailscale's official installer, then a sign-in link), turns it on and off,
signs it in and out, and uninstalls it: signed out, then the package, the
package source its installer added and `/var/lib/tailscale` are removed.
Turning it off, signing out and uninstalling are refused from a page opened
over Tailscale, since they would cut that page off part way.

**Mullvad exit node** — on the same page, the panel can turn this machine into
a Tailscale exit node that sends what it carries through Mullvad, on your own
Mullvad account. A phone or laptop that picks it stays on the tailnet, so the
apps keep working, while its web traffic leaves through Mullvad; neither needs
the Mullvad app. It runs in its own container (`manager/mullvad/`), and only
traffic from the tailnet goes through Mullvad: this machine, its apps and the
Cloudflare tunnel keep using the home connection. If the tunnel to Mullvad
drops, tailnet traffic stops rather than falling back to the home address, and
the container stops rather than run if that kill switch cannot be set up.
IPv6 goes through Mullvad too; on a host where it cannot be routed that way,
devices get IPv4 only and their IPv6 is refused at once rather than sent out
the home connection. The `net.ipv6` settings it runs with need IPv6 enabled in
the host's kernel (see the comment on the service in `docker-compose.yml`).

## Installing

```bash
curl -fsSL https://raw.githubusercontent.com/Shudan10/Home/main/install.sh | bash
```

Or from a checkout, which uses the files next to the script rather than
downloading them:

```bash
git clone https://github.com/Shudan10/Home.git && cd Home && ./install.sh
```

Then open `http://localhost:8420`, or the same port on this machine's address
from any other device on your network.

### Options

`install.sh`:

| Flag | Environment variable | Default | What it does |
|---|---|---|---|
| `--dir <path>` | `QSH_STACK_DIR` | `~/.quickstart-home` | Where everything lives |
| `--gui-port <port>` | `QSH_GUI_PORT` | `8420` | The panel's port |
| `--bind <address>` | `QSH_MANAGER_BIND` | `0.0.0.0` | What the panel listens on |
| `--password <pass>` | `QSH_ADMIN_PASSWORD` | generated | The panel password |
| `--stack-repo <owner/repo>` | `QSH_STACK_REPO` | `Shudan10/Home` | The GitHub repository to fetch the stack from (ignored when run from a checkout) |
| `--stack-ref <ref>` | `QSH_STACK_REF` | `main` | The branch or tag of that repository |
| `--yes, -y` | `QSH_YES=1` | | Do not ask anything: install Docker if it is missing, and generate a password if none is given |
| `--skip-docker-install` | `QSH_SKIP_DOCKER_INSTALL=1` | | Stop with an error instead of installing Docker |

`QSH_DOCKER_PROBE_TIMEOUT` (default `10`, seconds) is how long one check of
the Docker daemon may take before it counts as not answering.

With no terminal to ask on — a CI job, `ssh host 'bash -s'`, a container
without `-t` — the installer cannot ask for a password or for permission to
install Docker, so it stops before doing anything and says so. Give it
`--password` (and `--yes` if Docker may need installing), or `--yes` alone to
have a password generated and printed.

Re-running the installer is safe: it replaces the code, keeps `conf/`, and in
`.env` changes only its own settings (the directory, repository, port and
bind address, the session secret and the password hash), keeping everything
the panel wrote there.

`uninstall.sh`:

| Flag | Environment variable | What it does |
|---|---|---|
| `--dir <path>` | `QSH_STACK_DIR` | The install to remove (default: the directory the script is in, if that is an install, else `~/.quickstart-home`) |
| `--keep-data` | | Keep the app data volumes, and `.env` and `conf/` with the passwords they need |
| `--keep-base-images` | | Keep the pulled base images (node, alpine, mariadb, cloudflared, …), which other projects may share |
| `--yes, -y` | `QSH_YES=1` | Do not ask for confirmation |

### About the password

The panel drives the Docker daemon, which is root on the machine. It also binds
every interface by default, because a home server is a thing you want to open
from your phone. Those two facts together mean a password is required, so the
installer generates one and prints it if you do not supply one. Only a scrambled
copy is stored — it cannot be read back out of the files, so write it down. You
can change it any time under Global settings.

If you would rather it were reachable only from the machine itself, install with
`--bind 127.0.0.1`; the panel will then let you remove the password entirely.

## First run

Only the panel is installed. Open it and press **Install** on an app: it fetches
or builds the image and creates the containers, then leaves them **stopped**.
The switch in the sidebar is what starts things, and stopping keeps everything —
the container, the data, and the image. Throwing something away is its own tab,
and it says what it will delete.

For Jellyfin, add your media folders under Settings before starting it, or it
will come up with an empty library. Give the paths as *this* machine sees them
(`/srv/media/Films`), not as another computer sees them over the network.

To put an app on your own domain, open **Tunnel & domains**. You need a domain
on Cloudflare and an API token with three permissions — Account › Cloudflare
Tunnel › Edit, Zone › DNS › Edit and Zone › Zone › Read — and the page walks
you through making it. Then pick the app and a name.

Tick **Home only** beside Publish for a name you only want at home: it points
at this machine's address on your home network instead of at the tunnel, so
`https://films.example.com` opens on your Wi-Fi and over your router's VPN,
and from anywhere else leads nowhere. Nothing goes through Cloudflare. It is
answered on port 443 by the same front door as Passwords (Caddy, with its
certificate proved through Cloudflare DNS), which only answers addresses on
the home network; it runs for home-only names whether or not Passwords is
installed. If the router gives the machine a new address, the names follow.

Two limits worth knowing before you start. Names are one level deep
(`meals.example.com`, not `meals.home.example.com`), because Cloudflare's free
certificate only covers that. And Cloudflare's terms limit serving a lot of
video through it on the free plan, so Jellyfin through a tunnel works but is
the kind of use Cloudflare reserves the right to slow down.

The panel is in the look of Apple's own apps, light or dark with your
device. **Global settings › Appearance** pins it to Light or Dark and picks a
theme — the accent colour, the same set Family Hub has, holidays included.
Both are saved in the browser, so each computer or phone keeps its own.

On a phone, or added to its home screen, the sidebar gives way to a dock along
the bottom: **Apps**, **Network**, **Overview**, **System** and **Update
Queue**. Apps, Network and System each open a list, with each app's status
and switch on its row; tap a row to open it, and the arrow at the top goes
back.

## Backups

**System › Backups** backs up everything the panel and its apps need to be put
back — the panel's settings and passwords (`.env`, `conf/`), Nextcloud's
database and settings, Jellyfin's library, Family Hub, Email Aliases and the
password vault — but not Nextcloud's own files, which already reach your
devices through Nextcloud. Three ways:

- **To a drive**, now: pick one plugged into this machine.
- **To Nextcloud**, now: into a `QSH Backup` folder in the account you pick, so it
  syncs wherever that account syncs.
- **Every night at 3 AM** your time, to a drive, to Nextcloud, or both (each
  has its own switch; with both on they run one after the other).

Each place holds one backup, kept current: a part that changed is saved again
and swapped in, one that did not is left alone, and a night with nothing
changed writes nothing (Nextcloud's database, which its background jobs write
to all day, has usually changed). It writes only in its own folder (`QSH
Backup`, on a drive or in Nextcloud), only files it names itself, never through a link, and it
deletes nothing — not even its own parts: one that could not be saved this
time, or whose app is gone, keeps its last copy. Jellyfin and the vault are
paused for the moment theirs is read, and anything a backup left paused is let
go when the panel starts. Nextcloud's database is streamed straight into the
encrypted file, never written out in the clear; it goes back only into an
account that has signed in to Nextcloud at least once. Everything is encrypted with a passphrase
you set, in the format `openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md
sha256` opens, so a backup can be read on any Mac or Linux without the panel;
each folder has a `HOW TO RESTORE.txt`.

**Restore**, on the same page, puts chosen parts back: pick the drive or
Nextcloud account the backup is in, look inside, tick what to restore (say,
only Family Hub), and type RESTORE. The passphrase is checked and every part
read all the way through before anything is replaced; then, part by part,
what the app has now is kept in `restore-safety/<date>/` in the install folder
(never deleted by the panel, so a restore can be undone), the app is stopped,
its data replaced, and it is started again. A backup made with another
passphrase opens with that one typed in. Restoring the panel's own settings
restarts the panel at the end.

## Staying up to date

The panel checks once an hour whether it, or any app you have installed, has a
newer version, and shows a banner along the top when one does. Nothing updates
by itself: See update goes to the page that does it, and Later hides the banner
in that browser until a newer version comes along. Checking asks GitHub and
Docker Hub and sends them nothing about your server beyond the request itself.

**Updates**, under System, has the panel's own update and, under it, every
app's: Check all apps, an Update button per app, and Update all, which lines
them up in the Update Queue one after another (and says first if one of them
is a new major version, which cannot be rolled back).

The tunnel connector (cloudflared) is checked too, against Cloudflare's own
releases. It stays on the release it is pinned to until you press Update on
Tunnel & domains → Connector, which moves the pin to the newest release and
restarts the connector on it (published names drop for a few seconds). The
panel's own update also moves a running connector when a new version of the
panel changes the pinned release.

Family Hub and Email Aliases are part of this repository (`familyhub/`,
`aliases/`), so a new version of either comes with the panel's update, which
rebuilds it when it is installed. Their own Update buttons only rebuild them on
a newer Node image underneath.

## Where things live

Everything is in one directory (`~/.quickstart-home` by default):

```
docker-compose.yml     the stack
manager/               the control panel (Node, no dependencies)
nextcloud/             the Nextcloud image build
familyhub/             Family Hub, built here into its image
aliases/               Email Aliases, built here into its image
vault/                 the password vault's HTTPS front door (Caddy)
conf/                  generated state: settings, port and mount overrides,
                       build records
.env                   generated secrets, app passwords and tokens, and the
                       panel password hash
```

App data lives in Docker volumes (`quickstart-home-nextcloud-data` and friends),
not in that directory, so removing the directory does not remove your files.
`uninstall.sh` removes both.

Your **Jellyfin media is neither**: it stays wherever it already lives on your
disk and is only ever mounted into the container read-only. Nothing in this
project — not uninstalling Jellyfin, not `uninstall.sh`, not Remove everything —
can touch it.

## Removing it

```bash
bash ~/.quickstart-home/uninstall.sh
```

It removes the containers, images, volumes and networks, the install
directory, and the panel's `tailscale serve` HTTPS addresses (only the ones it
made: ports 443, 8443, 8444 and 8445, pointing at this stack's own ports). If
something cannot be removed, it says what, and running it again picks up where
it stopped. Files an older in-panel Update left owned by root are removed with
`sudo`.

`--keep-data` keeps the volumes and, in the install directory, `.env` and
`conf/`: the Nextcloud database and the rest are no use without the passwords
in `.env`. Installing again with the same `--dir` picks all of it back up.

Docker itself is never touched: it is shared machine-wide, and removing it
would take every unrelated container with it.

The panel has the same thing under Global settings → Remove everything, and
that one also tidies up what lives outside this machine, which `uninstall.sh`
cannot: the Cloudflare tunnel and its DNS records, and the Mullvad device. If
you used either and uninstall from the command line, the script reminds you;
remove them by hand at dash.cloudflare.com (Zero Trust → Networks → Tunnels,
and each domain's DNS records) and at mullvad.net (Account → Devices), and the
exit node's machine at login.tailscale.com/admin/machines. Remove everything
leaves one thing of its own behind, the small `docker:29.9.3-cli` image it runs
in, since Docker will not delete an image while it is running; it says so, and
`docker rmi docker:29.9.3-cli` takes it away afterwards.

## Adding another app

Apps are wired in explicitly rather than generated, so adding one means editing
six places. Nextcloud and Jellyfin are worth reading as a pair first: Nextcloud
is built here from a Dockerfile, Jellyfin is pulled as a published image
(`tracksRepo: false`), and between them they show both shapes. In rough order:

1. **`docker-compose.yml`** — the services, behind a `profiles:` of their own so
   they do not exist until installed. Remember the two rules at the top of that
   file: `volumes:` take `${STACK_DIR}` host paths, `build.context:` stays
   relative. Publish no ports here; the panel writes those into
   `conf/apps-ports.yml`, along with any host folders and devices.
2. **`manager/lib/apps.js`** — an entry in `APPS` (services, container name,
   its hostname and port on the stack network) and one in `DEFAULT_APPS_CONFIG`,
   plus a branch in `validateAppsConfig`. If it needs host folders or a device, add them to
   `renderAppsPortsOverride` too — compose merges `volumes` by target path, so
   the base file's own volumes survive.
3. **`manager/lib/lifecycle.js`** — a `UNITS` entry naming its containers,
   volumes and images, with `buildable` or `pullable` depending on where the
   image comes from. Volume names are the real Docker ones, because getting
   them wrong deletes something else's data.
4. **`manager/lib/tunnel.js`** — a `SERVICES` entry so it can be put on a
   domain. Its address comes from the `publish` hostname and port in `APPS`.
5. **The container lists** — `STACK_CONTAINERS` in `manager/lib/dockerctl.js`,
   and the teardown lists in `manager/lib/selfservice.js` and `uninstall.sh`:
   containers, named volumes, and the base image at the tag it is pulled at.
   Miss these and "remove everything" quietly leaves the app running with its
   data, which is how Jellyfin and Meal Plan went unremoved for a while.
6. **`manager/public/`** — a sidebar row and a `<section id="tab-...">`, and add
   its key to `APP_KEYS` in `app.js`.
7. **An app built from a folder here** (like `familyhub/` or `aliases/`) — the
   folder goes in the list of files an update copies, which is in three places
   (`CODE_ITEMS` in `manager/lib/selfservice.js` and `install.sh`, `STACK_ITEMS`
   in `dev.sh`), and the panel's update script rebuilds it. The update that
   brings it is run by the panel before it, which does not copy it yet, so
   `manager/lib/updates.js` asks for one more update until the folder is there.

## Developing

`dev.sh` mounts your checkout over the files baked into the running image, so
edits show up without a rebuild:

```bash
./dev.sh link      # serve straight from this repo
./dev.sh watch     # same, and restart the panel on every change
./dev.sh unlink    # back to the image
./dev.sh sync      # copy the repo in and rebuild for real
./dev.sh status    # which copy is actually live
```

The panel reloads the open browser tab by itself when the server restarts, so
`watch` is generally the one you want.

There is a pre-commit hook that refuses commits carrying secrets or generated
state. Enable it once per clone:

```bash
git config core.hooksPath .githooks
```

## Credit

The panel and installer began as
[Kaspa Quick Start](https://github.com/KaspaSilver/Quick-Start-Kaspa) and were
stripped down and rebuilt around a home server rather than a node.

## Licence

GPL-3.0. See [LICENSE](LICENSE).
