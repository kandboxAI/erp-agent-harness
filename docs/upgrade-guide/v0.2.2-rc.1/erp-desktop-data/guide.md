---
kind: upgrade-guide
description: "Packaged ERP clients now open a separate local data directory for each application ID."
---

# ERP desktop data by application ID

English | [中文](guide.zh.md)

## Change

Packaged ERP clients use per-app storage for browser data, Workspace registrations and Sessions. Clients that already use per-app storage keep their sign-in and Sessions. The default workspace now has a separate folder per app ID. On upgrade, a registered default at the old shared path turns into a regular workspace with its existing files and Sessions. If it still has its original title, it appears as `deepseek-harness`.

## Migration

1. Keep the existing `app_id` for upgrades of a suite and give independently installed suites distinct IDs in their packaging configuration. See [ERP desktop packaging](../../../../apps/desktop/README.md).
2. Preserve the old Harness home (`DSH_HOME`, normally `~/.dsh`) if it contains sessions or workspaces you need. It may hold data from several products or ERP environments.
3. Open the upgraded client and sign in to its ERP server if prompted. Select **Default workspace** for new work and confirm that each client points to its own folder. Older conversations still open their original workspace. Copy individual files into the new folder if you need them there.
