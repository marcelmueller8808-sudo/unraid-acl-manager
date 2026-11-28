<?php
/*
 * ACL Manager for Unraid - core library
 *
 * Shares under /mnt/user are served by shfs (FUSE), which does not support
 * POSIX ACLs. Every logical path /mnt/user/<share>/<rel> is therefore resolved
 * to all physical copies on the array disks and pools (/mnt/disk1/<share>/<rel>,
 * /mnt/cache/<share>/<rel>, ...) and ACLs are read from / written to those.
 */

const ACLM_PLUGIN   = 'acl.manager';
const ACLM_PLUGDIR  = '/usr/local/emhttp/plugins/acl.manager';
const ACLM_CFGDIR   = '/boot/config/plugins/acl.manager';
const ACLM_CFGFILE  = ACLM_CFGDIR . '/acl.manager.cfg';
const ACLM_RULES    = ACLM_CFGDIR . '/rules.json';
const ACLM_GROUPS   = ACLM_CFGDIR . '/groups.json';
const ACLM_CRONFILE = ACLM_CFGDIR . '/acl.manager.cron';
const ACLM_RUNDIR   = '/tmp/acl.manager';
const ACLM_JOBDIR   = ACLM_RUNDIR . '/jobs';
const ACLM_LOCK     = ACLM_RUNDIR . '/job.lock';
const ACLM_CLI      = ACLM_PLUGDIR . '/scripts/aclm';
const ACLM_USERROOT = '/mnt/user';
const ACLM_GID_MIN  = 3000;
const ACLM_NAME_RE  = '/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}\$?$/';
const ACLM_JOBID_RE = '/^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/';
const ACLM_ENV      = ['LC_ALL' => 'C', 'QUOTING_STYLE' => 'literal', 'PATH' => '/usr/local/sbin:/usr/sbin:/sbin:/usr/local/bin:/usr/bin:/bin'];

class AclmError extends Exception {}

/* ------------------------------------------------------------------ util */

function aclm_sh(array $argv): string {
  return implode(' ', array_map('escapeshellarg', $argv));
}

/** Run a shell command line, return [exitcode, combined output]. */
function aclm_run(string $cmd): array {
  $p = proc_open(['/bin/bash', '-o', 'pipefail', '-c', $cmd . ' 2>&1'],
    [0 => ['file', '/dev/null', 'r'], 1 => ['pipe', 'w']], $pipes, null, ACLM_ENV);
  if (!is_resource($p)) return [127, 'cannot execute command'];
  $out = stream_get_contents($pipes[1]);
  fclose($pipes[1]);
  return [proc_close($p), rtrim((string)$out)];
}

function aclm_have(string $bin): bool {
  [$rc] = aclm_run('command -v ' . escapeshellarg($bin) . ' >/dev/null');
  return $rc === 0;
}

function aclm_json_read(string $file, $default) {
  if (!is_file($file)) return $default;
  $d = json_decode((string)file_get_contents($file), true);
  return is_array($d) ? $d : $default;
}

function aclm_json_write(string $file, $data): void {
  if (!is_dir(dirname($file))) @mkdir(dirname($file), 0777, true);
  $tmp = $file . '.tmp';
  if (file_put_contents($tmp, json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES)) === false || !rename($tmp, $file))
    throw new AclmError("Cannot write $file");
}

/* ---------------------------------------------------------------- config */

function aclm_cfg(): array {
  $d = [
    'APPLY_ON_START'          => 'no',
    'CRON'                    => '',
    'BACKUP_DIR'              => ACLM_CFGDIR . '/backups',
    'BACKUP_BEFORE_RECURSIVE' => 'yes',
    'BACKUP_KEEP'             => '20',
    'SHOW_SYSTEM'             => 'no',
  ];
  if (is_file(ACLM_CFGFILE)) {
    $c = @parse_ini_file(ACLM_CFGFILE, false, INI_SCANNER_RAW);
    if (is_array($c)) foreach ($c as $k => $v) if (array_key_exists($k, $d)) $d[$k] = (string)$v;
  }
  return $d;
}

function aclm_cfg_save(array $in): array {
  $c = aclm_cfg();
  foreach (['APPLY_ON_START', 'BACKUP_BEFORE_RECURSIVE', 'SHOW_SYSTEM'] as $k)
    if (isset($in[$k])) $c[$k] = $in[$k] === 'yes' ? 'yes' : 'no';
  if (isset($in['CRON'])) {
    $cron = trim(preg_replace('/\s+/', ' ', (string)$in['CRON']));
    if ($cron !== '' && !preg_match('/^([0-9*\/,-]+ ){4}[0-9*\/,-]+$/', $cron))
      throw new AclmError('Invalid cron expression (expected 5 fields, e.g. "30 3 * * *")');
    $c['CRON'] = $cron;
  }
  if (isset($in['BACKUP_DIR'])) {
    $dir = rtrim((string)$in['BACKUP_DIR'], '/');
    if (!preg_match('#^/(boot|mnt)/[A-Za-z0-9._/ -]+$#', $dir) || strpos($dir, '..') !== false)
      throw new AclmError('Backup directory must be below /boot or /mnt');
    $c['BACKUP_DIR'] = $dir;
  }
  if (isset($in['BACKUP_KEEP'])) $c['BACKUP_KEEP'] = (string)max(0, min(1000, (int)$in['BACKUP_KEEP']));
  @mkdir(ACLM_CFGDIR, 0777, true);
  $lines = '';
  foreach ($c as $k => $v) $lines .= $k . '="' . str_replace(['"', "\n", "\r"], '', $v) . "\"\n";
  if (file_put_contents(ACLM_CFGFILE, $lines) === false) throw new AclmError('Cannot write settings');
  aclm_update_cron($c);
  return $c;
}

