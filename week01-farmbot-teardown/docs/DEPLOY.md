# Putting rootzone on my server

rootzone runs on my RackNerd VPS (Ubuntu 26.04 LTS, Seattle) and is public at **https://rootzone.raemaffei.com**, behind a Cloudflare Tunnel.

```
visitor ─HTTPS─▶ Cloudflare ◀─outbound tunnel─ cloudflared ─▶ api:8080 ─▶ Postgres ◀─ worker ◀─ RabbitMQ ◀─ sensors
                                               └──────────── all inside Docker on the VPS ────────────┘
```

- **No web ports are open on the server.** cloudflared connects out to Cloudflare, and Cloudflare sends visitors down that connection. The firewall allows SSH and nothing else, and Compose publishes nothing on the host.
- **Visitors can watch but not change anything.** `compose.prod.yaml` sets `READ_ONLY=true`: the API refuses threshold edits with `403 read_only` before it reads the request, and the dashboard hides the "Edit thresholds" buttons.
- **HTTPS is Cloudflare's.** There's no certificate on the server to renew.
- **The hostname lives in one place:** the tunnel's route in the Cloudflare dashboard. Moving to another subdomain or domain needs no change in this repo.

Commands marked **PC** run in Git Bash on my own computer. Step 1 runs as root in the RackNerd console. Everything after that runs on the server over SSH as `rae`, my own account with `sudo`, never as root. `SERVER_IP` is the IPv4 address in the RackNerd control panel.

## 1. A sudo user with my SSH key

My server refuses SSH as root (`PermitRootLogin no`) and accepts only keys, so `ssh root@SERVER_IP` gets `Permission denied (publickey)` even with the right key. That's the setting I want to keep. The first sign-in is through the **console (VNC) in the RackNerd control panel**, as root with the root password.

**PC**, only if `~/.ssh/id_ed25519.pub` doesn't exist yet:

```sh
ssh-keygen -t ed25519 -C "rae-pc"      # set a passphrase when it asks
```

In the RackNerd console, as root, make the account and give it sudo:

```sh
adduser rae                            # pick a strong password; sudo will ask for it
usermod -aG sudo rae
mkdir -p /home/rae/.ssh && chmod 700 /home/rae/.ssh
```

Then give `rae` my public key, whichever way fits. Pasting into a VNC console often doesn't work, so it's easiest to copy a key that's already on the server or published:

```sh
# If my key is already in root's authorized_keys:
cp /root/.ssh/authorized_keys /home/rae/.ssh/authorized_keys

# Or, if the key is on my GitHub account (GitHub publishes public keys):
curl -fsSL https://github.com/givecoffee.keys >> /home/rae/.ssh/authorized_keys
```

Either way, finish with:

```sh
chown -R rae:rae /home/rae/.ssh && chmod 600 /home/rae/.ssh/authorized_keys
```

If a server still allows root password logins over SSH, the same commands work over `ssh root@SERVER_IP` instead of the console, and step 2 turns that off.

**PC**, check the key works before going further:

```sh
ssh rae@SERVER_IP                      # asks for the key's passphrase, not a password
sudo -v                                # asks for rae's password and accepts it
```

Keep the console open until step 2 is done. It's the way back in if SSH ever locks me out.

## 2. SSH: keys only, no root

As `rae` on the server:

```sh
sudo tee /etc/ssh/sshd_config.d/10-hardening.conf >/dev/null <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
EOF
sudo sshd -t && sudo systemctl restart ssh
sudo sshd -T | grep -Ei '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication) '
```

The last line should print `permitrootlogin no`, `passwordauthentication no` and `kbdinteractiveauthentication no`. The file is named `10-…` on purpose: sshd keeps the first value it reads, and some images ship a `50-cloud-init.conf` that turns passwords back on. Ubuntu 26.04 has OpenSSH 10, which reads these settings the same way.

