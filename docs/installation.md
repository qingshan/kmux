# Installation and upgrades

## Requirements

- A jailbroken Kindle Oasis 10th generation (`kindlehf`) with KPM.
- A host running `kmux-proxy`.
- Python 3 and tmux, Herdr, or Rex on each machine.
- SSH access from the proxy host to each configured machine.

The Kindle daemon must not be natively linked: `liblipc` exists on the device.
Only `kmux-proxy` is a native host binary.

## Build a package

Install the cross-toolchain once, then build a versioned package:

```sh
just toolchain
just package <version>
```

The artifact is written to `dist/kmux_<version>_kindlehf.kpkg`. Build and
deploy a matching native proxy with:

```sh
just proxy
```

KPM only reinstalls when the version changes. Bump the package version after
daemon, WAF, or script changes; the build updates manifest and WAF cache-busting
URLs together.

The build does not change the crate versions. Set `version` in
`crates/kmux/Cargo.toml` and `crates/kmux-proxy/Cargo.toml` to match.

## Publish a release

Build with `just package <version>`, then upload the `.kpkg` to the matching
GitHub Release (`v<version>`). Run `just publish <version>` after the asset is
available. Publishing updates `repo/manifest.v2.json` in the shared KPM catalog
with the absolute GitHub Release download URL; it does not build or commit
package archives to the catalog. The release workflow performs this catalog
update when `KINDLE_CATALOG_TOKEN` is configured.

## Sideload with KPM

Copy the package to the Kindle’s USB storage, then install it using KPM. For a
developer SSH sideload, the repository’s package layout can be refreshed with:

```sh
scp dist/kmux_<version>_kindlehf.kpkg kindle:/mnt/us/tmp/
ssh kindle 'tar xzf /mnt/us/tmp/kmux_<version>_kindlehf.kpkg \
  -C /mnt/us/kmc/kpm/packages/kmux'
ssh kindle 'cd /mnt/us/kmc/kpm/packages/kmux && sh ./install.sh'
```

The installer refreshes the daemon, WAF, scriptlet, and startup registration.
It preserves `/mnt/us/kmux/var/`, including proxy settings and logs.

If kmux was already open, its page stays in memory after Exit and reopening
shows the old version. Restart the Kindle to load the new one.

## Configure the proxy

Create `/etc/kmux-proxy.json` on the proxy host. The minimum useful shape is:

```json
{
  "token": "shared-secret",
  "defaultHost": "devbox",
  "hosts": [
    { "id": "devbox", "session": "main" },
    { "id": "work", "backend": "herdr", "herdrSession": "coding" },
    { "id": "studio", "backend": "rex" }
  ]
}
```

Run the proxy as the user whose SSH configuration and keys can reach those
machines. See the [proxy guide](../crates/kmux-proxy/README.md) for `local:<user>`,
named tmux sockets, Herdr and Rex startup, and API details.

## Upgrading to 0.7.0

Upgrade the proxy and the Kindle package together before adding a Rex machine.
An older `kmuxd` does not recognize the `rex` backend and rejects responses
that list one.

## Rollback

Keep the previous `.kpkg`, proxy binary, and configuration until the new pair
has been tested. Reinstall the previous package version and restart the proxy
if the upgrade cannot connect. User configuration under `/mnt/us/kmux/var/`
is intentionally retained across upgrades.