function aclm_update_cron(?array $c = null): void {
  $c = $c ?? aclm_cfg();
  if ($c['CRON'] !== '') {
    file_put_contents(ACLM_CRONFILE, "# ACL Manager: re-apply saved ACL rules\n" .
      $c['CRON'] . ' ' . ACLM_CLI . " apply-rules >/dev/null 2>&1\n");
  } else {
    @unlink(ACLM_CRONFILE);
  }
  if (is_executable('/usr/local/sbin/update_cron')) aclm_run('/usr/local/sbin/update_cron');
}

/* ------------------------------------------------------- disks and paths */

function aclm_is_mountpoint(string $p): bool {
  $a = @stat($p); $b = @stat(dirname($p));
  return $a && $b && $a['dev'] !== $b['dev'];
}

/** All array disks and pools, e.g. ['/mnt/disk1', '/mnt/disk2', '/mnt/cache']. */
function aclm_branches(): array {
  static $cache = null;
  if ($cache !== null) return $cache;
  $skip = ['user', 'user0', 'disks', 'remotes', 'addons', 'rootshare'];
  $disks = $pools = [];
  foreach (@scandir('/mnt') ?: [] as $d) {
    if ($d[0] === '.' || in_array($d, $skip, true)) continue;
    $p = "/mnt/$d";
    if (is_link($p) || !is_dir($p) || !aclm_is_mountpoint($p)) continue;
    if (preg_match('/^disk[0-9]+$/', $d)) $disks[] = $p; else $pools[] = $p;
  }
  natsort($disks); natsort($pools);
  return $cache = array_values(array_merge($disks, $pools));
}

/** Validate a logical path below /mnt/user/<share>. */
function aclm_norm_path($path): array {
  $path = str_replace('\\', '/', trim((string)$path));
  if ($path === '' || strpos($path, "\0") !== false) throw new AclmError('No path given');
  $parts = array_values(array_filter(explode('/', $path), fn($s) => $s !== ''));
  foreach ($parts as $s) if ($s === '.' || $s === '..') throw new AclmError('Relative path components are not allowed');
  if (count($parts) < 3 || $parts[0] !== 'mnt' || $parts[1] !== 'user')
    throw new AclmError('Path must be inside /mnt/user/<share>');
  $share = $parts[2];
  if (!is_dir(ACLM_USERROOT . "/$share")) throw new AclmError("Share '$share' does not exist");
  $rel = implode('/', array_slice($parts, 3));
  return ['share' => $share, 'rel' => $rel, 'logical' => ACLM_USERROOT . "/$share" . ($rel !== '' ? "/$rel" : '')];
}

/** Physical locations of a logical path (only those that exist, no symlinks). */
function aclm_resolve(array $n): array {
  $out = [];
  foreach (aclm_branches() as $b) {
    $p = "$b/{$n['share']}" . ($n['rel'] !== '' ? "/{$n['rel']}" : '');
    if (is_link($p) || !is_dir($p)) continue;
    $real = realpath($p);
    if ($real === false || strpos($real . '/', "$b/") !== 0) continue;
    $out[] = $p;
  }
  return $out;
}

function aclm_shares(): array {
  $out = [];
  foreach (@scandir(ACLM_USERROOT) ?: [] as $d) {
    if ($d[0] === '.' || !is_dir(ACLM_USERROOT . "/$d")) continue;
    $out[] = $d;
  }
  natcasesort($out);
  return array_values($out);
}

function aclm_subdirs(string $path): array {
  $n = aclm_norm_path($path);
  $out = [];
  $max = 3000;
  foreach (@scandir($n['logical']) ?: [] as $d) {
    if ($d === '.' || $d === '..') continue;
    $p = $n['logical'] . "/$d";
    if (is_link($p) || !is_dir($p)) continue;
    $out[] = $d;
    if (--$max <= 0) break;
  }
  natcasesort($out);
  return array_values($out);
}

/* ------------------------------------------------------ users and groups */

function aclm_users(): array {
  $out = [];
  foreach (@file('/etc/passwd', FILE_IGNORE_NEW_LINES) ?: [] as $l) {
    $f = explode(':', $l);
    if (count($f) < 4 || $f[0] === '') continue;
    $uid = (int)$f[2];
    $out[] = ['name' => $f[0], 'id' => $uid, 'gid' => (int)$f[3],
      'system' => !(($uid >= 1000 && $uid < 65534) || $f[0] === 'nobody')];
  }
  usort($out, fn($a, $b) => ($a['system'] <=> $b['system']) ?: strnatcasecmp($a['name'], $b['name']));
  return $out;
}

function aclm_groups(): array {
  $managed = array_column(aclm_managed_groups(), 'name');
  $out = [];
  foreach (@file('/etc/group', FILE_IGNORE_NEW_LINES) ?: [] as $l) {
    $f = explode(':', $l);
    if (count($f) < 4 || $f[0] === '') continue;
    $gid = (int)$f[2];
    $out[] = ['name' => $f[0], 'id' => $gid, 'members' => array_values(array_filter(explode(',', $f[3]))),
      'managed' => in_array($f[0], $managed, true),
      'system' => !(($gid >= 1000 && $gid < 65534) || in_array($f[0], ['users', 'nobody'], true))];
  }
  usort($out, fn($a, $b) => ($a['system'] <=> $b['system']) ?: strnatcasecmp($a['name'], $b['name']));
  return $out;
}

function aclm_user_exists(string $n): bool {
  if (preg_match('/^[0-9]+$/', $n)) return true;
  foreach (aclm_users() as $u) if ($u['name'] === $n) return true;
  return false;
}

