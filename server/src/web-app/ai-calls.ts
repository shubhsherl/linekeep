/**
 * AI calls view: the AI agent's calls for the signed-in employee's own customers (a manager: also their active
 * reports'), with filters, cursor paging, transcript and recording playback. Read-only: there is no way to place a
 * call, edit an agent, or copy a recording to storage from here (those stay admin-only).
 */
export const aiCallsClient = String.raw`
views['ai-calls'] = (() => {
  const STATUSES = ['queued', 'in_progress', 'completed', 'failed', 'no_answer', 'busy', 'other'];
  const STATUS_NAMES = { queued: 'Waiting for the agent', in_progress: 'In progress', completed: 'Completed', failed: 'Failed', no_answer: 'No answer', busy: 'Busy', other: 'Other' };
  const COLUMNS = ['Time', 'Customer', 'Agent', 'Outcome', 'Status', 'Duration', 'Details'];
  const FILTER_KEYS = ['status', 'from', 'to', 'employee'];
  const PAGE_SIZE = 25;
  const STALE_MS = 60000;

  const ui = {};
  let mounted = false;
  let filters = emptyFilters();
  let items = [];
  let seen = new Set();
  let nextCursor = null;
  let loadedAt = 0;
  let loading = false;
  let version = 0;
  let controller = null;
  let retryAction = null;
  let detailRow = null;
  let detailButton = null;
  let detailOpenId = '';
  let detailVersion = 0;
  let detailController = null;

  function reset() {
    mounted = false;
    for (const key of Object.keys(ui)) delete ui[key];
    filters = emptyFilters();
    items = [];
    seen = new Set();
    nextCursor = null;
    loadedAt = 0;
    loading = false;
    version = 0;
    controller = null;
    retryAction = null;
    detailRow = null;
    detailButton = null;
    detailOpenId = '';
    detailVersion++;
    if (detailController) detailController.abort();
    detailController = null;
  }
  lifecycle.signedOut.push(reset);

  function emptyFilters() { return { status: '', from: '', to: '', employee: '' }; }

  // The manager and the active reports: who the Employee filter can name. Empty for everyone else.
  function memberIds() { return scopeMembers(session.employee).map((member) => member.id); }
  function fillEmployeeOptions() {
    ui.employee.replaceChildren(new Option('Everyone in this view', ''));
    for (const member of scopeMembers(session.employee)) ui.employee.append(new Option(member.self ? member.name + ' (you)' : member.name, member.id));
  }
  function parseFilters(query) {
    const result = emptyFilters();
    if (STATUSES.includes(query.status)) result.status = query.status;
    if (/^\d{4}-\d{2}-\d{2}$/.test(query.from || '')) result.from = query.from;
    if (/^\d{4}-\d{2}-\d{2}$/.test(query.to || '')) result.to = query.to;
    if (result.from && result.to && result.from > result.to) result.to = '';
    if (isManager(session.employee) && memberIds().includes(query.employee)) result.employee = query.employee;
    return result;
  }
  function writeHash() {
    const params = new URLSearchParams();
    if (filters.status) params.set('status', filters.status);
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    if (filters.employee) params.set('employee', filters.employee);
    const text = params.toString();
    setHash('ai-calls' + (text ? '?' + text : ''));
  }
  function syncForm() {
    if (ui.employee) fillEmployeeOptions();
    ui.statusSelect.value = filters.status;
    ui.from.value = filters.from;
    ui.to.value = filters.to;
    if (ui.employee) ui.employee.value = filters.employee;
  }

  // ---- Response reading ----
  function readCall(raw, detailed) {
    if (!raw || typeof raw.id !== 'string' || typeof raw.requestedAt !== 'string') {
      throw new Error('An AI call could not be read. Please refresh.');
    }
    const customer = raw.customer && typeof raw.customer.id === 'string' && typeof raw.customer.name === 'string' ? raw.customer : null;
    const call = {
      id: raw.id,
      agentName: typeof raw.agentName === 'string' && raw.agentName ? raw.agentName : 'AI agent',
      customer,
      direction: raw.direction === 'received' ? 'received' : 'placed',
      status: STATUSES.includes(raw.status) ? raw.status : 'other',
      requestedAt: raw.requestedAt,
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
      durationSeconds: typeof raw.durationSeconds === 'number' && raw.durationSeconds > 0 ? Math.floor(raw.durationSeconds) : 0,
      summary: typeof raw.summary === 'string' ? raw.summary : '',
      outcome: typeof raw.outcome === 'string' ? raw.outcome : '',
      language: typeof raw.language === 'string' ? raw.language : '',
      hasTranscript: raw.hasTranscript === true,
      hasRecording: raw.hasRecording === true,
      recordingStored: Boolean(raw.recording && raw.recording.stored),
      interested: raw.interested === true ? true : raw.interested === false ? false : null,
      transcript: null
    };
    if (detailed) call.transcript = typeof raw.transcript === 'string' ? raw.transcript : null;
    return call;
  }
  function readPage(raw) {
    if (!raw || !Array.isArray(raw.items)) throw new Error('The server returned an unreadable call list. Please refresh.');
    return { items: raw.items.map((item) => readCall(item, false)), nextCursor: typeof raw.nextCursor === 'string' && raw.nextCursor ? raw.nextCursor : null };
  }
  async function loadDetail(id, signal) {
    const data = await api('/voice/calls/' + encodeURIComponent(id), { signal });
    if (!data || !data.call) throw new Error('The server returned an unreadable call. Please refresh.');
    return readCall(data.call, true);
  }

  // ---- Transcript ----
  function parseTranscript(text) {
    const turns = [];
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const match = /^([A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F .'_-]{0,27}):\s*(.*)$/.exec(line);
      if (match) turns.push({ speaker: match[1].trim(), text: match[2] });
      else if (turns.length) turns[turns.length - 1].text += '\n' + line;
      else turns.push({ speaker: '', text: line });
    }
    return turns;
  }
  function buildTranscript(call) {
    const section = element('div', undefined, 'aic-section');
    section.append(element('h4', 'Transcript'));
    if (!call.hasTranscript) {
      section.append(element('p', 'No transcript came back with this call.', 'hint'));
      return section;
    }
    if (typeof call.transcript !== 'string') {
      section.append(element('p', 'The transcript could not be read.', 'hint'));
      return section;
    }
    section.append(element('p', 'Transcripts can contain personal information.', 'hint'));
    const chat = element('div', undefined, 'aic-chat');
    chat.setAttribute('role', 'log');
    chat.setAttribute('aria-label', 'Call transcript');
    for (const turn of parseTranscript(call.transcript)) {
      const bot = /^(bot|ai|agent|assistant|linekeep|system)$/i.test(turn.speaker);
      const bubble = element('div', undefined, 'aic-bubble ' + (bot ? 'aic-turn-bot' : 'aic-turn-customer'));
      if (turn.speaker) bubble.append(element('span', turn.speaker, 'aic-speaker'));
      bubble.append(element('p', turn.text));
      chat.append(bubble);
    }
    section.append(chat);
    return section;
  }

  // ---- Recording ----
  function buildRecording(call) {
    const section = element('div', undefined, 'aic-section');
    section.append(element('h4', 'Recording'));
    if (!call.hasRecording) {
      section.append(element('p', 'No recording came back with this call.', 'hint'));
      return section;
    }
    if (call.recordingStored) {
      const audio = element('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.setAttribute('controlsList', 'nodownload noplaybackrate');
      audio.setAttribute('aria-label', 'Call recording');
      audio.src = '/v1/web/voice/calls/' + encodeURIComponent(call.id) + '/recording';
      section.append(audio, element('p', "A copy kept in Linekeep's private storage.", 'hint'));
      return section;
    }
    const status = element('p', undefined, 'hint');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const holder = element('div');
    const play = element('button', 'Play recording', 'secondary');
    play.type = 'button';
    play.addEventListener('click', async () => {
      play.disabled = true;
      status.textContent = 'Getting the recording…';
      try {
        const data = await api('/voice/calls/' + encodeURIComponent(call.id) + '/recording');
        if (!data || typeof data.url !== 'string') throw new Error('The server returned an unreadable recording link.');
        const audio = element('audio');
        audio.controls = true;
        audio.preload = 'none';
        audio.setAttribute('aria-label', 'Call recording');
        audio.src = data.url;
        holder.replaceChildren(audio);
        status.textContent = '';
        audio.play().catch(() => undefined);
      } catch (error) {
        status.textContent = error && error.status === 404 ? 'This recording is no longer available.' : errorMessage(error);
      } finally {
        play.disabled = false;
      }
    });
    section.append(play, holder, status);
    return section;
  }

  // ---- Detail row ----
  function factRow(dl, label, value) {
    if (!value) return;
    dl.append(element('dt', label), element('dd', value));
  }
  function buildDetail(call) {
    const wrap = element('div', undefined, 'panel aic-detail-panel');
    wrap.setAttribute('role', 'group');
    const dl = element('dl', undefined, 'aic-facts');
    factRow(dl, 'Agent', call.agentName);
    factRow(dl, 'Direction', call.direction === 'received' ? 'Received from the customer' : 'Placed to the customer');
    factRow(dl, 'Status', STATUS_NAMES[call.status] || 'Other');
    factRow(dl, 'Duration', call.durationSeconds ? durationText(call.durationSeconds) : '');
    factRow(dl, 'Language', call.language);
    factRow(dl, 'Outcome', call.outcome);
    if (call.interested !== null) factRow(dl, 'Interested', call.interested ? 'Yes' : 'No');
    factRow(dl, 'Summary', call.summary);
    wrap.append(dl, buildRecording(call), buildTranscript(call));
    return wrap;
  }
  function closeDetail() {
    detailVersion++;
    if (detailController) detailController.abort();
    detailController = null;
    detailOpenId = '';
    if (detailButton) detailButton.setAttribute('aria-expanded', 'false');
    detailButton = null;
    if (detailRow) detailRow.remove();
    detailRow = null;
  }
  async function openDetail(call, row, button) {
    if (detailOpenId === call.id) { closeDetail(); return; }
    closeDetail();
    detailOpenId = call.id;
    detailButton = button;
    button.setAttribute('aria-expanded', 'true');
    const mine = ++detailVersion;
    detailController = new AbortController();
    detailRow = element('tr', undefined, 'aic-detail-row');
    const cell = element('td');
    cell.colSpan = COLUMNS.length;
    const status = element('p', 'Loading…', 'hint');
    status.setAttribute('role', 'status');
    cell.append(status);
    detailRow.append(cell);
    row.after(detailRow);
    detailRow.scrollIntoView({ block: 'nearest' });
    try {
      const detail = await loadDetail(call.id, detailController.signal);
      if (mine !== detailVersion) return;
      cell.replaceChildren(buildDetail(detail));
    } catch (error) {
      if (mine !== detailVersion || (error && error.name === 'AbortError') || (error && error.status === 401)) return;
      status.textContent = error && error.status === 404 ? 'This call is no longer available.' : errorMessage(error);
    }
  }

  // ---- Rows ----
  function bodyCell(row, label, className) {
    const cell = element('td', undefined, className);
    cell.dataset.label = label;
    row.append(cell);
    return cell;
  }
  function plainCell(row, label, text, className) {
    const cell = bodyCell(row, label, (className || '') + (text ? '' : ' aic-empty'));
    cell.textContent = text || '–';
    return cell;
  }
  function buildRow(call) {
    const row = element('tr', undefined, 'aic-row');
    plainCell(row, 'Time', dateText(call.startedAt || call.requestedAt), 'aic-time');
    const customerCell = bodyCell(row, 'Customer', 'aic-customer' + (call.customer ? '' : ' aic-empty'));
    if (call.customer) {
      const link = element('button', call.customer.name, 'aic-link');
      link.type = 'button';
      link.title = 'View customer';
      link.addEventListener('click', () => openCustomer(call.customer.id, link));
      customerCell.append(link);
    } else {
      customerCell.textContent = 'Unknown customer';
    }
    plainCell(row, 'Agent', call.agentName, 'aic-agent');
    plainCell(row, 'Outcome', call.outcome, 'aic-outcome');
    const statusCell = bodyCell(row, 'Status', 'aic-status-cell');
    statusCell.append(element('span', STATUS_NAMES[call.status] || 'Other', 'aic-badge aic-badge-' + call.status));
    plainCell(row, 'Duration', call.durationSeconds ? durationText(call.durationSeconds) : '', 'aic-num');
    const detailCell = bodyCell(row, 'Details', 'aic-details-cell');
    const button = element('button', 'Details', 'secondary aic-details-btn');
    button.type = 'button';
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-label', 'Call details, ' + (call.customer ? call.customer.name : 'Unknown customer') + ', ' + dateText(call.startedAt || call.requestedAt));
    button.addEventListener('click', () => openDetail(call, row, button));
    detailCell.append(button);
    return row;
  }

  // ---- Loading ----
  function setLoading(on, more) {
    loading = on;
    ui.results.setAttribute('aria-busy', on ? 'true' : 'false');
    ui.more.setAttribute('aria-disabled', on && more ? 'true' : 'false');
    ui.more.textContent = on && more ? 'Loading…' : 'Load more';
  }
  function showError(text, action) {
    retryAction = action || null;
    ui.errorText.textContent = text;
    ui.errorBox.hidden = !text;
  }
  function updateStatus() {
    if (!items.length) { ui.status.textContent = (filters.status || filters.from || filters.to || filters.employee) ? 'No AI calls match these filters.' : 'No AI calls yet.'; return; }
    ui.status.textContent = 'Showing ' + items.length.toLocaleString() + ' ' + plural(items.length, 'call', 'calls') + (nextCursor ? ' · more available' : ' · all loaded');
  }
  function renderEmpty() {
    const empty = !items.length;
    ui.empty.hidden = !empty;
    ui.tableWrap.hidden = empty;
    ui.emptyText.textContent = (filters.status || filters.from || filters.to || filters.employee)
      ? 'Try a wider date range, a different status, or clear the filters.'
      : "AI calls for your customers appear here once the agent has placed or received one.";
  }
  function cancelLoad() {
    version++;
    if (controller) controller.abort();
    controller = null;
    if (!loading) return;
    setLoading(false, false);
    ui.skeleton.hidden = true;
    loadedAt = 0;
  }
  async function loadPage(more) {
    if (more && (loading || !nextCursor)) return;
    const mine = ++version;
    if (controller) controller.abort();
    controller = new AbortController();
    const cursor = more ? nextCursor : null;
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (filters.employee) params.set('employeeId', filters.employee);
    else applyScope(params, session.scope, session.employee);
    if (filters.status) params.set('status', filters.status);
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    if (cursor) params.set('cursor', cursor);
    if (!more) {
      closeDetail();
      items = [];
      seen = new Set();
      nextCursor = null;
      loadedAt = 0;
      ui.body.replaceChildren();
      ui.empty.hidden = true;
      ui.tableWrap.hidden = true;
      ui.skeleton.hidden = false;
      ui.moreRow.hidden = true;
    }
    setLoading(true, more);
    showError('');
    ui.status.textContent = more ? 'Loading more AI calls…' : 'Loading AI calls…';
    try {
      const page = readPage(await api('/voice/calls?' + params.toString(), { signal: controller.signal }));
      if (mine !== version) return;
      if (page.nextCursor && page.nextCursor === cursor) throw new Error('AI call paging did not advance. Refresh to start again.');
      const fragment = document.createDocumentFragment();
      for (const call of page.items) {
        if (seen.has(call.id)) continue;
        seen.add(call.id);
        items.push(call);
        fragment.append(buildRow(call));
      }
      ui.body.append(fragment);
      nextCursor = page.nextCursor;
      loadedAt = Date.now();
      ui.skeleton.hidden = true;
      ui.moreRow.hidden = !nextCursor;
      renderEmpty();
      updateStatus();
    } catch (error) {
      if (mine !== version || (error && error.name === 'AbortError') || (error && error.status === 401)) return;
      ui.skeleton.hidden = true;
      ui.status.textContent = more ? 'More AI calls could not be loaded.' : 'AI calls could not be loaded.';
      ui.empty.hidden = true;
      ui.tableWrap.hidden = !items.length;
      ui.moreRow.hidden = !nextCursor;
      showError(errorMessage(error), () => loadPage(more));
    } finally {
      if (mine === version) setLoading(false, false);
    }
  }
  function applyFilters() {
    const next = emptyFilters();
    next.status = STATUSES.includes(ui.statusSelect.value) ? ui.statusSelect.value : '';
    next.from = ui.from.value || '';
    next.to = ui.to.value || '';
    if (next.from && next.to && next.from > next.to) next.to = '';
    if (ui.employee && isManager(session.employee) && memberIds().includes(ui.employee.value)) next.employee = ui.employee.value;
    filters = next;
    writeHash();
    loadPage(false);
  }
  function clearFilters() {
    filters = emptyFilters();
    syncForm();
    writeHash();
    loadPage(false);
  }

  // ---- DOM ----
  function buildForm() {
    const form = element('form', undefined, 'panel aic-form');
    form.noValidate = true;
    form.setAttribute('aria-label', 'Filter AI calls');
    form.addEventListener('submit', (event) => { event.preventDefault(); applyFilters(); });
    const grid = element('div', undefined, 'filter-grid aic-filters');
    const statusLabel = element('label', 'Status');
    ui.statusSelect = document.createElement('select');
    ui.statusSelect.append(new Option('All statuses', ''));
    for (const status of STATUSES) ui.statusSelect.append(new Option(STATUS_NAMES[status], status));
    statusLabel.append(ui.statusSelect);
    const fromLabel = element('label', 'From');
    ui.from = document.createElement('input');
    ui.from.type = 'date';
    fromLabel.append(ui.from);
    const toLabel = element('label', 'To');
    ui.to = document.createElement('input');
    ui.to.type = 'date';
    toLabel.append(ui.to);
    const actions = element('div', undefined, 'actions aic-filter-actions');
    const apply = element('button', 'Apply');
    apply.type = 'submit';
    const clear = element('button', 'Clear', 'secondary');
    clear.type = 'button';
    clear.addEventListener('click', clearFilters);
    actions.append(apply, clear);
    if (isManager(session.employee)) {
      const employeeLabel = element('label', 'Employee');
      ui.employee = document.createElement('select');
      employeeLabel.append(ui.employee);
      fillEmployeeOptions();
      grid.append(employeeLabel);
    }
    grid.append(statusLabel, fromLabel, toLabel, actions);
    form.append(grid);
    return form;
  }
  function buildList() {
    const toolbar = element('div', undefined, 'aic-toolbar');
    ui.status = element('p', undefined, 'aic-status');
    ui.status.setAttribute('role', 'status');
    ui.status.setAttribute('aria-live', 'polite');
    ui.status.setAttribute('aria-atomic', 'true');
    ui.refresh = element('button', 'Refresh', 'secondary');
    ui.refresh.type = 'button';
    ui.refresh.addEventListener('click', () => loadPage(false));
    toolbar.append(ui.status, ui.refresh);

    ui.errorBox = element('div', undefined, 'notice error aic-error');
    ui.errorBox.setAttribute('role', 'alert');
    ui.errorBox.hidden = true;
    ui.errorText = element('p', undefined, 'aic-error-text');
    const retry = element('button', 'Retry', 'secondary');
    retry.type = 'button';
    retry.addEventListener('click', () => { if (retryAction) retryAction(); });
    ui.errorBox.append(ui.errorText, retry);

    ui.skeleton = element('div', undefined, 'aic-skeleton');
    ui.skeleton.setAttribute('aria-hidden', 'true');
    ui.skeleton.hidden = true;
    for (let index = 0; index < 5; index++) ui.skeleton.append(element('div', undefined, 'aic-skel'));

    ui.empty = element('div', undefined, 'empty-state');
    ui.empty.hidden = true;
    ui.emptyText = element('p');
    ui.empty.append(element('h3', 'No AI calls to show'), ui.emptyText);

    ui.tableWrap = element('div', undefined, 'aic-table-wrap');
    ui.tableWrap.hidden = true;
    const table = element('table', undefined, 'aic-table');
    table.append(element('caption', isManager(session.employee) ? 'AI calls of you and your team, newest first' : "Your customers' AI calls, newest first", 'sr-only'));
    const headRow = element('tr');
    for (const label of COLUMNS) {
      const th = element('th', label);
      th.scope = 'col';
      headRow.append(th);
    }
    const head = element('thead');
    head.append(headRow);
    ui.body = element('tbody');
    table.append(head, ui.body);
    ui.tableWrap.append(table);

    ui.moreRow = element('div', undefined, 'aic-more');
    ui.moreRow.hidden = true;
    ui.more = element('button', 'Load more', 'secondary');
    ui.more.type = 'button';
    ui.more.addEventListener('click', () => {
      if (ui.more.getAttribute('aria-disabled') === 'true') return;
      loadPage(true);
    });
    ui.moreRow.append(ui.more);

    ui.results = element('section', undefined, 'aic-results');
    ui.results.setAttribute('aria-label', 'AI call results');
    ui.results.setAttribute('aria-busy', 'false');
    ui.results.append(toolbar, ui.errorBox, ui.skeleton, ui.empty, ui.tableWrap, ui.moreRow);
    return ui.results;
  }
  function mount(root) {
    if (mounted) return;
    mounted = true;
    root.classList.add('aic-root');
    const head = element('div', undefined, 'view-head');
    head.append(element('h1', 'AI calls'));
    root.append(head, buildForm(), buildList());
  }
  function show(params) {
    if (!mounted) return;
    const source = (params && params.query) || {};
    let changed = false;
    if (FILTER_KEYS.some((key) => typeof source[key] === 'string')) {
      const parsed = parseFilters(source);
      if (JSON.stringify(parsed) !== JSON.stringify(filters)) { filters = parsed; changed = true; }
      syncForm();
    }
    writeHash();
    if (changed || !loadedAt || Date.now() - loadedAt > STALE_MS) loadPage(false);
  }
  function hide() {
    closeDetail();
    cancelLoad();
  }
  // The header scope switch (or the team) changed: the list restarts, right away when this view is on screen.
  lifecycle.scopeChanged.push(() => {
    if (!mounted) return;
    const valid = new Set(memberIds());
    if (filters.employee && !valid.has(filters.employee)) filters.employee = '';
    loadedAt = 0;
    if (activeView === 'ai-calls') { syncForm(); writeHash(); loadPage(false); }
  });
  return { mount, show, hide };
})();
`;

