# Run the desktop release as a LAN service

The AM5 installation uses the `t3` launcher from the desktop package. A systemd user unit owns the server, so closing the desktop window leaves the agents running. The desktop app and the browser at the standing desk connect to the same server. This setup uses direct HTTP on a trusted LAN. Traffic on that network is unencrypted. Keep the port off the public internet and treat pairing links as secrets.

## Check the running service

Use the following commands on the host as the desktop user.

```sh
systemctl --user is-enabled t3code-server.service
systemctl --user status t3code-server.service
loginctl show-user "$(id -un)" --property=Linger
journalctl --user -u t3code-server.service -b -n 40
```

Expect `enabled`, `active (running)` and `Linger=yes`. Linger starts the user manager at boot and keeps it available after logout. Sleep still suspends the host. The server stores its traces under `~/.t3/userdata/logs/`.

`t3 status` and `t3 service status` describe T3's own service installer. They can report no installed service and LAN disabled while this unit is running. Check `systemctl --user` and the live server instead. Running `t3 up` or `t3 service install` would introduce another owner for the same T3 home.

## Reproduce the setup

1. Check that `~/.local/bin/t3 --version` matches the desktop release. The verified build is 0.1.17 at `7d83e0cad934`. Check the revision before switching to a fork build. A newer database schema can prevent an older release from opening the same data.

2. Finish all agent work, quit the desktop app and verify no server owns the home. Save a private, verified copy of `~/.t3/userdata` while the server is stopped. This directory contains credentials and conversation history. Keep it outside the repository.

3. With the app closed, set `localEnvironmentEnabled` to `false` in `~/.t3/userdata/desktop-settings.json`, preserving all other settings. The equivalent control in the app is **Settings → Environments → Local environment**. The app restarts when toggled.

4. On a host with lingering enabled, save the following as `~/.config/systemd/user/t3code-server.service`.

```ini
[Unit]
Description=T3 Code Server (AM5 LAN)
Documentation=https://t3.codes/docs/remote-access
After=network.target

[Service]
Type=exec
WorkingDirectory=%h
Environment=T3CODE_HOME=%h/.t3
UnsetEnvironment=T3CODE_HOST T3CODE_DEV_URL
ExecStart=%h/.local/bin/t3 serve --lan --port 3773
Restart=always
RestartSec=5s
SuccessExitStatus=130
KillMode=mixed
UMask=0077
# t3 serve prints a one-time pairing secret to stdout on every start.
StandardOutput=null
StandardError=journal

[Install]
WantedBy=default.target
```

Validate the unit, reload the user manager and enable it.

```sh
systemd-analyze --user verify ~/.config/systemd/user/t3code-server.service
systemctl --user daemon-reload
systemctl --user enable --now t3code-server.service
```

## Connect and verify clients

Open the desktop app as a client. Use `t3 pair` on the host to create a fresh, one-time link for each device. For the desktop on the same machine, use `http://127.0.0.1:3773` and the token from that command. Confirm the host in the app. For the second computer, open the direct pairing URL in its regular browser profile. Bookmark only the server origin without the token. If the LAN address changes or the browser profile loses its cookie, pair again as needed.

The desktop loads its selected custom frontend. Browsers load the web client bundled with the server. Project registrations and threads live on the server, while the custom sidebar's folder layout stays in the client profile. See [workspace configuration](../user/workspace-configuration.md).

With both clients idle, run `systemctl --user restart t3code-server.service`. Verify that both reconnect to the same threads and that Codex and Claude are available. Repeat after the next host boot. A service restart can interrupt active commands.

## Return to desktop-managed operation

Finish current work and close the clients. Run `systemctl --user disable --now t3code-server.service` and check that the unit is inactive. Restore `localEnvironmentEnabled` to `true` in the desktop settings, then open the app. Keep the current database to retain conversations created since the switch. Restore a backup only if data recovery is necessary, with both server and app stopped and a separate copy of the newer state preserved.