function aclm_group_exists(string $n): bool {
  if (preg_match('/^[0-9]+$/', $n)) return true;
  foreach (aclm_groups() as $g) if ($g['name'] === $n) return true;
  return false;
}

/* ----------------------------------------------------------- reading ACL */

function aclm_getfacl(string $p): array {
  [$rc, $out] = aclm_run(aclm_sh(['getfacl', '-p', '-E', '--', $p]));
  if ($rc !== 0) throw new AclmError("getfacl failed for $p: $out");
  $r = ['owner' => '', 'group' => '', 'flags' => '', 'access' => [], 'default' => []];
  foreach (explode("\n", $out) as $line) {
    $line = trim($line);
    if ($line === '') continue;
    if ($line[0] === '#') {
      if (preg_match('/^# (owner|group|flags): (.*)$/', $line, $m)) $r[$m[1]] = $m[2];
      continue;
    }
    $def = false;
    if (strpos($line, 'default:') === 0) { $def = true; $line = substr($line, 8); }
    $f = explode(':', $line);
    if (count($f) !== 3) continue;
    $r[$def ? 'default' : 'access'][] = ['tag' => $f[0], 'qualifier' => $f[1], 'perms' => $f[2]];
  }
  return $r;
}

function aclm_signature(array $acl): string {
  $norm = function (array $list) {
    $l = array_map(fn($e) => "{$e['tag']}:{$e['qualifier']}:{$e['perms']}", $list);
    sort($l);
    return implode(',', $l);
  };
  return "{$acl['owner']}|{$acl['group']}|" . $norm($acl['access']) . '|' . $norm($acl['default']);
}

function aclm_read(string $path): array {
  $n = aclm_norm_path($path);
  $targets = aclm_resolve($n);
  if (!$targets) throw new AclmError("{$n['logical']} was not found on any array disk or pool");
  $list = [];
  $ref = null;
  $consistent = true;
  foreach ($targets as $t) {
    $acl = aclm_getfacl($t);
    $sig = aclm_signature($acl);
    if ($ref === null) $ref = $sig;
    $same = $sig === $ref;
    if (!$same) $consistent = false;
    $list[] = ['path' => $t, 'branch' => explode('/', $t)[2], 'same' => $same, 'acl' => $acl];
  }
  return ['path' => $n['logical'], 'share' => $n['share'], 'targets' => $list,
    'acl' => $list[0]['acl'], 'consistent' => $consistent, 'exclusive' => aclm_share_exclusive($n['share'])];
}

/* ----------------------------------------------------------- writing ACL */

function aclm_norm_entries($list): array {
  if (!is_array($list)) return [];
  $out = [];
  $seen = [];
  foreach ($list as $e) {
    $tag = (string)($e['tag'] ?? '');
    $q = trim((string)($e['qualifier'] ?? ''));
    $p = (string)($e['perms'] ?? '');
    if (!in_array($tag, ['user', 'group', 'other', 'mask'], true)) throw new AclmError("Invalid ACL entry type '$tag'");
    if ($tag === 'mask') continue; // always recalculated by setfacl
    if ($tag === 'other' && $q !== '') throw new AclmError('"other" entries cannot have a name');
    if ($q !== '') {
      if (!preg_match(ACLM_NAME_RE, $q)) throw new AclmError("Invalid name '$q'");
      if ($tag === 'user' && !aclm_user_exists($q)) throw new AclmError("Unknown user '$q'");
      if ($tag === 'group' && !aclm_group_exists($q)) throw new AclmError("Unknown group '$q'");
    }
    if (!preg_match('/^[r-][w-][xX-]$/', $p)) throw new AclmError("Invalid permissions '$p'");
    $key = "$tag:$q";
    if (isset($seen[$key])) throw new AclmError("Duplicate entry $tag:$q");
    $seen[$key] = true;
    $out[] = ['tag' => $tag, 'qualifier' => $q, 'perms' => strtolower($p)];
  }
  return $out;
}

function aclm_has_base(array $entries): bool {
  $keys = array_map(fn($e) => "{$e['tag']}:{$e['qualifier']}", $entries);
  return !array_diff(['user:', 'group:', 'other:'], $keys);
}

/** Validate an operation coming from the UI or a saved rule. */
function aclm_norm_op(array $in): array {
  $n = aclm_norm_path($in['path'] ?? '');
  $op = [
    'path'      => $n['logical'],
    'mode'      => ($in['mode'] ?? 'replace') === 'merge' ? 'merge' : 'replace',
    'recursive' => filter_var($in['recursive'] ?? false, FILTER_VALIDATE_BOOLEAN),
    'access'    => aclm_norm_entries($in['access'] ?? []),
    'default'   => aclm_norm_entries($in['default'] ?? []),
    'remove'    => [],
    'owner'     => trim((string)($in['owner'] ?? '')),
    'group'     => trim((string)($in['group'] ?? '')),
    'traverse'  => filter_var($in['traverse'] ?? false, FILTER_VALIDATE_BOOLEAN),
  ];
  if ($op['owner'] !== '' && (!preg_match(ACLM_NAME_RE, $op['owner']) || !aclm_user_exists($op['owner'])))
    throw new AclmError("Unknown owner '{$op['owner']}'");
  if ($op['group'] !== '' && (!preg_match(ACLM_NAME_RE, $op['group']) || !aclm_group_exists($op['group'])))
    throw new AclmError("Unknown group '{$op['group']}'");
  if ($op['mode'] === 'replace') {
    if (!aclm_has_base($op['access'])) throw new AclmError('Owner, group and other entries are required');
    if ($op['default'] && !aclm_has_base($op['default']))
      throw new AclmError('The default ACL needs owner, group and other entries as well');
  } else {
    foreach ((array)($in['remove'] ?? []) as $r) {
      $tag = (string)($r['tag'] ?? '');
      $q = trim((string)($r['qualifier'] ?? ''));
      if (!in_array($tag, ['user', 'group'], true) || !preg_match(ACLM_NAME_RE, $q))
        throw new AclmError('Invalid entry to remove');
      $op['remove'][] = ['tag' => $tag, 'qualifier' => $q, 'default' => !empty($r['default'])];
    }
    if (!$op['access'] && !$op['default'] && !$op['remove'] && $op['owner'] === '' && $op['group'] === '')
      throw new AclmError('Nothing to do');
  }
  return $op;
}

