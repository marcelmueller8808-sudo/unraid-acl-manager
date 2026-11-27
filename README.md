# Unraid ACL Manager

Unraid plugin for managing POSIX ACLs (fine-grained permissions for users and groups) on user shares through the webGUI.

**Location in Unraid:** Settings → Utilities → ACL Manager (requires Unraid 6.12 or newer)

## Features

- **Permissions editor:** pick a share or folder in a tree and edit the owner, group, named users and groups (r/w/x), and default ACLs (inheritance for new files and folders). The "Effective" column shows what the mask actually allows.
- **Disk-aware:** `/mnt/user` (shfs/FUSE) does not support ACLs. The plugin finds every physical copy of a folder (`/mnt/diskN/...`, `/mnt/cache/...`, other pools) and writes the ACLs to all of them. If the ACLs differ between disks, the plugin shows a warning.
- **Recursive apply** as a background job with progress and a log:
  - *Replace*: every item gets exactly the permissions shown.
  - *Merge*: only the entries you changed are added, changed or removed.
  - Files only get execute permission if they were already executable (`X`).
- **Rules:** save an ACL setup and re-apply it automatically when the array starts and/or on a cron schedule. This fixes permissions after the mover, after new disks are added, or after "New Permissions".
- **Groups:** create Unix groups and assign users to them. Groups are stored on the flash drive and recreated with the same GID on every boot.
- **Backups:** `getfacl -R` snapshots (gzip) of a folder tree, made manually or automatically before recursive changes. You can restore, download and delete them.
- **Access test:** checks through `/mnt/user`, as a chosen user, whether that user can list a folder, enter it and create files in it.
- **Status page:** shows the filesystem and ACL support for each disk/pool (including a ZFS hint `acltype=posixacl`).

## Project layout

```
plugin/acl.manager.plg        plugin definition (installer)
archive/acl.manager-*.txz     built package
source/acl.manager/           package contents
  usr/local/emhttp/plugins/acl.manager/
    ACLManager.page           webGUI page
    include/lib.php           core logic (paths, getfacl/setfacl, rules, jobs, groups, backups)
    include/exec.php          AJAX endpoint (CSRF protection via the webGUI)
    scripts/aclm              CLI: apply-rules | restore-groups | update-cron | show <path> | run-job <id>
    event/started             array start → re-apply rules (if enabled)
    js/aclm.js, css/aclm.css  UI
build.sh                      builds the .txz and updates the version and MD5 in the .plg
```

## Build and publish

1. In `plugin/acl.manager.plg`, set the `author` entity to your GitHub user (repo name: `unraid-acl-manager`).
2. Run `./build.sh` (version = today's date, with a/b/c… appended if a build for that date already exists).
3. Commit and push `plugin/` and `archive/`.
4. In Unraid, go to Plugins → Install Plugin and enter
   `https://raw.githubusercontent.com/<user>/unraid-acl-manager/main/plugin/acl.manager.plg`

### Local install without GitHub

```bash
scp archive/acl.manager-<version>.txz root@tower:/boot/config/plugins/acl.manager/
scp plugin/acl.manager.plg root@tower:/boot/config/plugins/
ssh root@tower plugin install /boot/config/plugins/acl.manager.plg
```

The plugin manager does not download anything if a `.txz` with a matching MD5 is already present.

## Storage locations

| What                        | Where                                                   |
|-----------------------------|---------------------------------------------------------|
| Settings                    | `/boot/config/plugins/acl.manager/acl.manager.cfg`      |
| Rules                       | `/boot/config/plugins/acl.manager/rules.json`           |
| Groups                      | `/boot/config/plugins/acl.manager/groups.json`          |
| Backups (default)           | `/boot/config/plugins/acl.manager/backups/`             |
| Job logs (RAM)              | `/tmp/acl.manager/jobs/`                                |

## Things to know

- **Important: ACLs are only enforced for SMB/NFS on exclusive shares.** Normal shares go through shfs (`/mnt/user`, FUSE), which only checks owner/group/other mode bits and ignores ACLs. To fix this, enable Settings → Global Share Settings → *Permit exclusive shares*, put the share on a single pool as primary storage with no secondary storage, and restart the array. The editor shows a warning for non-exclusive shares, and the access test compares access through the share with access directly on the disk.
- **ZFS pools** need `acltype=posixacl` (ideally together with `xattr=sa`). The status page shows the matching command.
- **New Permissions / Docker Safe New Perms** change the mode bits, and with them the ACL mask. Afterwards, re-apply your rules.
- **Mover and new disks:** if shfs creates a folder on another disk, that folder only gets the default ACL of its parent folder on the same disk. Rules plus "Apply on array start" or a cron schedule keep everything consistent.
- **SMB:** Samba evaluates POSIX ACLs automatically. New group memberships only take effect after the client reconnects.
- Uninstalling the plugin does **not** change any ACLs on the disks.
# unraid-acl-manager
# unraid-acl-manager
# unraid-acl-manager
# unraid-acl-manager
# unraid-acl-manager