**PC**, in a new window, prove it: `ssh rae@SERVER_IP` still works, and `ssh root@SERVER_IP` is refused with `Permission denied (publickey)`. Then close the console.

## 3. Firewall: SSH only

```sh
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw enable
sudo ufw status verbose
```

Docker writes its own firewall rules for published ports and goes around ufw. That's why the production stack publishes none: ufw only has to protect SSH.

## 4. Updates

```sh
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y unattended-upgrades
sudo dpkg-reconfigure --priority=low unattended-upgrades    # answer Yes
cat /etc/apt/apt.conf.d/20auto-upgrades                     # both lines should end in "1"
[ -f /var/run/reboot-required ] && sudo reboot
```

Security updates now install on their own. They don't reboot the server for kernel updates unless I set `Unattended-Upgrade::Automatic-Reboot "true";` in `/etc/apt/apt.conf.d/50unattended-upgrades`. rootzone would come back by itself after a reboot, because Docker starts at boot and every service has `restart: unless-stopped`.

## 5. Docker, from Docker's own apt repository

These are the steps from [Docker's install guide for Ubuntu](https://docs.docker.com/engine/install/ubuntu/). Docker's repository has packages for Ubuntu 26.04 (`resolute`), and the `Suites:` line below picks that name up from the server itself. Ubuntu's own `docker.io` package lags behind, and `compose.prod.yaml` needs Compose 2.24 or newer.

```sh
sudo apt install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

Cap container logs, which otherwise grow until the disk is full:

```sh
sudo tee /etc/docker/daemon.json >/dev/null <<'EOF'
{ "log-driver": "local", "log-opts": { "max-size": "10m", "max-file": "3" } }
EOF
sudo systemctl restart docker
```

Let `rae` run Docker without sudo, then log out and back in:

```sh
sudo usermod -aG docker "$USER"
exit
```

Being in the `docker` group is the same as having root on this machine. That's fine on a server only I log in to.

```sh
docker compose version                 # 2.24 or newer (Docker's repo ships v5)
docker run --rm hello-world
```

## 6. Code and secrets

```sh
git clone https://github.com/givecoffee/ad371.git ~/ad371
cd ~/ad371/week01-farmbot-teardown
```

Make the service passwords. The script needs Node, so run it in a throwaway Node container instead of installing Node on the server:

```sh
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD":/app -w /app node:24-alpine node scripts/init-secrets.mjs
ls -l secrets/                         # one file per password, plus rmq_definitions.json
```

Turn on the production override for this checkout. `.env` is git-ignored, so this stays on the server:

```sh
printf 'COMPOSE_FILE=compose.yaml:compose.prod.yaml\n' > .env
```

From now on, every `docker compose` command in this folder uses both files.

## 7. The tunnel and the public hostname

In the Cloudflare dashboard, open **Zero Trust** and find **Tunnels** (it's under Networks; the menu has moved before, so the dashboard's search box is the quickest way).

1. **Create a tunnel**, type **Cloudflared**, named `rootzone`.
2. On the install page, choose **Docker**. The command it shows ends with `--token` and a long string. **Copy only that string.** Don't run the command: `compose.prod.yaml` already runs cloudflared.
3. Next, add the route for the public hostname (the dashboard calls it a **public hostname** or a **published application route**):
   - Subdomain `rootzone`, domain `raemaffei.com`
   - Service type `HTTP`, URL `api:8080`
4. Save. Cloudflare adds the DNS record for `rootzone.raemaffei.com` itself.

`api:8080` is the API container's name on the Docker network. `localhost` wouldn't work, because cloudflared runs in its own container.

Back on the server, save the token without it landing in the shell history:

```sh
printf 'Paste the tunnel token, then press Enter: '; read -rs token; echo
printf '%s' "$token" > secrets/cloudflared_token; unset token
chmod 644 secrets/cloudflared_token
```

The token is the tunnel's only credential, so treat it like a password. The file is readable by others on purpose: cloudflared runs as a different user inside its container. `secrets/` itself is `700`, so no other account on the server can open it.

## 8. Start it

```sh
sh scripts/up.sh                       # builds rootzone:<git sha> and starts everything
docker compose ps                      # api, postgres and rabbitmq show (healthy)
docker compose logs cloudflared --tail 20
```

The cloudflared log should show `Registered tunnel connection` (usually four of them).

## 9. Check it

**PC:**

```sh
curl -s https://rootzone.raemaffei.com/healthz
# {"ok":true,"stream":"up"}

curl -s -X PATCH -H 'content-type: application/json' -d '{}' https://rootzone.raemaffei.com/api/devices/tank-a
# {"error":"read_only"}
```

In the browser, https://rootzone.raemaffei.com shows the three tanks updating live, the line "This is a public demo, so each tank's targets are shown but can't be changed here", and no "Edit thresholds" buttons.

**On the server:**

```sh
sudo ss -tlnp                          # only sshd on :22, plus the system DNS resolver on 127.0.0.53/54
docker compose --profile check run --rm acl-check    # 4 × PASS
```

## 10. Keep the database small

The sensors write about 130,000 rows a day and the dashboard never shows more than 24 hours. `scripts/prune.sh` deletes readings and rejected messages older than 7 days (`KEEP_DAYS` changes that). Run it nightly with cron. RackNerd's Ubuntu 26.04 image is the minimized one and doesn't include cron, so install it first:

```sh
sudo apt install -y cron && sudo systemctl enable --now cron
( crontab -l 2>/dev/null; echo '20 4 * * * cd $HOME/ad371/week01-farmbot-teardown && sh scripts/prune.sh >> $HOME/rootzone-prune.log 2>&1' ) | crontab -
crontab -l
```

The image has no text editor either, so this adds the line without opening `crontab -e`. Run it once; running it again adds a second copy. `crontab -l` should show the line.

There are no backups, on purpose: every reading comes from the simulated sensors, so there's nothing to lose.

## 11. Shipping a change

Merge to `main` on GitHub, then on the server:

```sh
cd ~/ad371 && git pull --ff-only
cd week01-farmbot-teardown && sh scripts/up.sh
docker image prune -f                  # removes the images the old commit used
```

Changes under `db/init/` only apply to an empty database. To start over with fresh data: `docker compose down -v && sh scripts/up.sh`.

cloudflared is pinned in `compose.prod.yaml`. To update it, raise the tag there in a pull request, then pull and run `up.sh` as above.

## 12. Turning it off

- **Pause:** `docker compose down`. Visitors get a Cloudflare error page until `sh scripts/up.sh` brings it back.
- **Retire:** after `docker compose down -v`, delete the `rootzone` tunnel in Zero Trust and the `rootzone` DNS record for raemaffei.com, then `rm secrets/cloudflared_token`.

## When something's wrong

| What I see | What it usually means |
|---|---|
| Cloudflare error **1033** | cloudflared isn't connected. `docker compose logs cloudflared`; a bad token says so there. Re-copy it (step 7). |
| **502 Bad Gateway** | The route's URL is wrong. It must be `http://api:8080`. |
| Page loads, but the dot says the stream is down | `docker compose logs api worker`; the worker or Postgres isn't healthy. |
| `too_many_streams` | The API allows 50 live viewers at once. Raise `maxStreams` in `src/api/app.ts`, or add a Cloudflare rate-limiting rule for `/api/stream` if someone is opening them on purpose. |
| `crontab: command not found` | The minimized image has no cron. Install it as step 10 shows. |
| `crontab -e`: `Couldn't find an editor!` | The minimized image has no editor. Use the one-line `crontab -` command in step 10. |
| `ssh: Permission denied (publickey)` | The key isn't the one in `authorized_keys`. Get in through the RackNerd console and check `/home/rae/.ssh/authorized_keys`. |