function aclm_spec(array $op): string {
  $s = [];
  foreach ($op['access'] as $e) $s[] = $e['tag'][0] . ':' . $e['qualifier'] . ':' . str_replace('x', 'X', $e['perms']);
  foreach ($op['default'] as $e) $s[] = 'd:' . $e['tag'][0] . ':' . $e['qualifier'] . ':' . str_replace('X', 'x', $e['perms']);
  return implode(',', $s);
}

/** Shell commands that perform an operation on every physical copy. */
function aclm_op_steps(array $op): array {
  $targets = aclm_resolve(aclm_norm_path($op['path']));
  if (!$targets) throw new AclmError("{$op['path']} was not found on any array disk or pool");
  $spec = aclm_spec($op);
  $xspec = implode(',', array_map(fn($r) => ($r['default'] ? 'd:' : '') . $r['tag'][0] . ':' . $r['qualifier'], $op['remove']));
  $steps = [];
  foreach ($targets as $t) {
    if ($op['owner'] !== '' || $op['group'] !== '') {
      $who = $op['owner'] . ($op['group'] !== '' ? ':' . $op['group'] : '');
      $steps[] = ['label' => "chown $who $t", 'cmd' => aclm_sh(array_merge(['chown'], $op['recursive'] ? ['-R'] : [], ['--', $who, $t]))];
    }
    $a = ['setfacl'];
    if ($op['recursive']) array_push($a, '-R', '-P');
    if ($op['mode'] === 'replace') {
      array_push($a, '-b', '-m', $spec);
    } else {
      if ($spec !== '') array_push($a, '-m', $spec);
      if ($xspec !== '') array_push($a, '-x', $xspec);
      if (count($a) === ($op['recursive'] ? 3 : 1)) continue; // only chown requested
    }
    array_push($a, '--', $t);
    $steps[] = ['label' => "setfacl " . ($op['recursive'] ? '(recursive) ' : '') . $t, 'cmd' => aclm_sh($a)];
  }
  if ($op['traverse']) $steps = array_merge($steps, aclm_traverse_steps($op));
  return $steps;
}

/** Permissions a non-owner user gets from group entries (masked) or "other" - POSIX ACL algorithm. */
function aclm_effective_without_named(array $acl, array $groups): string {
  $mask = null; $other = '---'; $matched = [];
  foreach ($acl['access'] as $x) {
    if ($x['tag'] === 'mask') $mask = $x['perms'];
    elseif ($x['tag'] === 'other') $other = $x['perms'];
    elseif ($x['tag'] === 'group' && in_array($x['qualifier'] === '' ? $acl['group'] : $x['qualifier'], $groups, true)) $matched[] = $x['perms'];
  }
  if (!$matched) return $other;
  $r = '---';
  foreach ($matched as $p) for ($i = 0; $i < 3; $i++) if ($p[$i] !== '-' && ($mask === null || $mask[$i] !== '-')) $r[$i] = 'rwx'[$i];
  return $r;
}

/** Parent directories of a path below /mnt/<branch-or-user>/<share>, share root first. */
function aclm_ancestors(string $p): array {
  $parts = explode('/', trim($p, '/'));            // mnt, <branch>, <share>, ...
  $out = [];
  for ($i = 3; $i < count($parts); $i++) $out[] = '/' . implode('/', array_slice($parts, 0, $i));
  return $out;
}

/**
 * To reach a folder, a user needs "x" (search) permission on every parent folder.
 * Give each named user/group of the operation "x" on all parents (share root included),
 * keeping their existing r/w bits there. Without r they can pass through but not list.
 */
function aclm_traverse_steps(array $op): array {
  $named = array_filter($op['access'], fn($e) => $e['qualifier'] !== '' && $e['perms'] !== '---');
  if (!$named) return [];
  $steps = [];
  $memberOf = [];
  foreach ($named as $e) if ($e['tag'] === 'user') {
    [, $g] = aclm_run(aclm_sh(['id', '-Gn', '--', $e['qualifier']]));
    $memberOf[$e['qualifier']] = preg_split('/\s+/', trim($g));
  }
  foreach (aclm_resolve(aclm_norm_path($op['path'])) as $t) {
    foreach (aclm_ancestors($t) as $dir) {
      if (is_link($dir) || !is_dir($dir)) continue;
      $acl = aclm_getfacl($dir);
      $spec = [];
      foreach ($named as $e) {
        if ($e['tag'] === 'user' && $e['qualifier'] === $acl['owner']) continue; // owner entry applies, not touched
        $cur = null;
        foreach ($acl['access'] as $x) if ($x['tag'] === $e['tag'] && $x['qualifier'] === $e['qualifier']) $cur = $x['perms'];
        if ($cur === null && $e['tag'] === 'user') {
          // A new named-user entry overrides what the user had via groups/other, so start from that.
          $cur = aclm_effective_without_named($acl, $memberOf[$e['qualifier']] ?? []);
          if ($cur[2] === 'x') continue; // can already pass through
        }
        if ($cur !== null && $cur[2] === 'x') continue;
        $spec[] = $e['tag'][0] . ':' . $e['qualifier'] . ':' . ($cur === null ? '--x' : substr($cur, 0, 2) . 'x');
      }
      if ($spec) $steps[] = ['label' => 'allow passing through ' . $dir . ' (' . implode(',', $spec) . ')',
        'cmd' => aclm_sh(['setfacl', '-m', implode(',', $spec), '--', $dir])];
    }
  }
  return $steps;
}