export const aiCallsStyles = `
.aic-root { display: grid; gap: 12px; min-width: 0; }
.aic-root > * { min-width: 0; }
.aic-filters { grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); }
.aic-filter-actions { align-self: end; }
.aic-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
.aic-status { margin: 0; min-height: 18px; color: var(--muted); font-size: 12px; }
.aic-error { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
.aic-error-text { margin: 0; overflow-wrap: anywhere; }
.aic-skeleton { display: grid; gap: 8px; }
.aic-skel { min-height: 44px; border: 1px solid var(--line); border-radius: 6px; background: linear-gradient(90deg, #f0f3ee, #f8faf6, #f0f3ee); background-size: 200% 100%; }
.aic-table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 6px; background: #fff; }
.aic-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.aic-table th { padding: 8px 10px; border-bottom: 1px solid var(--line); background: var(--head); color: var(--muted); font-size: 12px; font-weight: 600; text-align: left; white-space: nowrap; }
.aic-table td { padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
.aic-table tbody tr:last-child td { border-bottom: 0; }
.aic-row:hover td { background: var(--hover); }
.aic-time, .aic-num { font-variant-numeric: tabular-nums; }
.aic-customer { font-weight: 600; }
.aic-root button.aic-link { display: inline; min-height: 24px; padding: 0; border: 0; border-radius: 2px; background: none; color: var(--accent); font: inherit; font-weight: 600; text-align: left; text-decoration: underline; text-underline-offset: 3px; }
.aic-root button.aic-link:hover { background: none; text-decoration-thickness: 2px; }
.aic-root button.aic-details-btn { min-height: 30px; padding: 3px 14px; font-size: 12px; }
.aic-badge { display: inline-block; padding: 1px 7px; border-radius: 4px; background: #ecebe7; color: #4a463f; font-size: 12px; font-weight: 600; white-space: nowrap; }
.aic-badge-queued, .aic-badge-other { background: #ecebe7; color: #4a463f; }
.aic-badge-in_progress { background: #dbeaf5; color: #1f4a69; }
.aic-badge-completed { background: #e1eee3; color: #2a5731; }
.aic-badge-failed { background: #f8e1e5; color: #8a2c3c; }
.aic-badge-no_answer { background: #f6e3df; color: #82392f; }
.aic-badge-busy { background: #e4e5f2; color: #41437a; }
.aic-detail-row td { padding: 10px; background: #f9fdfc; }
.aic-detail-panel { min-width: 0; border-color: #a3cecb; background: #f9fdfc; display: grid; gap: 12px; }
.aic-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px 16px; margin: 0; }
.aic-facts dt { color: var(--muted); font-size: 11px; font-weight: 600; text-transform: uppercase; }
.aic-facts dd { margin: 2px 0 0; overflow-wrap: anywhere; }
.aic-section h4 { margin: 0 0 4px; }
.aic-section audio { display: block; width: 100%; margin: 4px 0; }
.aic-chat { display: grid; gap: 8px; max-height: 360px; overflow-y: auto; padding: 4px; }
.aic-bubble { max-width: 85%; padding: 8px 12px; border-radius: 10px; overflow-wrap: anywhere; }
.aic-bubble p { margin: 0; white-space: pre-wrap; }
.aic-turn-bot { justify-self: start; background: #eef2ed; }
.aic-turn-customer { justify-self: end; background: #e3ecfb; }
.aic-speaker { display: block; margin-bottom: 2px; color: var(--muted); font-size: 11px; font-weight: 600; }
.aic-more { display: flex; justify-content: center; }
@media (max-width: 760px) {
  .aic-table-wrap { overflow: visible; border: 0; background: transparent; }
  .aic-table, .aic-table tbody, .aic-table tr, .aic-table td { display: block; }
  .aic-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .aic-table tbody { display: grid; gap: 8px; }
  .aic-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 12px; padding: 10px; border: 1px solid var(--line); border-radius: 6px; background: #fff; }
  .aic-row td, .aic-row:hover td { padding: 0; border: 0; background: transparent; }
  .aic-row td::before { content: attr(data-label); display: block; color: var(--muted); font-size: 11px; font-weight: 500; }
  .aic-row td.aic-customer { grid-column: 1 / -1; font-size: 14px; }
  .aic-row td.aic-customer::before { content: none; }
  .aic-row td.aic-details-cell { grid-column: 1 / -1; }
  .aic-row td.aic-details-cell::before { content: none; }
  .aic-root button.aic-details-btn { width: 100%; min-height: 40px; }
  .aic-row td.aic-empty { display: none; }
  .aic-detail-row { display: block; margin-top: -4px; }
  .aic-detail-row td { padding: 0; }
  .aic-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 560px) {
  .aic-filters { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .aic-filters > label:nth-child(3), .aic-filter-actions { grid-column: 1 / -1; }
  .aic-filter-actions button { flex: 1; }
  .aic-facts { grid-template-columns: minmax(0, 1fr); }
  .aic-bubble { max-width: 100%; }
}
@media (max-width: 359px) {
  .aic-filters { grid-template-columns: minmax(0, 1fr); }
  .aic-row { grid-template-columns: minmax(0, 1fr); }
}
@media (prefers-reduced-motion: no-preference) {
  .aic-skel { animation: aic-shimmer 1.4s linear infinite; }
  @keyframes aic-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
}
`;
