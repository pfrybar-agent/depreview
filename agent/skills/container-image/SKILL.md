---
name: container-image
description: Checklist for reviewing a container image tag or digest bump in a Kubernetes manifest, Helm values or a compose file. Use when the diff changes an image reference.
---

# Reviewing a container image upgrade

## Where the notes are

1. Call `image_source` with the proposed image. Its `source` label usually names the source repository; pass that repository to `release_notes`.
2. If there is no label, the image name is a good hint (`getmeili/meilisearch` is built from `meilisearch/meilisearch`). Confirm a guess by checking that the repository has a release with the proposed version.
3. Images that repackage another project (linuxserver.io, bitnami, a `-chrome` or `-alpine` variant) have two sources: the packaging repository and the application. The application's notes matter most.

## What to compare

1. **How the container is started.** Read `command`, `args`, `env`, ports, probes and volume mount paths in the manifest. Check in the notes, and with `image_source` on the proposed tag, that the flags, the entrypoint, the binary path and the working directory the manifest relies on still exist.
2. **Environment variables and configuration.** Renamed or removed variables and options do not fail loudly: the application starts with defaults. Check each one the manifest sets against the notes.
3. **Who talks to it.** Find the other containers and services in the repository that use this one (same pod, a Service name, a connection URL). Check what version of this dependency they support: an application usually pins or documents the version it was tested with, in its own compose file, chart or docs. `web_search` finds these quickly (for example "karakeep meilisearch version"). Say what you found, or that you did not check.
4. **Stored data.** If the container mounts a volume, find out what the upgrade does to the data: automatic migration on start, a flag that must be set, or a manual dump and restore. If the manifest already follows the documented path, that is enough to pass; add a backup to `next_steps` and say whether a downgrade is possible afterwards.
5. **A digest-only bump** has no release notes. Say which tag it belongs to if you can tell; otherwise the verdict is `INCONCLUSIVE` with low risk.