/** Remove all extended ACLs (and default ACLs). */
function aclm_strip_steps(string $path, bool $recursive): array {
  $targets = aclm_resolve(aclm_norm_path($path));
  if (!$targets) throw new AclmError("$path was not found on any array disk or pool");
  $steps = [];
  foreach ($targets as $t)
    $steps[] = ['label' => "remove ACLs $t", 'cmd' => aclm_sh(array_merge(['setfacl'], $recursive ? ['-R', '-P'] : [], ['-b', '--', $t]))];
  return $steps;
}

/** Run steps synchronously (for non-recursive operations). */
function aclm_run_steps(array $steps): array {
  $log = [];
  $ok = true;
  foreach ($steps as $s) {
    [$rc, $out] = aclm_run($s['cmd']);
    $log[] = ['label' => $s['label'], 'rc' => $rc, 'output' => $out];
    if ($rc !== 0) $ok = false;
  }
  return ['ok' => $ok, 'log' => $log];
}

/* ---------------------------------------------------------------- rules */

function aclm_rules(): array {
  return array_values(aclm_json_read(ACLM_RULES, []));
}

function aclm_rule_save(array $in): array {
  $op = aclm_norm_op($in['op'] ?? []);
  $name = trim((string)($in['name'] ?? '')) ?: $op['path'];
  $rules = aclm_rules();
  $id = preg_match('/^[0-9a-f]{12}$/', (string)($in['id'] ?? '')) ? $in['id'] : bin2hex(random_bytes(6));
  $rule = ['id' => $id, 'name' => mb_substr($name, 0, 100), 'enabled' => !isset($in['enabled']) || filter_var($in['enabled'], FILTER_VALIDATE_BOOLEAN), 'op' => $op, 'updated' => time()];
  $found = false;
  foreach ($rules as $i => $r) if ($r['id'] === $id) { $rules[$i] = $rule; $found = true; }
  if (!$found) $rules[] = $rule;
  aclm_json_write(ACLM_RULES, $rules);
  return $rule;
}

function aclm_rule_delete(string $id): void {
  aclm_json_write(ACLM_RULES, array_values(array_filter(aclm_rules(), fn($r) => $r['id'] !== $id)));
}

function aclm_rule_toggle(string $id, bool $enabled): void {
  $rules = aclm_rules();
  foreach ($rules as $i => $r) if ($r['id'] === $id) $rules[$i]['enabled'] = $enabled;
  aclm_json_write(ACLM_RULES, $rules);
}

/** Build job steps for rules (all enabled ones, or the given ids). */
function aclm_rules_steps(?array $ids = null): array {
  $steps = [];
  foreach (aclm_rules() as $r) {
    if ($ids === null ? empty($r['enabled']) : !in_array($r['id'], $ids, true)) continue;
    try {
      foreach (aclm_op_steps(aclm_norm_op($r['op'])) as $s) {
        $s['label'] = "[{$r['name']}] {$s['label']}";
        $steps[] = $s;
      }
    } catch (AclmError $e) {
      $steps[] = ['label' => "[{$r['name']}] skipped", 'cmd' => 'echo ' . escapeshellarg('Rule skipped: ' . $e->getMessage()) . '; exit 1'];
    }
  }
  return $steps;
}

/* -------------------------------------------------------------- backups */

function aclm_backup_dir(): string {
  $d = aclm_cfg()['BACKUP_DIR'];
  if (!is_dir($d)) @mkdir($d, 0777, true);
  return $d;
}

function aclm_backup_name_ok(string $f): bool {
  return (bool)preg_match('/^[A-Za-z0-9._-]+\.facl\.gz$/', $f) && strpos($f, '..') === false;
}

function aclm_backups(): array {
  $dir = aclm_backup_dir();
  $out = [];
  foreach (@scandir($dir) ?: [] as $f) {
    if (!aclm_backup_name_ok($f)) continue;
    $st = @stat("$dir/$f");
    $out[] = ['file' => $f, 'size' => $st['size'] ?? 0, 'time' => $st['mtime'] ?? 0, 'auto' => strpos($f, 'auto-') === 0];
  }
  usort($out, fn($a, $b) => $b['time'] <=> $a['time']);
  return $out;
}

/**
 * Backup ACLs of one or more logical paths into a single file.
 * $recursive = false only saves the folders themselves (used for non-recursive bulk changes).
 */
