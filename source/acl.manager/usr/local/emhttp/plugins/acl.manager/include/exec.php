<?php
/*
 * ACL Manager for Unraid - AJAX endpoint.
 * POST requests are CSRF-checked by the Unraid webGUI (csrf_token field).
 */
require_once __DIR__ . '/lib.php';

$action = (string)($_REQUEST['action'] ?? '');
$in = json_decode((string)($_POST['data'] ?? '{}'), true);
if (!is_array($in)) $in = [];

function reply(array $data): void {
  header('Content-Type: application/json');
  echo json_encode(['ok' => true] + $data, JSON_UNESCAPED_SLASHES);
  exit;
}

function need_post(): void {
  if ($_SERVER['REQUEST_METHOD'] !== 'POST') throw new AclmError('POST required');
}

try {
  if ($action === 'download') {
    $f = (string)($_GET['file'] ?? '');
    if (!aclm_backup_name_ok($f) || !is_file(aclm_backup_dir() . "/$f")) throw new AclmError('Backup not found');
    header('Content-Type: application/gzip');
    header('Content-Disposition: attachment; filename="' . $f . '"');
    header('Content-Length: ' . filesize(aclm_backup_dir() . "/$f"));
    readfile(aclm_backup_dir() . "/$f");
    exit;
  }

  need_post();
  switch ($action) {
    case 'init':
      $cfg = aclm_cfg();
      reply(['shares' => aclm_shares(), 'users' => aclm_users(), 'groups' => aclm_groups(), 'cfg' => $cfg, 'job' => aclm_job_active()]);

    case 'principals':
      reply(['users' => aclm_users(), 'groups' => aclm_groups()]);

    case 'tree':
      reply(['dirs' => aclm_subdirs($in['path'] ?? '')]);

    case 'get':
      reply(['data' => aclm_read($in['path'] ?? '')]);

    case 'apply':
      $op = aclm_norm_op($in['op'] ?? []);
      $steps = aclm_op_steps($op);
      if ($op['recursive']) {
        if (!empty($in['backup'])) $steps = array_merge(aclm_backup_steps($op['path'], true), $steps);
        reply(['job' => aclm_job_start('Apply ACL (recursive) to ' . $op['path'], $steps)]);
      }
      $r = aclm_run_steps($steps);
      reply(['result' => $r, 'data' => aclm_read($op['path'])]);

    case 'apply_bulk':
      $ops = aclm_bulk_ops($in['ops'] ?? null);
      $steps = aclm_bulk_steps($ops);
      if (!empty($in['backup'])) $steps = array_merge(aclm_backup_steps(array_column($ops, 'path'), true, $ops[0]['recursive']), $steps);
      reply(['job' => aclm_job_start('Apply ACL to ' . count($ops) . ' folder(s)' . ($ops[0]['recursive'] ? ' (recursive)' : ''), $steps)]);

    case 'rules_save_bulk':
      $ops = aclm_bulk_ops($in['ops'] ?? null);
      $name = trim((string)($in['name'] ?? '')) ?: 'Bulk';
      foreach ($ops as $op) aclm_rule_save(['name' => $name . ' - ' . basename($op['path']), 'op' => $op, 'enabled' => true]);
      reply(['rules' => aclm_rules(), 'count' => count($ops)]);

    case 'strip':
      $path = aclm_norm_path($in['path'] ?? '')['logical'];
      $rec = !empty($in['recursive']);
      $steps = aclm_strip_steps($path, $rec);
      if ($rec) {
        if (!empty($in['backup'])) $steps = array_merge(aclm_backup_steps($path, true), $steps);
        reply(['job' => aclm_job_start('Remove ACLs (recursive) from ' . $path, $steps)]);
      }
      reply(['result' => aclm_run_steps($steps), 'data' => aclm_read($path)]);

    case 'check':
      reply(['check' => aclm_check_access($in['path'] ?? '', (string)($in['user'] ?? ''))]);

    case 'rules':
      reply(['rules' => aclm_rules()]);

    case 'rule_save':
      reply(['rule' => aclm_rule_save($in), 'rules' => aclm_rules()]);

    case 'rule_delete':
      aclm_rule_delete((string)($in['id'] ?? ''));
      reply(['rules' => aclm_rules()]);

    case 'rule_toggle':
      aclm_rule_toggle((string)($in['id'] ?? ''), !empty($in['enabled']));
      reply(['rules' => aclm_rules()]);

    case 'rules_apply':
      $ids = isset($in['ids']) ? array_map('strval', (array)$in['ids']) : null;
      reply(['job' => aclm_job_start($ids ? 'Apply selected rules' : 'Apply all enabled rules', aclm_rules_steps($ids))]);

    case 'backups':
      reply(['backups' => aclm_backups(), 'dir' => aclm_backup_dir()]);

    case 'backup':
      $path = aclm_norm_path($in['path'] ?? '')['logical'];
      reply(['job' => aclm_job_start('Backup ACLs of ' . $path, aclm_backup_steps($path, false))]);

    case 'restore':
      reply(['job' => aclm_job_start('Restore ACLs from ' . ($in['file'] ?? ''), aclm_restore_steps((string)($in['file'] ?? '')))]);

    case 'backup_delete':
      $f = (string)($in['file'] ?? '');
      if (!aclm_backup_name_ok($f) || !@unlink(aclm_backup_dir() . "/$f")) throw new AclmError('Cannot delete backup');
      reply(['backups' => aclm_backups()]);

    case 'job':
      reply(aclm_job_status((string)($in['id'] ?? '')));

    case 'jobs':
      reply(['jobs' => aclm_jobs(), 'active' => aclm_job_active()]);

    case 'groups':
      reply(['managed' => aclm_managed_groups(), 'groups' => aclm_groups(), 'users' => aclm_users()]);

    case 'group_save':
      $r = aclm_group_save($in);
      reply($r + ['managed' => aclm_managed_groups(), 'groups' => aclm_groups()]);

    case 'group_delete':
      aclm_group_delete((string)($in['name'] ?? ''));
      reply(['managed' => aclm_managed_groups(), 'groups' => aclm_groups()]);

    case 'status':
      reply(['status' => aclm_status(), 'cfg' => aclm_cfg()]);

    case 'settings':
      reply(['cfg' => aclm_cfg_save($in)]);

    default:
      throw new AclmError("Unknown action '$action'");
  }
} catch (AclmError $e) {
  header('Content-Type: application/json');
  echo json_encode(['ok' => false, 'error' => $e->getMessage()], JSON_UNESCAPED_SLASHES);
} catch (Throwable $e) {
  header('Content-Type: application/json');
  echo json_encode(['ok' => false, 'error' => 'Internal error: ' . $e->getMessage()], JSON_UNESCAPED_SLASHES);
}
