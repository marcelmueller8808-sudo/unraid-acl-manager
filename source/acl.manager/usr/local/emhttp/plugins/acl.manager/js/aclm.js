/* ACL Manager for Unraid - web UI */
(function ($) {
  'use strict';

  const URL = '/plugins/acl.manager/include/exec.php';
  const S = {
    users: [], groups: [], cfg: {},
    data: null,      // ACL as loaded from disk
    edit: null,      // working copy
    ruleId: null,    // rule being edited (if loaded from Rules tab)
    jobId: null, jobTimer: null,
    sel: new Set(),  // selected folders (multi-select)
    lastCk: null,    // last ticked tree item (for shift ranges)
    bulk: null,      // bulk editor state
  };

  /* ------------------------------------------------------------ helpers */

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const fmtTime = (t) => (t ? new Date(t * 1000).toLocaleString() : '');
  const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1024).toFixed(1) + ' KB');

  function api(action, data) {
    return new Promise((resolve, reject) => {
      $.post(URL, { action, csrf_token: window.csrf_token, data: JSON.stringify(data || {}) })
        .done((r) => {
          if (typeof r === 'string') { try { r = JSON.parse(r); } catch (e) { return reject(new Error('Invalid server response')); } }
          r && r.ok ? resolve(r) : reject(new Error((r && r.error) || 'Unknown error'));
        })
        .fail((x) => reject(new Error('Request failed: ' + x.status + ' ' + x.statusText)));
    });
  }

  function notify(msg, type) {
    const $n = $('<div class="aclm-toast"></div>').addClass(type || 'ok').text(msg).appendTo('#aclm');
    setTimeout(() => $n.fadeOut(400, () => $n.remove()), type === 'err' ? 8000 : 3500);
  }
  const fail = (e) => notify(e.message || String(e), 'err');

  function confirmBox(title, text) {
    return new Promise((resolve) => {
      if (typeof window.swal === 'function') {
        window.swal({ title, text, type: 'warning', html: false, showCancelButton: true, confirmButtonText: 'Proceed', cancelButtonText: 'Cancel' }, (ok) => resolve(!!ok));
      } else {
        resolve(window.confirm(title + '\n\n' + text));
      }
    });
  }

  const showSystem = () => S.cfg.SHOW_SYSTEM === 'yes';
  const userList = () => S.users.filter((u) => showSystem() || !u.system);
  const groupList = () => S.groups.filter((g) => showSystem() || !g.system);

  function nameOptions(list, selected, allowEmpty) {
    let h = allowEmpty ? '<option value="">' + esc(allowEmpty) + '</option>' : '';
    const names = list.map((x) => x.name);
    if (selected && names.indexOf(selected) < 0) h += '<option value="' + esc(selected) + '" selected>' + esc(selected) + '</option>';
    list.forEach((x) => { h += '<option value="' + esc(x.name) + '"' + (x.name === selected ? ' selected' : '') + '>' + esc(x.name) + ' (' + x.id + ')</option>'; });
    return h;
  }

  /* --------------------------------------------------------------- tabs */

  function showTab(tab) {
    $('#aclm .aclm-tabs button').removeClass('active').filter('[data-tab="' + tab + '"]').addClass('active');
    $('#aclm section[data-panel]').attr('hidden', true).filter('[data-panel="' + tab + '"]').removeAttr('hidden');
    try { localStorage.setItem('aclm-tab', tab); } catch (e) { /* ignore */ }
    if (tab === 'rules') loadRules();
    if (tab === 'groups') loadGroups();
    if (tab === 'backups') loadBackups();
    if (tab === 'jobs') loadJobs();
    if (tab === 'settings') loadStatus();
  }

  /* --------------------------------------------------------------- tree */

  function treeNode(name, path) {
    return '<li data-path="' + esc(path) + '"><span class="tg" title="Expand"><i class="fa fa-caret-right"></i></span>' +
      '<input type="checkbox" class="ck" title="Select (Shift = range)"' + (S.sel.has(path) ? ' checked' : '') + '>' +
      '<span class="nm"><i class="fa fa-folder"></i> ' + esc(name) + '</span><ul hidden></ul></li>';
  }

  function renderShares(shares) {
    $('#aclm-tree').html(shares.length ? shares.map((s) => treeNode(s, '/mnt/user/' + s)).join('')
      : '<li class="aclm-muted">No user shares found. Is the array started?</li>');
  }

  function toggleNode($li) {
    const $ul = $li.children('ul');
    const $i = $li.children('.tg').find('i');
    if (!$ul.attr('hidden')) { $ul.attr('hidden', true); $i.attr('class', 'fa fa-caret-right'); return; }
    $i.attr('class', 'fa fa-spinner fa-spin');
    api('tree', { path: $li.data('path') }).then((r) => {
      const base = $li.data('path');
      $ul.html((r.dirs.length > 1 ? '<li class="aclm-selall"><label><input type="checkbox" class="ckall"> select all ' + r.dirs.length + ' folders</label></li>' : '') +
        r.dirs.map((d) => treeNode(d, base + '/' + d)).join('')).removeAttr('hidden');
      $i.attr('class', r.dirs.length ? 'fa fa-caret-down' : 'fa fa-minus aclm-muted');
    }).catch((e) => { $i.attr('class', 'fa fa-caret-right'); fail(e); });
  }

  /* ------------------------------------------------------- multi-select */

  function setSel($li, on) {
    const p = $li.data('path');
    if (on) S.sel.add(p); else S.sel.delete(p);
    $li.children('.ck').prop('checked', on);
  }

  function updateSelBar() {
    const n = S.sel.size;
    $('#aclm-tree li.aclm-selall').each(function () {
      const $items = $(this).parent().children('li[data-path]');
      const all = $items.length && $items.toArray().every((li) => S.sel.has($(li).data('path')));
      $(this).find('.ckall').prop('checked', all);
    });
    if (!n) { $('#aclm-selbar').attr('hidden', true).empty(); return; }
    $('#aclm-selbar').removeAttr('hidden').html('<b>' + n + '</b> folder' + (n > 1 ? 's' : '') + ' selected ' +
      '<button type="button" id="aclm-sel-edit"><i class="fa fa-pencil"></i> Edit selected</button>' +
      '<button type="button" id="aclm-sel-clear">Clear</button>');
    if (S.bulk) { S.bulk.paths = Array.from(S.sel); renderBulk(); }
  }

  function clearSel() {
    S.sel.clear();
    $('#aclm-tree .ck').prop('checked', false);
    updateSelBar();
  }

  function bindTreeSelection() {
    $('#aclm-tree').on('click', '.ck', function (ev) {
      const $li = $(this).closest('li');
      const on = this.checked;
      if (ev.shiftKey && S.lastCk && S.lastCk.parent()[0] === $li.parent()[0]) {
        const $sibs = $li.parent().children('li[data-path]');
        let a = $sibs.index(S.lastCk), b = $sibs.index($li);
        if (a > b) [a, b] = [b, a];
        $sibs.slice(a, b + 1).each(function () { setSel($(this), on); });
      } else {
        setSel($li, on);
      }
      S.lastCk = $li;
      updateSelBar();
    });
    $('#aclm-tree').on('click', '.ckall', function () {
      const on = this.checked;
      $(this).closest('ul').children('li[data-path]').each(function () { setSel($(this), on); });
      updateSelBar();
    });
    $('#aclm-selbar').on('click', '#aclm-sel-edit', openBulk);
    $('#aclm-selbar').on('click', '#aclm-sel-clear', () => { clearSel(); if (S.bulk) { S.bulk = null; $('#aclm-editor').html('<p class="aclm-muted">Select a share or folder on the left.</p>'); } });
  }

  /* -------------------------------------------------------- bulk editor */

  const bulkTypes = { user: 'User', group: 'Group', owner: 'Owner', owninggroup: 'Owning group', other: 'Everyone else' };

  function openBulk() {
    $('#aclm-tree li').removeClass('sel');
    S.data = null;
    S.ruleId = null;
    S.bulk = S.bulk || { entries: [], remove: [], owner: '', group: '', recursive: false, traverse: true,
      backup: S.cfg.BACKUP_BEFORE_RECURSIVE !== 'no' };
    S.bulk.paths = Array.from(S.sel);
    renderBulk();
  }

  function bulkEntryKey(e) { return e.type + ':' + (e.name || ''); }

  function renderBulk() {
    const b = S.bulk;
    if (!b.paths.length) { S.bulk = null; $('#aclm-editor').html('<p class="aclm-muted">Select a share or folder on the left.</p>'); return; }
    let h = '<div class="aclm-head"><h3><i class="fa fa-clone"></i> ' + b.paths.length + ' folder' + (b.paths.length > 1 ? 's' : '') + ' selected</h3></div>';
    h += '<details class="aclm-bulkpaths"><summary>Show folders</summary><ul>' +
      b.paths.map((p) => '<li><code>' + esc(p) + '</code> <a href="#" class="aclm-b-unsel" data-path="' + esc(p) + '" title="Remove from selection"><i class="fa fa-times"></i></a></li>').join('') + '</ul></details>';
    h += '<p class="aclm-muted">Changes are <b>merged</b> into every selected folder: entries you do not list here stay as they are.</p>';

    h += '<div class="aclm-own"><label>Owner <select id="aclm-b-owner">' + nameOptions(userList(), b.owner, '(unchanged)') + '</select></label> ' +
      '<label>Group <select id="aclm-b-group">' + nameOptions(groupList(), b.group, '(unchanged)') + '</select></label></div>';

    h += '<h4>Add or change entries</h4>';
    if (b.entries.length) {
      h += '<table class="aclm-table"><thead><tr><th>Type</th><th>Name</th><th class="c">Read</th><th class="c">Write</th><th class="c">Execute / Enter</th>' +
        '<th class="c" title="Also set as default ACL, so new files and folders inherit it">Inherit</th><th></th></tr></thead><tbody>';
      b.entries.forEach((e, i) => {
        h += '<tr data-i="' + i + '"><td>' + esc(bulkTypes[e.type]) + '</td><td>' + esc(e.name || '') + '</td>';
        for (let k = 0; k < 3; k++) h += '<td class="c"><input type="checkbox" class="aclm-b-bit" data-bit="' + k + '"' + (e.perms[k] !== '-' ? ' checked' : '') + '></td>';
        h += '<td class="c"><input type="checkbox" class="aclm-b-inh"' + (e.inherit ? ' checked' : '') + '></td>' +
          '<td class="c"><a href="#" class="aclm-b-del" title="Remove"><i class="fa fa-trash"></i></a></td></tr>';
      });
      h += '</tbody></table>';
    } else {
      h += '<p class="aclm-muted">No entries yet.</p>';
    }
    h += '<div class="aclm-add"><select id="aclm-b-type">' + Object.keys(bulkTypes).map((t) => '<option value="' + t + '">' + bulkTypes[t] + '</option>').join('') + '</select> ' +
      '<select id="aclm-b-name">' + nameOptions(userList(), '') + '</select> ' +
      '<label><input type="checkbox" id="aclm-b-r" checked> R</label> <label><input type="checkbox" id="aclm-b-w"> W</label> ' +
      '<label><input type="checkbox" id="aclm-b-x" checked> X</label> <label><input type="checkbox" id="aclm-b-i" checked> inherit</label> ' +
      '<button type="button" id="aclm-b-add"><i class="fa fa-plus"></i> Add</button></div>';

    h += '<h4>Remove entries</h4>';
    h += b.remove.length ? '<ul class="aclm-checklist">' + b.remove.map((r, i) => '<li><i class="fa fa-' + (r.tag === 'user' ? 'user' : 'users') + '"></i> ' + esc(r.qualifier) +
      ' <small class="aclm-muted">(access and default)</small> <a href="#" class="aclm-b-rdel" data-i="' + i + '" title="Keep"><i class="fa fa-times"></i></a></li>').join('') + '</ul>'
      : '<p class="aclm-muted">Nothing will be removed.</p>';
    h += '<div class="aclm-add"><select id="aclm-b-rtype"><option value="user">User</option><option value="group">Group</option></select> ' +
      '<select id="aclm-b-rname">' + nameOptions(userList(), '') + '</select> <button type="button" id="aclm-b-radd"><i class="fa fa-minus"></i> Remove this entry</button></div>';

    h += '<div class="aclm-opts">' +
      '<label><input type="checkbox" id="aclm-b-trav"' + (b.traverse ? ' checked' : '') + '> Let the named users/groups pass through the parent folders (adds <code>x</code> on parents)</label><br>' +
      '<label><input type="checkbox" id="aclm-b-rec"' + (b.recursive ? ' checked' : '') + '> Apply to all sub-folders and files of each selected folder (recursive)</label><br>' +
      '<label><input type="checkbox" id="aclm-b-bk"' + (b.backup ? ' checked' : '') + '> Create backup before applying</label></div>';

    h += '<div class="aclm-actions">' +
      '<button type="button" id="aclm-b-apply"><i class="fa fa-check"></i> Apply to ' + b.paths.length + ' folder' + (b.paths.length > 1 ? 's' : '') + '</button>' +
      '<button type="button" id="aclm-b-rules"><i class="fa fa-save"></i> Save as rules</button>' +
      '<button type="button" id="aclm-b-clear">Clear selection</button></div>';
    $('#aclm-editor').html(h);
  }

  function bulkOps() {
    const b = S.bulk;
    const toEntry = (e) => {
      const tag = e.type === 'owner' ? 'user' : e.type === 'owninggroup' ? 'group' : e.type;
      return { tag, qualifier: e.type === 'user' || e.type === 'group' ? e.name : '', perms: e.perms };
    };
    const remove = [];
    b.remove.forEach((r) => { remove.push({ tag: r.tag, qualifier: r.qualifier, default: false }, { tag: r.tag, qualifier: r.qualifier, default: true }); });
    return b.paths.map((path) => ({
      path, recursive: b.recursive, traverse: b.traverse, owner: b.owner, group: b.group,
      access: b.entries.map(toEntry), default: b.entries.filter((e) => e.inherit).map(toEntry), remove,
    }));
  }

  function bindBulk() {
    const $ed = $('#aclm-editor');
    const B = () => S.bulk;
    $ed.on('click', '.aclm-b-unsel', function (ev) {
      ev.preventDefault();
      const p = $(this).data('path');
      S.sel.delete(p);
      $('#aclm-tree li').filter(function () { return $(this).data('path') === p; }).children('.ck').prop('checked', false);
      updateSelBar();
      if (!S.sel.size) { S.bulk = null; renderBulkEmpty(); }
    });
    $ed.on('change', '#aclm-b-owner', function () { B().owner = this.value; });
    $ed.on('change', '#aclm-b-group', function () { B().group = this.value; });
    $ed.on('change', '#aclm-b-type', function () {
      const named = this.value === 'user' || this.value === 'group';
      $('#aclm-b-name').attr('hidden', !named).html(this.value === 'group' ? nameOptions(groupList(), '') : nameOptions(userList(), ''));
    });
    $ed.on('change', '#aclm-b-rtype', function () { $('#aclm-b-rname').html(this.value === 'group' ? nameOptions(groupList(), '') : nameOptions(userList(), '')); });
    $ed.on('click', '#aclm-b-add', () => {
      const type = $('#aclm-b-type').val();
      const named = type === 'user' || type === 'group';
      const name = named ? $('#aclm-b-name').val() : '';
      if (named && !name) return;
      const e = { type, name, inherit: $('#aclm-b-i').prop('checked'),
        perms: ($('#aclm-b-r').prop('checked') ? 'r' : '-') + ($('#aclm-b-w').prop('checked') ? 'w' : '-') + ($('#aclm-b-x').prop('checked') ? 'x' : '-') };
      const i = B().entries.findIndex((x) => bulkEntryKey(x) === bulkEntryKey(e));
      if (i >= 0) B().entries[i] = e; else B().entries.push(e);
      if (named) B().remove = B().remove.filter((r) => !(r.tag === type && r.qualifier === name));
      renderBulk();
    });
    $ed.on('change', '.aclm-b-bit', function () {
      const e = B().entries[$(this).closest('tr').data('i')];
      const p = e.perms.split('');
      const bit = +$(this).data('bit');
      p[bit] = this.checked ? 'rwx'[bit] : '-';
      e.perms = p.join('');
    });
    $ed.on('change', '.aclm-b-inh', function () { B().entries[$(this).closest('tr').data('i')].inherit = this.checked; });
    $ed.on('click', '.aclm-b-del', function (ev) { ev.preventDefault(); B().entries.splice($(this).closest('tr').data('i'), 1); renderBulk(); });
    $ed.on('click', '#aclm-b-radd', () => {
      const tag = $('#aclm-b-rtype').val(), qualifier = $('#aclm-b-rname').val();
      if (!qualifier || B().remove.some((r) => r.tag === tag && r.qualifier === qualifier)) return;
      B().remove.push({ tag, qualifier });
      B().entries = B().entries.filter((e) => !(e.type === tag && e.name === qualifier));
      renderBulk();
    });
    $ed.on('click', '.aclm-b-rdel', function (ev) { ev.preventDefault(); B().remove.splice($(this).data('i'), 1); renderBulk(); });
    $ed.on('change', '#aclm-b-trav', function () { B().traverse = this.checked; });
    $ed.on('change', '#aclm-b-rec', function () { B().recursive = this.checked; });
    $ed.on('change', '#aclm-b-bk', function () { B().backup = this.checked; });
    $ed.on('click', '#aclm-b-clear', () => { S.bulk = null; clearSel(); renderBulkEmpty(); });
    $ed.on('click', '#aclm-b-apply', () => {
      const b = B();
      if (!b.entries.length && !b.remove.length && !b.owner && !b.group) { notify('Nothing to do', 'err'); return; }
      confirmBox('Apply to ' + b.paths.length + ' folder(s)?', 'The listed changes are merged into ' + b.paths.length + ' folder(s)' +
        (b.recursive ? ' including everything below them' : '') + '.').then((ok) => ok &&
        api('apply_bulk', { ops: bulkOps(), backup: b.backup }).then((r) => { startJobWatch(r.job); notify('Job started'); }).catch(fail));
    });
    $ed.on('click', '#aclm-b-rules', () => {
      const name = window.prompt('Rule name (the folder name is appended)', 'Bulk');
      if (name === null) return;
      api('rules_save_bulk', { name, ops: bulkOps() }).then((r) => notify(r.count + ' rule(s) saved')).catch(fail);
    });
  }

  function renderBulkEmpty() { $('#aclm-editor').html('<p class="aclm-muted">Select a share or folder on the left.</p>'); }

  /* ------------------------------------------------------------- editor */

  function openPath(path, ruleOp) {
    S.bulk = null;
    $('#aclm-path').val(path);
    $('#aclm-tree li').removeClass('sel').filter(function () { return $(this).data('path') === path; }).addClass('sel');
    $('#aclm-editor').html('<p><i class="fa fa-spinner fa-spin"></i> Loading…</p>');
    return api('get', { path }).then((r) => {
      S.data = r.data;
      S.ruleId = null;
      S.edit = { access: clone(r.data.acl.access), default: clone(r.data.acl.default), owner: r.data.acl.owner, group: r.data.acl.group,
        recursive: false, mode: 'replace', backup: S.cfg.BACKUP_BEFORE_RECURSIVE !== 'no', traverse: true, ruleName: '' };
      if (ruleOp) {
        S.ruleId = ruleOp.id;
        const op = ruleOp.op;
        S.edit.mode = op.mode;
        S.edit.recursive = op.recursive;
        S.edit.ruleName = ruleOp.name;
        S.edit.traverse = !!op.traverse;
        if (op.owner) S.edit.owner = op.owner;
        if (op.group) S.edit.group = op.group;
        if (op.mode === 'replace') {
          S.edit.access = clone(op.access);
          S.edit.default = clone(op.default);
        } else {
          // merge rule: overlay its entries on the current ACL
          const overlay = (list, add, rem) => {
            add.forEach((e) => {
              const i = list.findIndex((x) => x.tag === e.tag && x.qualifier === e.qualifier);
              i >= 0 ? (list[i].perms = e.perms) : list.push(clone(e));
            });
            rem.forEach((e) => { const i = list.findIndex((x) => x.tag === e.tag && x.qualifier === e.qualifier); if (i >= 0) list.splice(i, 1); });
          };
          overlay(S.edit.access, op.access, op.remove.filter((x) => !x.default));
          overlay(S.edit.default, op.default, op.remove.filter((x) => x.default));
        }
      }
      renderEditor();
    }).catch((e) => {
      S.data = null;
      $('#aclm-editor').html('<p class="aclm-err"><i class="fa fa-exclamation-triangle"></i> ' + esc(e.message) + '</p>');
    });
  }

  function maskOf(list) {
    let m = '---';
    list.forEach((e) => {
      if ((e.tag === 'user' && e.qualifier) || e.tag === 'group') {
        m = m.split('').map((c, i) => (e.perms[i] !== '-' ? 'rwx'[i] : c)).join('');
      }
    });
    return m;
  }

  function hasExtended(list) { return list.some((e) => e.qualifier || e.tag === 'mask'); }

  function effective(perms, mask) { return perms.split('').map((c, i) => (c !== '-' && mask[i] !== '-' ? c : '-')).join(''); }

  function sortEntries(list) {
    const order = (e) => (e.tag === 'user' ? (e.qualifier ? 1 : 0) : e.tag === 'group' ? (e.qualifier ? 3 : 2) : e.tag === 'mask' ? 4 : 5);
    list.sort((a, b) => order(a) - order(b) || a.qualifier.localeCompare(b.qualifier));
    return list;
  }

  function entryLabel(e) {
    if (e.tag === 'user') return e.qualifier ? '<i class="fa fa-user"></i> User' : '<b>Owner</b>';
    if (e.tag === 'group') return e.qualifier ? '<i class="fa fa-users"></i> Group' : '<b>Owning group</b>';
    if (e.tag === 'other') return '<b>Everyone else</b>';
    return 'Mask';
  }

  function entryName(e) {
    if (e.qualifier) return esc(e.qualifier);
    if (e.tag === 'user') return '<span class="aclm-muted">' + esc(S.edit.owner) + '</span>';
    if (e.tag === 'group') return '<span class="aclm-muted">' + esc(S.edit.group) + '</span>';
    return '';
  }

  function aclTable(kind) {
    const list = sortEntries(S.edit[kind]).filter((e) => e.tag !== 'mask');
    const mask = maskOf(list);
    const extended = list.some((e) => e.qualifier);
    let h = '<table class="aclm-table" data-kind="' + kind + '"><thead><tr><th>Type</th><th>Name</th>' +
      '<th class="c">Read</th><th class="c">Write</th><th class="c">Execute / Enter</th><th class="c">Effective</th><th></th></tr></thead><tbody>';
    S.edit[kind].forEach((e, idx) => {
      if (e.tag === 'mask') return;
      const eff = extended && ((e.tag === 'user' && e.qualifier) || e.tag === 'group') ? effective(e.perms, mask) : e.perms;
      h += '<tr data-idx="' + idx + '"><td>' + entryLabel(e) + '</td><td>' + entryName(e) + '</td>';
      for (let i = 0; i < 3; i++) h += '<td class="c"><input type="checkbox" data-bit="' + i + '"' + (e.perms[i] !== '-' ? ' checked' : '') + '></td>';
      h += '<td class="c"><code' + (eff !== e.perms ? ' class="aclm-warn" title="Limited by the mask"' : '') + '>' + esc(eff) + '</code></td>';
      h += '<td class="c">' + (e.qualifier ? '<a href="#" class="aclm-del" title="Remove entry"><i class="fa fa-trash"></i></a>' : '') + '</td></tr>';
    });
    if (extended) h += '<tr class="aclm-muted"><td>Mask</td><td><small>calculated automatically</small></td><td class="c" colspan="3"><code>' + mask + '</code></td><td></td><td></td></tr>';
    h += '</tbody></table>';
    return h;
  }

  function addRow(kind) {
    return '<div class="aclm-add" data-kind="' + kind + '">' +
      '<select class="aclm-add-type"><option value="user">User</option><option value="group">Group</option></select> ' +
      '<select class="aclm-add-name">' + nameOptions(userList(), '') + '</select> ' +
      '<label><input type="checkbox" class="aclm-add-r" checked> R</label> ' +
      '<label><input type="checkbox" class="aclm-add-w"> W</label> ' +
      '<label><input type="checkbox" class="aclm-add-x" checked> X</label> ' +
      (kind === 'access' ? '<label title="Also add to the default ACL so new files and folders inherit it"><input type="checkbox" class="aclm-add-def" checked> inherit</label> ' : '') +
      '<button type="button" class="aclm-add-btn"><i class="fa fa-plus"></i> Add</button></div>';
  }

  function renderEditor() {
    const d = S.data, e = S.edit;
    let h = '<div class="aclm-head"><h3><i class="fa fa-folder-open"></i> ' + esc(d.path) + '</h3>';
    if (S.ruleId) h += '<span class="aclm-badge">Editing rule: ' + esc(e.ruleName) + '</span>';
    h += '</div>';

    h += '<div class="aclm-targets">Stored on: ' + d.targets.map((t) =>
      '<span class="aclm-chip' + (t.same ? '' : ' warn') + '" title="' + esc(t.path) + '">' + esc(t.branch) + (t.same ? '' : ' <i class="fa fa-exclamation-triangle"></i>') + '</span>').join(' ') + '</div>';
    if (!d.consistent) {
      h += '<p class="aclm-warnbox"><i class="fa fa-exclamation-triangle"></i> The ACLs differ between disks/pools. The view shows <b>' + esc(d.targets[0].branch) +
        '</b>. Click <i>Apply</i> to write the shown ACL to all locations.</p>';
    }

    if (!d.exclusive) {
      h += '<div class="aclm-warnbox"><i class="fa fa-exclamation-triangle"></i> <b>ACLs are not enforced for this share over SMB/NFS.</b> ' +
        'The share <b>' + esc(d.share) + '</b> is served by shfs (<code>/mnt/user</code>, FUSE), which only checks the normal owner/group/other bits. ' +
        'ACLs only take effect on the disk paths (e.g. <code>' + esc(d.targets[0].path) + '</code>).<br>' +
        'Fix: make it an <b>exclusive share</b> &ndash; Settings &rarr; Global Share Settings &rarr; <i>Permit exclusive shares: Yes</i>, ' +
        'and set the share to a single pool as primary storage with no secondary storage (all data must be on that pool). Then restart the array.</div>';
    }
    h += '<div class="aclm-own"><label>Owner <select id="aclm-owner">' + nameOptions(userList(), e.owner) + '</select></label> ' +
      '<label>Group <select id="aclm-group">' + nameOptions(groupList(), e.group) + '</select></label></div>';

    h += '<h4>Access permissions</h4>' + aclTable('access') + addRow('access');

    const hasDef = e.default.length > 0;
    h += '<h4><label><input type="checkbox" id="aclm-def-on"' + (hasDef ? ' checked' : '') + '> Default permissions (inherited by new files and folders)</label></h4>';
    if (hasDef) {
      h += aclTable('default') + addRow('default') +
        '<p><button type="button" id="aclm-copydef"><i class="fa fa-copy"></i> Copy access permissions to default</button></p>';
    } else {
      h += '<p class="aclm-muted">Without default permissions, new files get the standard Unraid/Samba permissions.</p>';
    }

    h += '<div class="aclm-opts">' +
      '<label title="A user needs execute (enter) permission on every parent folder to reach this folder"><input type="checkbox" id="aclm-trav"' + (e.traverse ? ' checked' : '') +
      '> Let the named users/groups pass through the parent folders (adds <code>x</code> on parents &ndash; they can enter, but not list them)</label><br>' +
      '<label><input type="checkbox" id="aclm-rec"' + (e.recursive ? ' checked' : '') + '> Apply to all sub-folders and files (recursive)</label>' +
      '<div class="aclm-recopts"' + (e.recursive ? '' : ' hidden') + '>' +
      '<label>Mode <select id="aclm-mode">' +
      '<option value="replace"' + (e.mode === 'replace' ? ' selected' : '') + '>Replace &ndash; every item gets exactly these permissions</option>' +
      '<option value="merge"' + (e.mode === 'merge' ? ' selected' : '') + '>Merge &ndash; only add/change/remove the entries you edited</option></select></label>' +
      '<label><input type="checkbox" id="aclm-bk"' + (e.backup ? ' checked' : '') + '> Create backup before applying</label>' +
      '<p class="aclm-muted">Files only get &quot;execute&quot; if they already were executable (<code>X</code>).</p></div></div>';

    h += '<div class="aclm-actions">' +
      '<button type="button" id="aclm-apply"><i class="fa fa-check"></i> Apply</button>' +
      '<button type="button" id="aclm-saverule"><i class="fa fa-save"></i> ' + (S.ruleId ? 'Update rule' : 'Save as rule') + '</button>' +
      '<button type="button" id="aclm-reload"><i class="fa fa-refresh"></i> Reload</button>' +
      '<button type="button" id="aclm-backup"><i class="fa fa-archive"></i> Backup</button>' +
      '<button type="button" id="aclm-strip" class="aclm-danger"><i class="fa fa-eraser"></i> Remove all ACLs</button></div>';

    h += '<div class="aclm-check"><h4>Test access</h4><p class="aclm-muted">Lists, enters and writes a temporary file in this folder as the selected user &ndash; via the share (/mnt/user) and directly on each disk/pool.</p>' +
      '<select id="aclm-check-user">' + nameOptions(userList().filter((u) => u.name !== 'root'), '') + '</select> ' +
      '<button type="button" id="aclm-check-btn">Test</button><div id="aclm-check-res"></div></div>';

    $('#aclm-editor').html(h);
  }

  function readOpFromEditor() {
    const e = S.edit;
    const op = { path: S.data.path, mode: e.recursive ? e.mode : 'replace', recursive: e.recursive, traverse: e.traverse,
      access: e.access.filter((x) => x.tag !== 'mask'), default: e.default.filter((x) => x.tag !== 'mask'),
      owner: e.owner !== S.data.acl.owner ? e.owner : '', group: e.group !== S.data.acl.group ? e.group : '', remove: [] };
    if (op.mode === 'merge') {
      // only send entries that changed, plus removals
      const key = (x) => x.tag + ':' + x.qualifier;
      const diff = (cur, orig, isDef) => {
        const o = {}; orig.forEach((x) => { o[key(x)] = x.perms; });
        const c = {}; cur.forEach((x) => { c[key(x)] = true; });
        orig.forEach((x) => { if (x.qualifier && !c[key(x)]) op.remove.push({ tag: x.tag, qualifier: x.qualifier, default: isDef }); });
        return cur.filter((x) => x.tag !== 'mask' && o[key(x)] !== x.perms);
      };
      op.access = diff(op.access, S.data.acl.access, false);
      op.default = diff(op.default, S.data.acl.default, true);
    }
    // a rule should always pin owner/group if they were set explicitly
    return op;
  }

  function apply() {
    const op = readOpFromEditor();
    const go = () => api('apply', { op, backup: S.edit.recursive && S.edit.backup }).then((r) => {
      if (r.job) { startJobWatch(r.job); notify('Recursive job started'); return; }
      S.data = r.data;
      const errs = r.result.log.filter((l) => l.rc !== 0);
      if (errs.length) notify(errs.map((l) => l.output).join('\n'), 'err'); else notify('Permissions applied');
      openPath(op.path);
    }).catch(fail);
    if (op.recursive) {
      confirmBox('Apply recursively?', 'This changes the permissions of ' + op.path + ' and everything below it on ' + S.data.targets.length +
        ' disk(s)/pool(s). Mode: ' + op.mode + '.').then((ok) => ok && go());
    } else go();
  }

  function saveRule() {
    const name = window.prompt('Rule name', S.edit.ruleName || S.data.path);
    if (name === null) return;
    const op = readOpFromEditor();
    if (op.mode === 'replace') { op.owner = S.edit.owner; op.group = S.edit.group; }
    api('rule_save', { id: S.ruleId || '', name, op, enabled: true }).then((r) => {
      S.ruleId = r.rule.id; S.edit.ruleName = r.rule.name;
      notify('Rule saved'); renderEditor();
    }).catch(fail);
  }

  function bindEditor() {
    const $ed = $('#aclm-editor');
    $ed.on('change', '.aclm-table input[data-bit]', function () {
      const kind = $(this).closest('table').data('kind');
      const idx = $(this).closest('tr').data('idx');
      const bit = +$(this).data('bit');
      const p = S.edit[kind][idx].perms.split('');
      p[bit] = this.checked ? 'rwx'[bit] : '-';
      S.edit[kind][idx].perms = p.join('');
      renderEditor();
    });
    $ed.on('click', '.aclm-del', function (ev) {
      ev.preventDefault();
      const kind = $(this).closest('table').data('kind');
      S.edit[kind].splice($(this).closest('tr').data('idx'), 1);
      renderEditor();
    });
    $ed.on('change', '.aclm-add-type', function () {
      $(this).siblings('.aclm-add-name').html(this.value === 'user' ? nameOptions(userList(), '') : nameOptions(groupList(), ''));
    });
    $ed.on('click', '.aclm-add-btn', function () {
      const $r = $(this).closest('.aclm-add');
      const kind = $r.data('kind');
      const tag = $r.find('.aclm-add-type').val();
      const name = $r.find('.aclm-add-name').val();
      if (!name) return;
      const perms = ($r.find('.aclm-add-r').prop('checked') ? 'r' : '-') + ($r.find('.aclm-add-w').prop('checked') ? 'w' : '-') + ($r.find('.aclm-add-x').prop('checked') ? 'x' : '-');
      const put = (list) => {
        const i = list.findIndex((x) => x.tag === tag && x.qualifier === name);
        i >= 0 ? (list[i].perms = perms) : list.push({ tag, qualifier: name, perms });
      };
      put(S.edit[kind]);
      if (kind === 'access' && $r.find('.aclm-add-def').prop('checked')) {
        if (!S.edit.default.length) S.edit.default = clone(S.edit.access.filter((x) => !x.qualifier && x.tag !== 'mask'));
        put(S.edit.default);
      }
      renderEditor();
    });
    $ed.on('change', '#aclm-def-on', function () {
      S.edit.default = this.checked ? clone(S.edit.access.filter((x) => x.tag !== 'mask')) : [];
      renderEditor();
    });
    $ed.on('click', '#aclm-copydef', () => { S.edit.default = clone(S.edit.access.filter((x) => x.tag !== 'mask')); renderEditor(); });
    $ed.on('change', '#aclm-owner', function () { S.edit.owner = this.value; renderEditor(); });
    $ed.on('change', '#aclm-group', function () { S.edit.group = this.value; renderEditor(); });
    $ed.on('change', '#aclm-rec', function () { S.edit.recursive = this.checked; $('.aclm-recopts').attr('hidden', !this.checked); });
    $ed.on('change', '#aclm-mode', function () { S.edit.mode = this.value; });
    $ed.on('change', '#aclm-trav', function () { S.edit.traverse = this.checked; });
    $ed.on('change', '#aclm-bk', function () { S.edit.backup = this.checked; });
    $ed.on('click', '#aclm-apply', apply);
    $ed.on('click', '#aclm-saverule', saveRule);
    $ed.on('click', '#aclm-reload', () => openPath(S.data.path));
    $ed.on('click', '#aclm-backup', () => api('backup', { path: S.data.path }).then((r) => { startJobWatch(r.job); notify('Backup started'); }).catch(fail));
    $ed.on('click', '#aclm-strip', () => {
      const rec = S.edit.recursive;
      confirmBox('Remove all ACLs?', 'All extended and default ACL entries of ' + S.data.path + (rec ? ' and everything below it' : '') +
        ' will be removed. Only the normal owner/group/other permissions remain.').then((ok) => {
        if (!ok) return;
        api('strip', { path: S.data.path, recursive: rec, backup: rec && S.edit.backup }).then((r) => {
          if (r.job) { startJobWatch(r.job); return; }
          notify('ACLs removed'); openPath(S.data.path);
        }).catch(fail);
      });
    });
    $ed.on('click', '#aclm-check-btn', () => {
      const user = $('#aclm-check-user').val();
      $('#aclm-check-res').html('<i class="fa fa-spinner fa-spin"></i>');
      api('check', { path: S.data.path, user }).then((r) => {
        const c = r.check;
        const row = (res, k, label) => '<li class="' + (res[k].ok ? 'aclm-ok' : 'aclm-err') + '"><i class="fa fa-' + (res[k].ok ? 'check' : 'times') + '"></i> ' +
          label + (res[k].msg ? ' <small>' + esc(res[k].msg) + '</small>' : '') + '</li>';
        const sig = (res) => ['list', 'enter', 'write'].map((k) => res[k].ok).join();
        let h = '<p><code>' + esc(c.id) + '</code></p><div class="aclm-checkruns">';
        c.runs.forEach((run, i) => {
          h += '<div><b>' + (i === 0 ? 'Via share' : 'On disk') + '</b> <code>' + esc(run.path) + '</code><ul class="aclm-checklist">' +
            row(run.results, 'list', 'List contents') + row(run.results, 'enter', 'Enter folder') + row(run.results, 'write', 'Create files') + '</ul>' +
            (run.blocked_by ? '<p class="aclm-err"><i class="fa fa-ban"></i> Blocked by parent folder <code>' + esc(run.blocked_by) + '</code> &ndash; the user needs <b>Execute / Enter</b> there.</p>' : '') + '</div>';
        });
        h += '</div>';
        if (c.runs.length > 1 && c.runs.slice(1).some((run) => sig(run.results) !== sig(c.runs[0].results))) {
          h += '<p class="aclm-warnbox"><i class="fa fa-exclamation-triangle"></i> Access via <code>/mnt/user</code> differs from the disk. ' +
            'shfs ignores ACLs &ndash; SMB/NFS clients get the result shown under &quot;Via share&quot;.' + (c.exclusive ? '' : ' Make this an exclusive share to enforce ACLs.') + '</p>';
        }
        $('#aclm-check-res').html(h);
      }).catch((e) => { $('#aclm-check-res').empty(); fail(e); });
    });
  }

  /* -------------------------------------------------------------- rules */

  function loadRules() {
    api('rules').then((r) => renderRules(r.rules)).catch(fail);
  }

  function opSummary(op) {
    const ent = (l, d) => l.filter((e) => e.qualifier).map((e) => (d ? 'd:' : '') + (e.tag === 'user' ? 'u:' : 'g:') + e.qualifier + ':' + e.perms);
    const parts = ent(op.access, false).concat(ent(op.default, true));
    op.remove.forEach((x) => parts.push('−' + (x.default ? 'd:' : '') + x.tag[0] + ':' + x.qualifier));
    if (op.owner || op.group) parts.unshift('owner ' + (op.owner || '') + ':' + (op.group || ''));
    return parts.join(', ') || '(base permissions only)';
  }

  function renderRules(rules) {
    if (!rules.length) { $('#aclm-rules').html('<p class="aclm-muted">No rules yet. Use &quot;Save as rule&quot; in the Permissions tab.</p>'); return; }
    let h = '<table class="aclm-table"><thead><tr><th>On</th><th>Name</th><th>Path</th><th>Mode</th><th>Entries</th><th></th></tr></thead><tbody>';
    rules.forEach((r) => {
      h += '<tr data-id="' + esc(r.id) + '"><td><input type="checkbox" class="aclm-rule-on"' + (r.enabled ? ' checked' : '') + '></td>' +
        '<td>' + esc(r.name) + '</td><td><code>' + esc(r.op.path) + '</code></td>' +
        '<td>' + esc(r.op.mode) + (r.op.recursive ? ', recursive' : '') + '</td><td><small>' + esc(opSummary(r.op)) + '</small></td>' +
        '<td class="aclm-nowrap"><a href="#" class="aclm-rule-edit" title="Edit"><i class="fa fa-pencil"></i></a> ' +
        '<a href="#" class="aclm-rule-run" title="Apply now"><i class="fa fa-play"></i></a> ' +
        '<a href="#" class="aclm-rule-del" title="Delete"><i class="fa fa-trash"></i></a></td></tr>';
    });
    $('#aclm-rules').html(h + '</tbody></table>').data('rules', rules);
  }

  function bindRules() {
    const $r = $('#aclm-rules');
    const rule = (el) => ($r.data('rules') || []).find((x) => x.id === $(el).closest('tr').data('id'));
    $r.on('change', '.aclm-rule-on', function () { api('rule_toggle', { id: rule(this).id, enabled: this.checked }).then((x) => renderRules(x.rules)).catch(fail); });
    $r.on('click', '.aclm-rule-edit', function (ev) { ev.preventDefault(); const x = rule(this); showTab('perm'); openPath(x.op.path, x); });
    $r.on('click', '.aclm-rule-run', function (ev) {
      ev.preventDefault();
      const x = rule(this);
      confirmBox('Apply rule?', 'Apply "' + x.name + '" to ' + x.op.path + (x.op.recursive ? ' (recursive)' : '') + ' now?').then((ok) => ok &&
        api('rules_apply', { ids: [x.id] }).then((j) => startJobWatch(j.job)).catch(fail));
    });
    $r.on('click', '.aclm-rule-del', function (ev) {
      ev.preventDefault();
      const x = rule(this);
      confirmBox('Delete rule?', 'Delete "' + x.name + '"? The permissions on disk are not changed.').then((ok) => ok &&
        api('rule_delete', { id: x.id }).then((j) => renderRules(j.rules)).catch(fail));
    });
    $('#aclm-rules-apply').on('click', () => confirmBox('Apply all enabled rules?', 'All enabled rules will be applied now.').then((ok) => ok &&
      api('rules_apply').then((j) => startJobWatch(j.job)).catch(fail)));
  }

  /* ------------------------------------------------------------- groups */

  function loadGroups() {
    api('groups').then((r) => { S.users = r.users; S.groups = r.groups; renderGroups(r.managed); }).catch(fail);
  }

  function renderGroups(managed) {
    const users = S.users.filter((u) => !u.system);
    if (!managed.length) { $('#aclm-groups').html('<p class="aclm-muted">No groups managed by ACL Manager yet.</p>'); return; }
    let h = '<table class="aclm-table"><thead><tr><th>Group</th><th>GID</th><th>Members</th><th></th></tr></thead><tbody>';
    managed.forEach((g) => {
      h += '<tr data-name="' + esc(g.name) + '"><td><b>' + esc(g.name) + '</b></td><td>' + g.gid + '</td><td class="aclm-members">' +
        users.map((u) => '<label><input type="checkbox" value="' + esc(u.name) + '"' + (g.members.indexOf(u.name) >= 0 ? ' checked' : '') + '> ' + esc(u.name) + '</label>').join(' ') +
        (users.length ? '' : '<span class="aclm-muted">No users defined</span>') +
        '</td><td class="aclm-nowrap"><button type="button" class="aclm-grp-save">Save</button> <a href="#" class="aclm-grp-del" title="Delete group"><i class="fa fa-trash"></i></a></td></tr>';
    });
    $('#aclm-groups').html(h + '</tbody></table>');
  }

  function bindGroups() {
    $('#aclm-groups').on('click', '.aclm-grp-save', function () {
      const $tr = $(this).closest('tr');
      const members = $tr.find('input:checked').map(function () { return this.value; }).get();
      api('group_save', { name: $tr.data('name'), members }).then((r) => {
        S.groups = r.groups; renderGroups(r.managed);
        notify(r.messages.length ? r.messages.join('\n') : 'Group saved');
      }).catch(fail);
    });
    $('#aclm-groups').on('click', '.aclm-grp-del', function (ev) {
      ev.preventDefault();
      const name = $(this).closest('tr').data('name');
      confirmBox('Delete group?', 'Delete group "' + name + '"? ACL entries that reference it will show its numeric GID afterwards.').then((ok) => ok &&
        api('group_delete', { name }).then((r) => { S.groups = r.groups; renderGroups(r.managed); }).catch(fail));
    });
    $('#aclm-newgroup').on('submit', function (ev) {
      ev.preventDefault();
      const name = this.name.value.trim();
      api('group_save', { name, members: [] }).then((r) => {
        this.reset(); S.groups = r.groups; renderGroups(r.managed);
        notify(r.messages.length ? r.messages.join('\n') : 'Group created');
      }).catch(fail);
    });
  }

  /* ------------------------------------------------------------ backups */

  function loadBackups() {
    api('backups').then((r) => {
      $('#aclm-bkdir').text(r.dir);
      if (!r.backups.length) { $('#aclm-backups').html('<p class="aclm-muted">No backups yet.</p>'); return; }
      let h = '<table class="aclm-table"><thead><tr><th>File</th><th>Created</th><th>Size</th><th></th></tr></thead><tbody>';
      r.backups.forEach((b) => {
        h += '<tr data-file="' + esc(b.file) + '"><td><code>' + esc(b.file) + '</code>' + (b.auto ? ' <span class="aclm-chip">auto</span>' : '') + '</td>' +
          '<td>' + fmtTime(b.time) + '</td><td>' + fmtSize(b.size) + '</td><td class="aclm-nowrap">' +
          '<a href="' + URL + '?action=download&file=' + encodeURIComponent(b.file) + '" title="Download"><i class="fa fa-download"></i></a> ' +
          '<a href="#" class="aclm-bk-restore" title="Restore"><i class="fa fa-undo"></i></a> ' +
          '<a href="#" class="aclm-bk-del" title="Delete"><i class="fa fa-trash"></i></a></td></tr>';
      });
      $('#aclm-backups').html(h + '</tbody></table>');
    }).catch(fail);
  }

  function bindBackups() {
    $('#aclm-backups').on('click', '.aclm-bk-restore', function (ev) {
      ev.preventDefault();
      const file = $(this).closest('tr').data('file');
      confirmBox('Restore backup?', 'The ACLs, owners and groups stored in ' + file + ' will be written back. Items created after the backup are not changed.').then((ok) => ok &&
        api('restore', { file }).then((r) => startJobWatch(r.job)).catch(fail));
    });
    $('#aclm-backups').on('click', '.aclm-bk-del', function (ev) {
      ev.preventDefault();
      const file = $(this).closest('tr').data('file');
      confirmBox('Delete backup?', file).then((ok) => ok && api('backup_delete', { file }).then(loadBackups).catch(fail));
    });
  }

  /* --------------------------------------------------------------- jobs */

  const stateLabel = { queued: 'queued', running: 'running', finished: 'finished', finished_with_errors: 'finished with errors', failed: 'failed', aborted: 'aborted' };

  function startJobWatch(id) {
    S.jobId = id;
    clearTimeout(S.jobTimer);
    pollJob();
  }

  function pollJob() {
    if (!S.jobId) return;
    api('job', { id: S.jobId }).then((r) => {
      const st = r.status;
      const running = st.state === 'running' || st.state === 'queued';
      const pct = st.total ? Math.round(((st.step - (running ? 1 : 0)) / st.total) * 100) : 0;
      $('#aclm-job').removeAttr('hidden').html(
        '<div class="aclm-jobhead"><b>' + esc(st.title) + '</b> &ndash; ' + esc(stateLabel[st.state] || st.state) +
        (running ? ' <i class="fa fa-spinner fa-spin"></i>' : '') + ' <span class="aclm-muted">step ' + st.step + '/' + st.total +
        (st.errors ? ', ' + st.errors + ' error(s)' : '') + '</span>' +
        (!running ? ' <a href="#" class="aclm-job-close" title="Close"><i class="fa fa-times"></i></a>' : '') + '</div>' +
        '<div class="aclm-progress"><div style="width:' + pct + '%"></div></div>' +
        (st.current ? '<div class="aclm-muted"><small>' + esc(st.current) + '</small></div>' : '') +
        '<details' + (st.errors ? ' open' : '') + '><summary>Log</summary><pre class="aclm-log">' + esc(r.log) + '</pre></details>');
      if (running) S.jobTimer = setTimeout(pollJob, 1500);
      else {
        notify(st.title + ': ' + (stateLabel[st.state] || st.state), st.errors || st.state === 'failed' ? 'err' : 'ok');
        if (S.data) openPath(S.data.path);
        if (!$('section[data-panel="backups"]').attr('hidden')) loadBackups();
      }
    }).catch((e) => { fail(e); });
  }

  function loadJobs() {
    api('jobs').then((r) => {
      if (!r.jobs.length) { $('#aclm-jobs').html('<p class="aclm-muted">No jobs since the last reboot.</p>'); return; }
      let h = '<table class="aclm-table"><thead><tr><th>Started</th><th>Job</th><th>State</th><th>Steps</th><th></th></tr></thead><tbody>';
      r.jobs.forEach((j) => {
        h += '<tr><td>' + fmtTime(j.started) + '</td><td>' + esc(j.title) + '</td><td>' + esc(stateLabel[j.state] || j.state) + (j.errors ? ' (' + j.errors + ' errors)' : '') +
          '</td><td>' + j.step + '/' + j.total + '</td><td><a href="#" class="aclm-job-show" data-id="' + esc(j.id) + '">Show log</a></td></tr>';
      });
      $('#aclm-jobs').html(h + '</tbody></table>');
    }).catch(fail);
  }

  /* ----------------------------------------------------------- settings */

  function loadStatus() {
    api('status').then((r) => {
      const s = r.status;
      let h = '<ul class="aclm-checklist">';
      Object.keys(s.tools).forEach((t) => {
        const need = t === 'getfacl' || t === 'setfacl';
        h += '<li class="' + (s.tools[t] ? 'aclm-ok' : need ? 'aclm-err' : 'aclm-muted') + '"><i class="fa fa-' + (s.tools[t] ? 'check' : 'times') + '"></i> ' + esc(t) + '</li>';
      });
      h += '<li class="' + (s.array_started ? 'aclm-ok' : 'aclm-err') + '"><i class="fa fa-' + (s.array_started ? 'check' : 'times') + '"></i> user shares (/mnt/user) mounted</li></ul>';
      h += '<table class="aclm-table"><thead><tr><th>Disk / pool</th><th>Filesystem</th><th>POSIX ACL</th><th>Hint</th></tr></thead><tbody>';
      s.branches.forEach((b) => {
        h += '<tr><td>' + esc(b.name) + '</td><td>' + esc(b.fs) + (b.acltype ? ' <small>(acltype=' + esc(b.acltype) + ')</small>' : '') + '</td>' +
          '<td class="' + (b.acl ? 'aclm-ok' : 'aclm-err') + '"><i class="fa fa-' + (b.acl ? 'check' : 'times') + '"></i></td>' +
          '<td>' + (b.hint ? '<code>' + esc(b.hint) + '</code>' : '') + '</td></tr>';
      });
      if (!s.branches.length) h += '<tr><td colspan="4" class="aclm-muted">No disks or pools mounted.</td></tr>';
      $('#aclm-status').html(h + '</tbody></table>');
      fillSettings(r.cfg);
    }).catch(fail);
  }

  function fillSettings(cfg) {
    S.cfg = cfg;
    const f = document.getElementById('aclm-settings');
    Object.keys(cfg).forEach((k) => { if (f.elements[k]) f.elements[k].value = cfg[k]; });
  }

  function bindSettings() {
    $('#aclm-settings').on('submit', function (ev) {
      ev.preventDefault();
      const data = {};
      $(this).serializeArray().forEach((x) => { data[x.name] = x.value; });
      api('settings', data).then((r) => { fillSettings(r.cfg); notify('Settings saved'); if (S.data) renderEditor(); }).catch(fail);
    });
  }

  /* --------------------------------------------------------------- init */

  $(function () {
    $('#aclm .aclm-tabs').on('click', 'button', function () { showTab($(this).data('tab')); });
    $('#aclm-tree').on('click', '.tg', function () { toggleNode($(this).closest('li')); });
    $('#aclm-tree').on('click', '.nm', function (ev) {
      const $li = $(this).closest('li');
      if (ev.ctrlKey || ev.metaKey) { setSel($li, !S.sel.has($li.data('path'))); S.lastCk = $li; updateSelBar(); return; }
      openPath($li.data('path'));
    });
    $('#aclm-pathform').on('submit', (ev) => { ev.preventDefault(); openPath($('#aclm-path').val().trim().replace(/\/+$/, '')); });
    $('#aclm').on('click', '.aclm-job-close', (ev) => { ev.preventDefault(); S.jobId = null; $('#aclm-job').attr('hidden', true); });
    $('#aclm-jobs').on('click', '.aclm-job-show', function (ev) { ev.preventDefault(); startJobWatch($(this).data('id')); });
    bindEditor(); bindBulk(); bindTreeSelection(); bindRules(); bindGroups(); bindBackups(); bindSettings();

    api('init').then((r) => {
      S.users = r.users; S.groups = r.groups; S.cfg = r.cfg;
      renderShares(r.shares);
      if (r.job) startJobWatch(r.job);
      let tab = 'perm';
      try { tab = localStorage.getItem('aclm-tab') || 'perm'; } catch (e) { /* ignore */ }
      showTab(tab);
    }).catch(fail);
  });
})(jQuery);