function aclm_backup_steps($paths, bool $auto, bool $recursive = true): array {
  $paths = (array)$paths;
  $targets = [];
  $first = null;
  foreach ($paths as $path) {
    $n = aclm_norm_path($path);
    $first = $first ?? $n;
    $t = aclm_resolve($n);
    if (!$t) throw new AclmError("{$n['logical']} was not found on any array disk or pool");
    $targets = array_merge($targets, $t);
  }
  if (!$targets) throw new AclmError('Nothing to back up');
  $dir = aclm_backup_dir();
  if ($auto) {
    // rotate automatic backups
    $keep = max(1, (int)aclm_cfg()['BACKUP_KEEP']);
    $autos = array_values(array_filter(aclm_backups(), fn($b) => $b['auto']));
    foreach (array_slice($autos, $keep - 1) as $old) @unlink("$dir/{$old['file']}");
  }
  $label = $first['share'] . ($first['rel'] !== '' ? '_' . $first['rel'] : '');
  if (count($paths) > 1) $label = $first['share'] . '_' . count($paths) . '-folders';
  $label = preg_replace('/[^A-Za-z0-9._-]+/', '_', $label);
  $file = "$dir/" . ($auto ? 'auto-' : '') . substr($label, 0, 80) . '-' . date('Ymd-His') . '.facl.gz';
  $cmd = aclm_sh(array_merge(['getfacl'], $recursive ? ['-R'] : [], ['-p', '-P', '--'], $targets)) . ' | gzip -c > ' . escapeshellarg("$file.tmp")
    . '; rc=$?; mv -f ' . escapeshellarg("$file.tmp") . ' ' . escapeshellarg($file) . '; exit $rc';
  $what = count($paths) > 1 ? count($paths) . ' folders' : $first['logical'];
  return [['label' => "backup $what -> $file", 'cmd' => $cmd]];
}

/** Normalize a list of operations for several folders (always merge mode). */
function aclm_bulk_ops($list): array {
  if (!is_array($list) || !$list) throw new AclmError('No folders selected');
  if (count($list) > 1000) throw new AclmError('Too many folders selected (max. 1000)');
  $ops = [];
  $seen = [];
  foreach ($list as $o) {
    if (!is_array($o)) throw new AclmError('Invalid operation');
    $o['mode'] = 'merge';
    $op = aclm_norm_op($o);
    if (isset($seen[$op['path']])) continue;
    $seen[$op['path']] = true;
    $ops[] = $op;
  }
  return $ops;
}

/** Steps for several operations; identical commands (e.g. on shared parents) run only once. */
function aclm_bulk_steps(array $ops): array {
  $steps = [];
  $cmds = [];
  foreach ($ops as $op) foreach (aclm_op_steps($op) as $s) {
    if (isset($cmds[$s['cmd']])) continue;
    $cmds[$s['cmd']] = true;
    $steps[] = $s;
  }
  return $steps;
}

function aclm_restore_steps(string $file): array {
  if (!aclm_backup_name_ok($file)) throw new AclmError('Invalid backup file');
  $path = aclm_backup_dir() . "/$file";
  if (!is_file($path)) throw new AclmError('Backup not found');
  return [['label' => "restore $file", 'cmd' => 'gzip -dc -- ' . escapeshellarg($path) . ' | setfacl -P --restore=-']];
}

/* ----------------------------------------------------------------- jobs */

function aclm_job_active(): ?string {
  if (!is_file(ACLM_LOCK)) return null;
  $fh = @fopen(ACLM_LOCK, 'r');
  if (!$fh) return null;
  $busy = !flock($fh, LOCK_SH | LOCK_NB);
  if (!$busy) flock($fh, LOCK_UN);
  $id = trim((string)stream_get_contents($fh));
  fclose($fh);
  return $busy && preg_match(ACLM_JOBID_RE, $id) ? $id : null;
}

function aclm_job_start(string $title, array $steps): string {
  if (!$steps) throw new AclmError('Nothing to do');
  if ($id = aclm_job_active()) throw new AclmError("Another job is still running ($id)");
  @mkdir(ACLM_JOBDIR, 0777, true);
  $id = date('Ymd-His') . '-' . bin2hex(random_bytes(3));
  aclm_json_write(ACLM_JOBDIR . "/$id.json", ['id' => $id, 'title' => $title, 'steps' => $steps, 'created' => time()]);
  aclm_json_write(ACLM_JOBDIR . "/$id.status", ['state' => 'queued', 'step' => 0, 'total' => count($steps), 'errors' => 0, 'title' => $title, 'started' => time()]);
  exec('setsid nohup ' . escapeshellarg(ACLM_CLI) . ' run-job ' . escapeshellarg($id) . ' >/dev/null 2>&1 &');
  // keep only the last 30 jobs
  $files = glob(ACLM_JOBDIR . '/*.json') ?: [];
  sort($files);
  foreach (array_slice($files, 0, max(0, count($files) - 30)) as $f) {
    $base = substr($f, 0, -5);
    @unlink($f); @unlink("$base.log"); @unlink("$base.status");
  }
  return $id;
}

function aclm_job_run(string $id): int {
  if (!preg_match(ACLM_JOBID_RE, $id)) return 2;
  $job = aclm_json_read(ACLM_JOBDIR . "/$id.json", null);
  if (!$job) return 2;
  $log = ACLM_JOBDIR . "/$id.log";
  $sf = ACLM_JOBDIR . "/$id.status";
  $st = ['state' => 'running', 'step' => 0, 'total' => count($job['steps']), 'errors' => 0, 'title' => $job['title'], 'started' => time(), 'pid' => getmypid()];
  $lock = fopen(ACLM_LOCK, 'c+');
  if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) {
    $st['state'] = 'failed';
    file_put_contents($log, "Another job is running.\n", FILE_APPEND);
    aclm_json_write($sf, $st);
    return 1;
  }
  ftruncate($lock, 0); fwrite($lock, $id); fflush($lock);
  aclm_json_write($sf, $st);
  file_put_contents($log, date('Y-m-d H:i:s') . " Job: {$job['title']}\n", FILE_APPEND);
  foreach ($job['steps'] as $i => $s) {
    $st['step'] = $i + 1;
    $st['current'] = $s['label'];
    aclm_json_write($sf, $st);
    file_put_contents($log, "\n==> {$s['label']}\n", FILE_APPEND);
    $p = proc_open(['/bin/bash', '-o', 'pipefail', '-c', $s['cmd']],
      [0 => ['file', '/dev/null', 'r'], 1 => ['file', $log, 'a'], 2 => ['file', $log, 'a']], $pipes, null, ACLM_ENV);
    $rc = is_resource($p) ? proc_close($p) : 127;
    file_put_contents($log, $rc === 0 ? "    OK\n" : "    FAILED (exit code $rc)\n", FILE_APPEND);
    if ($rc !== 0) $st['errors']++;
  }
  $st['state'] = $st['errors'] ? 'finished_with_errors' : 'finished';
  $st['finished'] = time();
  unset($st['current']);
  aclm_json_write($sf, $st);
  file_put_contents($log, "\n" . date('Y-m-d H:i:s') . " Done, {$st['errors']} error(s).\n", FILE_APPEND);
  syslog(LOG_INFO, "acl.manager: job '{$job['title']}' finished with {$st['errors']} error(s)");
  flock($lock, LOCK_UN);
  fclose($lock);
  return $st['errors'] ? 1 : 0;
}

function aclm_job_status(string $id, int $lines = 300): array {
  if (!preg_match(ACLM_JOBID_RE, $id)) throw new AclmError('Invalid job id');
  $st = aclm_json_read(ACLM_JOBDIR . "/$id.status", null);
  if (!$st) throw new AclmError('Unknown job');
  $log = ACLM_JOBDIR . "/$id.log";
  $tail = '';
  if (is_file($log)) [, $tail] = aclm_run('tail -n ' . (int)$lines . ' -- ' . escapeshellarg($log));
  if ($st['state'] === 'running' && aclm_job_active() !== $id) $st['state'] = 'aborted';
  return ['id' => $id, 'status' => $st, 'log' => $tail];
}

function aclm_jobs(): array {
  $out = [];
  foreach (array_reverse(glob(ACLM_JOBDIR . '/*.status') ?: []) as $f) {
    $id = basename($f, '.status');
    $st = aclm_json_read($f, []);
    $out[] = ['id' => $id] + $st;
  }
  return $out;
}

/* -------------------------------------------------------- access checks */

/** Test real access as a given user through /mnt/user (what SMB/NFS clients see). */
function aclm_check_access(string $path, string $user): array {
  $n = aclm_norm_path($path);
  if (!preg_match(ACLM_NAME_RE, $user) || !aclm_user_exists($user)) throw new AclmError('Unknown user');
  $gid = 100;
  foreach (aclm_users() as $u) if ($u['name'] === $user) $gid = $u['gid'];
  if (aclm_have('setpriv')) $as = ['setpriv', '--reuid=' . $user, '--regid=' . $gid, '--init-groups', '--'];
  elseif (aclm_have('runuser')) $as = ['runuser', '-u', $user, '--'];
  else throw new AclmError('Neither setpriv nor runuser is available');
  $paths = array_merge([$n['logical']], aclm_resolve($n));
  $runs = [];
  foreach ($paths as $p) {
    $tests = [
      'list'  => array_merge($as, ['sh', '-c', 'ls -1 -- "$1" >/dev/null', 'sh', $p]),
      'enter' => array_merge($as, ['sh', '-c', '[ -d "$1" ] && [ -x "$1" ] || { echo "no access"; exit 1; }', 'sh', $p]),
      'write' => array_merge($as, ['sh', '-c', 'f="$1/.aclm-test.$$" && : > "$f" && rm -f -- "$f"', 'sh', $p]),
    ];
    $res = [];
    foreach ($tests as $k => $argv) {
      [$rc, $out] = aclm_run(aclm_sh($argv));
      $res[$k] = ['ok' => $rc === 0, 'msg' => $rc === 0 ? '' : $out];
    }
    $blocked = null;
    if (!$res['enter']['ok']) {
      foreach (aclm_ancestors($p) as $dir) {
        [$rc] = aclm_run(aclm_sh(array_merge($as, ['test', '-x', $dir])));
        if ($rc !== 0) { $blocked = $dir; break; }
      }
    }
    $runs[] = ['path' => $p, 'results' => $res, 'blocked_by' => $blocked];
  }
  [, $id] = aclm_run(aclm_sh(['id', '--', $user]));
  return ['path' => $n['logical'], 'user' => $user, 'id' => $id, 'runs' => $runs, 'exclusive' => aclm_share_exclusive($n['share'])];
}

/**
 * Exclusive shares (Unraid 6.12+) are bind mounts of a pool directory, so the kernel
 * enforces ACLs on /mnt/user/<share>. All other shares go through shfs (FUSE), which
 * only checks the classic mode bits - ACLs are ignored for SMB/NFS access.
 */
function aclm_share_exclusive(string $share): bool {
  return aclm_is_mountpoint(ACLM_USERROOT . "/$share");
}

/* ------------------------------------------------------- managed groups */

function aclm_managed_groups(): array {
  return array_values(aclm_json_read(ACLM_GROUPS, []));
}

function aclm_group_line(string $name): ?array {
  foreach (@file('/etc/group', FILE_IGNORE_NEW_LINES) ?: [] as $l) {
    $f = explode(':', $l);
    if (($f[0] ?? '') === $name) return $f;
  }
  return null;
}

function aclm_gid_used(int $gid): ?string {
  foreach (@file('/etc/group', FILE_IGNORE_NEW_LINES) ?: [] as $l) {
    $f = explode(':', $l);
    if (count($f) >= 3 && (int)$f[2] === $gid) return $f[0];
  }
  return null;
}

/** Make /etc/group match a managed group definition. Returns messages. */
function aclm_group_apply(array $g): array {
  $msg = [];
  $line = aclm_group_line($g['name']);
  if ($line === null) {
    if ($other = aclm_gid_used((int)$g['gid'])) throw new AclmError("GID {$g['gid']} is already used by group '$other'");
    [$rc, $out] = aclm_run(aclm_sh(['groupadd', '-g', (string)(int)$g['gid'], $g['name']]));
    if ($rc !== 0) throw new AclmError("groupadd failed: $out");
    $msg[] = "Created group {$g['name']} ({$g['gid']})";
  } elseif ((int)$line[2] !== (int)$g['gid']) {
    $msg[] = "Warning: group {$g['name']} exists with GID {$line[2]} instead of {$g['gid']}";
  }
  $members = array_values(array_filter($g['members'] ?? [], fn($u) => aclm_user_exists($u)));
  if (aclm_have('gpasswd')) {
    [$rc, $out] = aclm_run(aclm_sh(['gpasswd', '-M', implode(',', $members), $g['name']]));
    if ($rc !== 0) throw new AclmError("gpasswd failed: $out");
  } else {
    $lines = file('/etc/group', FILE_IGNORE_NEW_LINES);
    foreach ($lines as $i => $l) {
      $f = explode(':', $l);
      if ($f[0] === $g['name'] && count($f) >= 4) { $f[3] = implode(',', $members); $lines[$i] = implode(':', $f); }
    }
    file_put_contents('/etc/group', implode("\n", $lines) . "\n");
  }
  return $msg;
}

function aclm_group_save(array $in): array {
  $name = trim((string)($in['name'] ?? ''));
  if (!preg_match('/^[a-z_][a-z0-9_-]{0,31}$/', $name)) throw new AclmError('Group names must be lowercase letters, digits, "-" or "_" (max. 32 chars)');
  $members = [];
  foreach ((array)($in['members'] ?? []) as $m) {
    $m = (string)$m;
    if (!preg_match(ACLM_NAME_RE, $m) || !aclm_user_exists($m)) throw new AclmError("Unknown user '$m'");
    $members[] = $m;
  }
  $groups = aclm_managed_groups();
  $idx = null;
  foreach ($groups as $i => $g) if ($g['name'] === $name) $idx = $i;
  if ($idx === null) {
    $line = aclm_group_line($name);
    if ($line !== null) {
      $gid = (int)$line[2]; // adopt an existing group
      if ($gid < 1000) throw new AclmError("'$name' is a system group and cannot be managed");
    } else {
      $used = array_column($groups, 'gid');
      for ($gid = ACLM_GID_MIN; aclm_gid_used($gid) !== null || in_array($gid, $used); $gid++);
    }
    $g = ['name' => $name, 'gid' => $gid, 'members' => $members];
    $groups[] = $g;
  } else {
    $groups[$idx]['members'] = $members;
    $g = $groups[$idx];
  }
  $msg = aclm_group_apply($g);
  aclm_json_write(ACLM_GROUPS, $groups);
  return ['group' => $g, 'messages' => $msg];
}

function aclm_group_delete(string $name): void {
  $groups = aclm_managed_groups();
  $keep = array_values(array_filter($groups, fn($g) => $g['name'] !== $name));
  if (count($keep) === count($groups)) throw new AclmError('Not a managed group');
  if (aclm_group_line($name) !== null) {
    [$rc, $out] = aclm_run(aclm_sh(['groupdel', $name]));
    if ($rc !== 0) throw new AclmError("groupdel failed: $out");
  }
  aclm_json_write(ACLM_GROUPS, $keep);
}

function aclm_groups_restore(): array {
  $msg = [];
  foreach (aclm_managed_groups() as $g) {
    try { $msg = array_merge($msg, aclm_group_apply($g)); }
    catch (AclmError $e) { $msg[] = "{$g['name']}: " . $e->getMessage(); }
  }
  return $msg;
}

/* --------------------------------------------------------------- status */

function aclm_status(): array {
  $mounts = [];
  foreach (@file('/proc/mounts', FILE_IGNORE_NEW_LINES) ?: [] as $l) {
    $f = explode(' ', $l);
    if (count($f) >= 4) $mounts[$f[1]] = ['dev' => $f[0], 'fs' => $f[2], 'opts' => $f[3]];
  }
  $branches = [];
  foreach (aclm_branches() as $b) {
    $m = $mounts[$b] ?? ['dev' => '?', 'fs' => '?', 'opts' => ''];
    $info = ['path' => $b, 'name' => basename($b), 'fs' => $m['fs'], 'acl' => null, 'hint' => ''];
    [$rc, $out] = aclm_run(aclm_sh(['getfacl', '-p', '--', $b]));
    $info['acl'] = $rc === 0;
    if ($m['fs'] === 'zfs') {
      [$rc2, $type] = aclm_run(aclm_sh(['zfs', 'get', '-H', '-o', 'value', 'acltype', $m['dev']]));
      $info['acltype'] = trim($type);
      if ($rc2 === 0 && !in_array(trim($type), ['posix', 'posixacl'], true)) {
        $info['acl'] = false;
        $info['hint'] = 'zfs set acltype=posixacl xattr=sa ' . $m['dev'];
      }
    } elseif ($rc !== 0) {
      $info['hint'] = trim($out);
    }
    $branches[] = $info;
  }
  return [
    'tools' => ['getfacl' => aclm_have('getfacl'), 'setfacl' => aclm_have('setfacl'),
      'setpriv' => aclm_have('setpriv'), 'runuser' => aclm_have('runuser'),
      'groupadd' => aclm_have('groupadd'), 'gpasswd' => aclm_have('gpasswd')],
    'branches' => $branches,
    'array_started' => is_dir(ACLM_USERROOT) && aclm_is_mountpoint(ACLM_USERROOT),
    'job' => aclm_job_active(),
  ];
}
