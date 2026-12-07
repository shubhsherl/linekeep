/**
 * The AI calls tab: every call the voice agents placed or received, with filters, totals, a CSV export and a detail view that
 * shows what was sent to the vendor, what came back, the transcript and the recording. A fragment of the dashboard script
 * (client.ts interpolates it after the voice fragment), sharing its helpers. Every server string is rendered with textContent.
 */
export const aiCallsClientJavaScript = String.raw`
  // ---- AI calls tab ----
  const AIC_LABELS = {
    lead_name: 'Lead name', business_name: 'Business name', deals_in_medicines: 'Deals in medicines', interested: 'Interested', district: 'District',
    state: 'State', business_type: 'Business type', callback_requested: 'Callback requested', preferred_callback_time: 'Preferred callback time',
    preferred_language: 'Preferred language', do_not_call: 'Do not call', review_notes: 'Review notes'
  };
  const AIC_COPY = {
    stored: 'Copy saved. It now plays from Linekeep’s private storage.',
    already_stored: 'A copy is already saved.',
    no_link: 'This call has no recording link to copy.',
    not_ready: 'The vendor is still preparing this recording (it can take about a minute after a call). Try again shortly.',
    too_large: 'The recording is larger than 25 MB, so it was not copied.',
    not_audio: 'The vendor’s link did not return audio, so nothing was copied.',
    link_refused: 'The vendor’s link is not a public https address, so it was not fetched.',
    failed: 'The copy failed. Try again in a little while.',
    not_found: 'This call is no longer available.'
  };
  const AIC_PAGE = 25;
  const AIC_REFRESH_MS = 20000;
  var aic = {
    started: false, items: [], cursor: null, pages: 0, version: 0, controller: null, statsVersion: 0, signature: '', waiting: false,
    flags: { interested: false, hasRecording: false, hasTranscript: false }, timer: 0, detailId: '', detailVersion: 0, detail: null, listLoaded: false
  };
  const aicForm = byId('aic-form');

  function aicLabel(key) { return Object.hasOwn(AIC_LABELS, key) ? AIC_LABELS[key] : actHuman(key); }
  function aicValue(value) {
    if (value === null || value === undefined || value === '') return 'Not said';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    return String(value);
  }
  function aicTime(value) {
    const date = istDate(value);
    return date ? date.getUTCDate() + ' ' + monthNames[date.getUTCMonth()] + ' ' + date.getUTCFullYear() + ', ' + istClock(date) : 'Not available';
  }
  function aicLanguage(code) { return (voiceState.languages.find((language) => language.code === code) || { name: code }).name; }
  function aicActive() { return activeTab === 'ai-calls'; }

  // ---- Filters ----
  function aicParams() {
    const params = new URLSearchParams();
    for (const name of ['q', 'agentId', 'status', 'direction', 'outcome', 'from', 'to']) {
      const value = aicForm.elements[name].value.trim();
      if (value) params.set(name, value);
    }
    for (const [name, on] of Object.entries(aic.flags)) if (on) params.set(name, 'true');
    return params;
  }
  function aicMarkPresets() {
    const from = aicForm.elements.from.value;
    const to = aicForm.elements.to.value;
    for (const chip of byId('aic-presets').querySelectorAll('button[data-preset]')) {
      const range = presetRange(chip.dataset.preset);
      chip.setAttribute('aria-pressed', String(range.from === from && range.to === to));
    }
    for (const chip of byId('aic-flags').querySelectorAll('button[data-flag]')) chip.setAttribute('aria-pressed', String(aic.flags[chip.dataset.flag]));
  }
  function aicApplyFilters() {
    const from = aicForm.elements.from.value;
    const to = aicForm.elements.to.value;
    if (from && to && from > to) { message('aic-filter-error', 'The From date must be on or before the To date.'); return; }
    message('aic-filter-error', '');
    aicMarkPresets();
    byId('aic-export').href = '/v1/admin/voice/calls/export?' + aicParams();
    aicRefresh(false);
  }
  function aicSyncAgents() {
    const select = aicForm.elements.agentId;
    const keep = select.value;
    const all = element('option', 'All agents');
    all.value = '';
    select.replaceChildren(all, ...voiceState.agents.map((agent) => { const option = element('option', agent.name); option.value = agent.id; return option; }));
    select.value = voiceState.agents.some((agent) => agent.id === keep) ? keep : '';
  }
  let aicSearchTimer;
  aicForm.addEventListener('input', (event) => {
    if (event.target.type !== 'search') return;
    clearTimeout(aicSearchTimer);
    aicSearchTimer = setTimeout(aicApplyFilters, 300);
  });
  aicForm.addEventListener('change', (event) => { if (event.target.type !== 'search') aicApplyFilters(); });
  aicForm.addEventListener('submit', (event) => { event.preventDefault(); aicApplyFilters(); });
  aicForm.addEventListener('reset', () => {
    for (const name of Object.keys(aic.flags)) aic.flags[name] = false;
    setTimeout(aicApplyFilters, 0);
  });
  byId('aic-presets').addEventListener('click', (event) => {
    const chip = event.target.closest('button[data-preset]');
    if (!chip) return;
    const range = presetRange(chip.dataset.preset);
    aicForm.elements.from.value = range.from;
    aicForm.elements.to.value = range.to;
    aicApplyFilters();
  });
  byId('aic-flags').addEventListener('click', (event) => {
    const chip = event.target.closest('button[data-flag]');
    if (!chip) return;
    aic.flags[chip.dataset.flag] = !aic.flags[chip.dataset.flag];
    aicApplyFilters();
  });
  byId('aic-refresh').addEventListener('click', () => aicRefresh(false));
  byId('aic-more').addEventListener('click', () => aicLoadList(true, false));

  // ---- Totals ----
  async function aicLoadStats() {
    const version = ++aic.statsVersion;
    let data;
    try { data = await api('/voice/calls/stats?' + aicParams()); }
    catch { if (version === aic.statsVersion) byId('aic-kpis').replaceChildren(); return; }
    if (version !== aic.statsVersion) return;
    const outcome = aicForm.elements.outcome;
    const keep = outcome.value;
    const any = element('option', 'Any outcome');
    any.value = '';
    const options = [any, ...(Array.isArray(data.outcomes) ? data.outcomes : []).map((entry) => { const option = element('option', entry.value + ' (' + entry.count + ')'); option.value = entry.value; return option; })];
    if (keep && !options.some((option) => option.value === keep)) { const option = element('option', keep); option.value = keep; options.push(option); }
    outcome.replaceChildren(...options);
    outcome.value = keep;
    const range = data.from && data.to ? (data.from === data.to ? data.from : data.from + ' to ' + data.to) : 'selected dates';
    const connectedShare = data.total ? Math.round((data.connected / data.total) * 100) + '% of calls' : 'No calls';
    const cards = [
      ['Total calls', String(data.total), range + ' (IST)'],
      ['Connected', String(data.connected), connectedShare],
      ['Average call length', data.avgDurationSeconds === null ? '–' : durationText(data.avgDurationSeconds), 'Connected calls'],
      ['Interested', String(data.interested), data.connected ? Math.round((data.interested / data.connected) * 100) + '% of connected' : 'No connected calls'],
      ['Callbacks requested', String(data.callbacks), 'Asked to be called again']
    ];
    byId('aic-kpis').replaceChildren(...cards.map(([label, value, sub]) => {
      const card = element('article', undefined, 'kpi');
      card.append(element('h3', label, 'kpi-label'), element('p', value, 'kpi-value'), element('p', sub, 'kpi-sub'));
      return card;
    }));
  }

  // ---- The list ----
  function aicChip(text, tone) { return element('span', text, 'badge ' + tone); }
  function aicRow(call) {
    const row = element('tr');
    row.dataset.callId = call.id;
    const cell = (...nodes) => { const td = element('td'); td.append(...nodes); row.append(td); return td; };
    const open = element('button', aicTime(call.requestedAt), 'link-button');
    open.type = 'button';
    open.setAttribute('aria-label', 'Open the call of ' + aicTime(call.requestedAt));
    open.addEventListener('click', () => { location.hash = 'ai-calls/' + call.id; });
    cell(open);
    const direction = cell(aicChip(call.direction === 'received' ? 'Received' : 'Placed', call.direction === 'received' ? 'complete' : 'deleted'));
    if (call.isTest) direction.append(document.createTextNode(' '), aicChip('Test', 'pending'));
    const who = cell();
    if (call.customer) {
      const link = element('button', call.customer.name, 'link-button');
      link.type = 'button';
      link.addEventListener('click', () => openDrawer({ id: call.customer.id, name: call.customer.name }, link));
      who.append(link);
    } else who.append(element('span', call.isTest ? 'Test call' : 'Unknown caller'));
    if (call.phone) who.append(element('div', call.phone, 'hint'));
    const agent = cell(element('span', call.agentName));
    if (call.requestedLanguage) agent.append(element('div', 'Asked: ' + aicLanguage(call.requestedLanguage), 'hint'));
    cell(element('span', VOICE_STATUS[call.status] || 'Other', 'badge ai-' + call.status));
    cell(document.createTextNode(typeof call.durationSeconds === 'number' ? durationText(call.durationSeconds) : '–'));
    cell(document.createTextNode(call.outcome || '–'));
    cell(call.interested === true ? aicChip('Interested', 'complete') : call.interested === false ? aicChip('Not interested', 'deleted') : document.createTextNode('–'));
    cell(call.followUp ? voiceFollowUpChip(call.followUp) : document.createTextNode('–'));
    const media = cell();
    if (call.hasTranscript) media.append(aicChip('Transcript', 'deleted'), document.createTextNode(' '));
    if (call.hasRecording) media.append(aicChip('Recording', 'deleted'));
    if (!call.hasTranscript && !call.hasRecording) media.append(document.createTextNode('–'));
    return row;
  }
  function aicRender(append, items) {
    const body = byId('aic-rows');
    if (!append) body.replaceChildren();
    for (const call of items) body.append(aicRow(call));
    byId('aic-table').parentNode.hidden = body.childElementCount === 0;
  }
  async function aicLoadList(append, silent) {
    const version = ++aic.version;
    if (aic.controller) aic.controller.abort();
    const controller = new AbortController();
    aic.controller = controller;
    const params = aicParams();
    params.set('limit', String(AIC_PAGE));
    if (append && aic.cursor) params.set('cursor', aic.cursor);
    if (!silent) { message('aic-error', ''); message('aic-status', append ? 'Loading more…' : 'Loading AI calls…'); byId('aic-results').setAttribute('aria-busy', 'true'); }
    let data;
    try { data = await api('/voice/calls?' + params, { signal: controller.signal }); }
    catch (error) {
      if (error.name === 'AbortError' || version !== aic.version) return;
      byId('aic-results').setAttribute('aria-busy', 'false');
      if (!silent) { message('aic-status', ''); message('aic-error', 'Could not load AI calls. ' + errorMessage(error)); }
      return;
    }
    if (version !== aic.version) return;
    const items = Array.isArray(data.items) ? data.items : [];
    const signature = items.map((call) => call.id + call.updatedAt).join();
    if (!(silent && signature === aic.signature)) aicRender(append, items);
    if (append) aic.pages++; else { aic.pages = 1; aic.signature = signature; }
    aic.items = append ? aic.items.concat(items) : items;
    aic.cursor = typeof data.nextCursor === 'string' ? data.nextCursor : null;
    aic.listLoaded = true;
    byId('aic-more').hidden = !aic.cursor;
    byId('aic-results').setAttribute('aria-busy', 'false');
    message('aic-status', aic.items.length ? '' : aicEmptyList());
    aic.waiting = aic.items.some((call) => call.status === 'queued' || call.status === 'in_progress');
    aicSchedule();
  }
  function aicEmptyList() {
    return Array.from(aicForm.elements).some((field) => field.name && field.value && field.type !== 'reset') || Object.values(aic.flags).some(Boolean)
      ? 'No AI calls match these filters.' : 'No AI calls yet. Use Call with AI on a customer to place one.';
  }
  // The first page and the totals again; a page the admin has scrolled past is left alone by the automatic refresh.
  function aicRefresh(silent) {
    aicLoadList(false, silent);
    if (!silent || aic.pages <= 1) aicLoadStats();
  }
  function aicSchedule() {
    clearTimeout(aic.timer);
    aic.timer = 0;
    const detailWaiting = aic.detailId && aic.detail && (aic.detail.status === 'queued' || aic.detail.status === 'in_progress');
    if (!aicActive() || !(aic.detailId ? detailWaiting : aic.waiting && aic.pages <= 1)) return;
    aic.timer = setTimeout(() => {
      if (!aicActive() || document.visibilityState !== 'visible') return;
      if (aic.detailId) aicLoadDetail(aic.detailId, true); else aicRefresh(true);
    }, AIC_REFRESH_MS);
  }
  // A tab that was in the background catches up as soon as it is shown again.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !aicActive()) return;
    if (aic.detailId) { if (aic.detail && (aic.detail.status === 'queued' || aic.detail.status === 'in_progress')) aicLoadDetail(aic.detailId, true); }
    else if (aic.waiting && aic.pages <= 1) aicRefresh(true);
  });

  // ---- Detail ----
  function aicFacts(rows) {
    const list = element('dl', undefined, 'device-facts');
    for (const [label, value] of rows) {
      if (value === null || value === undefined || value === '') continue;
      const wrapper = element('div');
      const dd = element('dd');
      if (value instanceof Node) dd.append(value); else dd.textContent = String(value);
      wrapper.append(element('dt', label), dd);
      list.append(wrapper);
    }
    return list;
  }
  function aicSection(title, ...nodes) {
    const section = element('section', undefined, 'detail-section');
    section.append(element('div', undefined, 'section-heading'));
    section.firstChild.append(element('h3', title));
    section.append(...nodes);
    return section;
  }
  function aicPlain(text, className) { return element('p', text, className || 'muted'); }
  async function aicCopyText(text, statusNode) {
    try { await navigator.clipboard.writeText(text); statusNode.textContent = 'Copied.'; }
    catch { statusNode.textContent = 'Could not copy automatically. Select the text and copy it.'; }
  }
  function aicSummaryText(call) {
    return [
      'AI call ' + aicTime(call.requestedAt) + ' IST · ' + (call.direction === 'received' ? 'received' : 'placed') + ' · ' + (VOICE_STATUS[call.status] || 'Other'),
      (call.customer ? call.customer.name : 'Unknown caller') + (call.phone ? ' (' + call.phone + ')' : '') + ' · ' + call.agentName,
      call.outcome ? 'Outcome: ' + call.outcome : '',
      call.summary ? 'Summary: ' + call.summary : ''
    ].filter(Boolean).join('\n');
  }

  function aicSent(call) {
    const request = call.request;
    if (!request) return aicSection('What we sent', aicPlain('Linekeep did not place this call: the vendor reported it (for example a person phoning the AI agent).'));
    return aicSection('What we sent', aicFacts([
      ['Requested at (IST)', aicTime(request.requestedAt)],
      ['Requested by', request.requestedBy],
      ['Language asked', request.language ? aicLanguage(request.language) : 'Default (the vendor’s own)'],
      ['Note for the agent', request.note || 'None'],
      ['Request id', request.requestId],
      ['Sent to the vendor', request.dispatch.status === 'accepted' ? 'Accepted by the vendor' : 'Not sent: ' + voiceReason(request.dispatch.reason)],
      ['Test call', call.isTest ? 'Yes' : '']
    ]), aicPlain('Only the customer’s name and number, the request id, the language and the note go to the vendor. Addresses and tokens are never shown.', 'hint'));
  }

  function aicReceived(call) {
    const interested = call.interested === true ? aicChip('Interested', 'complete') : call.interested === false ? aicChip('Not interested', 'deleted') : null;
    const facts = aicFacts([
      ['Status', VOICE_STATUS[call.status] || 'Other'],
      ['Call type', call.direction === 'received' ? 'Received (inbound)' : 'Placed (outbound)'],
      ['Started at (IST)', call.startedAt ? aicTime(call.startedAt) : ''],
      ['Duration', typeof call.durationSeconds === 'number' ? durationText(call.durationSeconds) : ''],
      ['Outcome', call.outcome],
      ['Sentiment', call.sentiment ? actHuman(call.sentiment) : ''],
      ['QA score', call.qaScore === null || call.qaScore === undefined ? '' : call.qaScore + ' / 100'],
      ['Interested', interested],
      ['Language reported', call.language],
      ['Vendor call id', call.externalCallId]
    ]);
    const nodes = [facts];
    if (call.followUp) {
      const followUp = element('div', undefined, 'aic-followup');
      followUp.append(element('h4', 'Follow-up', 'drawer-label'), voiceFollowUpChip(call.followUp));
      nodes.push(followUp);
    }
    if (call.summary) nodes.push(element('h4', 'Summary', 'drawer-label'), element('p', call.summary, 'ai-call-summary'));
    const answers = call.extracted && typeof call.extracted === 'object' ? Object.entries(call.extracted) : [];
    if (answers.length) {
      const table = element('table', undefined, 'aic-table aic-answers');
      const body = element('tbody');
      for (const [key, value] of answers) {
        const row = element('tr');
        row.append(element('th', aicLabel(key)), element('td', aicValue(value)));
        row.firstChild.scope = 'row';
        body.append(row);
      }
      table.append(body);
      const wrap = element('div', undefined, 'table-wrap');
      wrap.append(table);
      nodes.push(element('h4', 'Answers', 'drawer-label'), wrap);
    } else nodes.push(aicPlain('No answers came back with this call.', 'hint'));
    return aicSection('What we received', ...nodes);
  }

  // Lines such as "Bot: ..." and "Customer: ..."; any other speaker label works, and a line without one continues the turn before it.
  function aicParseTranscript(text) {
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
  function aicHighlight(node, text, needle) {
    if (!needle) { node.textContent = text; return; }
    const lower = text.toLowerCase();
    const wanted = needle.toLowerCase();
    let at = 0;
    for (let found = lower.indexOf(wanted); found !== -1; found = lower.indexOf(wanted, at)) {
      node.append(document.createTextNode(text.slice(at, found)));
      node.append(element('mark', text.slice(found, found + wanted.length)));
      at = found + wanted.length;
    }
    node.append(document.createTextNode(text.slice(at)));
  }
  function aicTranscript(call) {
    if (call.transcript === null || call.transcript === undefined) {
      const agent = voiceState.agents.find((entry) => entry.id === call.agentId);
      return aicSection('Transcript', aicPlain(agent && agent.options.storeTranscripts
        ? 'No transcript came back with this call.'
        : 'Transcripts are not stored for this agent; turn on Store call transcripts in Config > Voice agents.'));
    }
    const turns = aicParseTranscript(call.transcript);
    const tools = element('div', undefined, 'actions aic-transcript-tools');
    const search = element('input');
    search.type = 'search';
    search.placeholder = 'Search the transcript';
    search.maxLength = 100;
    search.setAttribute('aria-label', 'Search the transcript');
    const copy = element('button', 'Copy transcript', 'secondary');
    copy.type = 'button';
    const save = element('button', 'Download .txt', 'secondary');
    save.type = 'button';
    const state = element('span', undefined, 'hint');
    state.setAttribute('role', 'status');
    state.setAttribute('aria-live', 'polite');
    tools.append(search, copy, save, state);
    const chat = element('div', undefined, 'aic-chat');
    chat.setAttribute('role', 'log');
    chat.setAttribute('aria-label', 'Transcript');
    function render() {
      const needle = search.value.trim();
      const shown = [];
      for (const turn of turns) {
        if (needle && !(turn.text + ' ' + turn.speaker).toLowerCase().includes(needle.toLowerCase())) continue;
        const bot = /^(bot|ai|agent|assistant|linekeep|system)$/i.test(turn.speaker);
        const bubble = element('div', undefined, 'aic-bubble ' + (bot ? 'aic-bot' : 'aic-customer'));
        if (turn.speaker) bubble.append(element('span', turn.speaker, 'aic-speaker'));
        const text = element('p');
        aicHighlight(text, turn.text, needle);
        bubble.append(text);
        shown.push(bubble);
      }
      chat.replaceChildren(...shown);
      state.textContent = needle ? shown.length + ' of ' + turns.length + ' lines match' : '';
    }
    search.addEventListener('input', render);
    copy.addEventListener('click', () => aicCopyText(call.transcript, state));
    save.addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([call.transcript], { type: 'text/plain;charset=utf-8' }));
      const link = element('a');
      link.href = url;
      link.download = 'ai-call-' + call.id + '-transcript.txt';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    render();
    return aicSection('Transcript', tools, chat, aicPlain('Transcripts can contain personal information and are visible to administrators only. Opening one is recorded in the Activity log.', 'hint'));
  }

  function aicRecording(call) {
    const recording = call.recording;
    const agent = voiceState.agents.find((entry) => entry.id === call.agentId);
    const status = element('p', undefined, 'hint');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    if (!recording) return aicSection('Recording', aicPlain('No recording came back with this call.'));
    if (recording.stored) {
      const audio = element('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.src = recording.url;
      audio.setAttribute('aria-label', 'Call recording');
      const save = element('a', 'Download', 'button secondary');
      save.href = recording.url;
      save.download = 'ai-call-' + call.id + '.mp3';
      const row = element('div', undefined, 'actions');
      row.append(audio, save);
      return aicSection('Recording', row, aicPlain('A copy kept in Linekeep’s private storage. Playing it is recorded in the Activity log; it can contain personal information and is visible to administrators only.', 'hint'));
    }
    const days = call.recordingExpiresAt ? Math.ceil((Date.parse(call.recordingExpiresAt) - Date.now()) / 86400000) : null;
    const expiry = days === null ? '' : days > 0 ? ' (expires in ' + days + ' ' + plural(days, 'day', 'days') + ')' : ' (the link has probably expired)';
    const play = element('button', 'Play vendor link' + expiry, 'secondary');
    play.type = 'button';
    const keep = element('button', 'Save a copy now');
    keep.type = 'button';
    const holder = element('div');
    play.addEventListener('click', async () => {
      play.disabled = true;
      try {
        const data = await api('/voice/calls/' + encodeURIComponent(call.id) + '/recording');
        const audio = element('audio');
        audio.controls = true;
        audio.preload = 'none';
        audio.src = data.url;
        audio.setAttribute('aria-label', 'Call recording');
        const link = element('a', 'Open the vendor link', 'button secondary');
        link.href = data.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        holder.replaceChildren(audio, link);
        audio.play().catch(() => undefined);
      } catch (error) { status.textContent = errorMessage(error); }
      play.disabled = false;
    });
    keep.addEventListener('click', async () => {
      keep.disabled = true;
      status.textContent = 'Copying…';
      try {
        const data = await api('/voice/calls/' + encodeURIComponent(call.id) + '/recording/copy', { method: 'POST' });
        status.textContent = AIC_COPY[data.outcome] || AIC_COPY.failed;
        if (data.stored) await aicLoadDetail(call.id, true);
      } catch (error) { status.textContent = errorMessage(error); }
      keep.disabled = false;
    });
    const row = element('div', undefined, 'actions');
    row.append(play, keep);
    return aicSection('Recording', aicPlain('The recording is still at the vendor; its link is a vendor address and may stop working. https links only.', 'hint'), row, holder, status,
      aicPlain(agent && agent.options.storeRecordings
        ? 'This agent keeps copies automatically: Linekeep retries every half hour for up to 7 days after the call. A fresh recording can answer “not found” for about a minute.'
        : 'Turn on Copy call recordings in Config > Voice agents to keep copies automatically.', 'hint'));
  }

  function aicRenderDetail(call) {
    const body = byId('aic-detail-body');
    const head = element('div', undefined, 'aic-detail-head');
    const title = element('p', undefined, 'aic-detail-title');
    title.append(element('strong', call.customer ? call.customer.name : call.isTest ? 'Test call' : 'Unknown caller'));
    if (call.phone) title.append(document.createTextNode(' · ' + call.phone));
    title.append(document.createTextNode(' · ' + call.agentName + ' '), element('span', VOICE_STATUS[call.status] || 'Other', 'badge ai-' + call.status));
    const actions = element('div', undefined, 'actions');
    if (call.customer) {
      const customer = element('button', 'Open customer', 'secondary');
      customer.type = 'button';
      customer.addEventListener('click', () => openDrawer({ id: call.customer.id, name: call.customer.name }, customer));
      actions.append(customer);
      if (voiceReadyAgents().length) {
        const again = element('button', 'Call again', 'secondary');
        again.type = 'button';
        again.addEventListener('click', () => openAiCallDialog({ id: call.customer.id, name: call.customer.name, phone: call.phone || '' }, again, (text) => { message('aic-detail-status', text); aicLoadDetail(call.id, true); }));
        actions.append(again);
      }
    }
    const copy = element('button', 'Copy summary', 'secondary');
    copy.type = 'button';
    const copyState = element('span', undefined, 'hint');
    copyState.setAttribute('role', 'status');
    copyState.setAttribute('aria-live', 'polite');
    copy.addEventListener('click', () => aicCopyText(aicSummaryText(call), copyState));
    actions.append(copy, copyState);
    head.append(title, actions);
    byId('aic-detail-heading').textContent = (call.customer ? call.customer.name : 'AI call') + ' · ' + aicTime(call.requestedAt);
    body.replaceChildren(head, aicSent(call), aicReceived(call), aicTranscript(call), aicRecording(call));
  }
  async function aicLoadDetail(id, silent) {
    const version = ++aic.detailVersion;
    if (!silent) { message('aic-detail-error', ''); message('aic-detail-status', 'Loading…'); byId('aic-detail-body').replaceChildren(); }
    let data;
    try { data = await api('/voice/calls/' + encodeURIComponent(id)); }
    catch (error) {
      if (version !== aic.detailVersion) return;
      message('aic-detail-status', '');
      if (!silent) message('aic-detail-error', error.status === 404 ? 'This AI call was not found. It may have been removed.' : 'Could not load the call. ' + errorMessage(error));
      return;
    }
    if (version !== aic.detailVersion || aic.detailId !== id) return;
    message('aic-detail-status', '');
    message('aic-detail-error', '');
    const shape = (call) => call.updatedAt + '|' + (call.recording ? call.recording.stored : 'none');
    const keepTranscript = silent && aic.detail && shape(aic.detail) === shape(data.call);
    aic.detail = data.call;
    if (!keepTranscript) aicRenderDetail(data.call);
    aicSchedule();
  }

  // ---- Which view the address asks for ----
  function aicRoute() {
    if (voiceState.loadError) {
      byId('aic-empty').hidden = true;
      byId('aic-main').hidden = false;
      message('aic-error', 'Could not load voice agents. ' + voiceState.loadError);
      return;
    }
    const hasAgents = voiceState.loaded && voiceState.agents.length > 0;
    byId('aic-empty').hidden = hasAgents || !voiceState.loaded;
    byId('aic-main').hidden = !hasAgents;
    if (!hasAgents) return;
    const wanted = location.hash.slice(1).split('?')[0].split('/')[1] || '';
    const id = /^vcl_[0-9a-f-]{36}$/.test(wanted) ? wanted : '';
    if (id) {
      if (aic.detailId !== id) { aic.detail = null; aic.detailId = id; byId('aic-list-view').hidden = true; byId('aic-detail').hidden = false; aicLoadDetail(id, false); byId('aic-detail-heading').focus(); }
      return;
    }
    const returning = aic.detailId !== '';
    aic.detailId = '';
    aic.detail = null;
    aic.detailVersion++;
    byId('aic-detail').hidden = true;
    byId('aic-list-view').hidden = false;
    if (!aic.listLoaded) aicApplyFilters(); else if (returning) { aicRefresh(true); aicSchedule(); }
  }
  function aiTabOpen(entering) {
    if (!features.customers) return;
    if (!aic.started) {
      aic.started = true;
      const range = presetRange('7');
      aicForm.elements.from.value = range.from;
      aicForm.elements.to.value = range.to;
    }
    voiceEnsureAgents().then(() => { aicSyncAgents(); aicRoute(); });
  }
  function aiTabClose() {
    clearTimeout(aic.timer);
    aic.timer = 0;
  }
  byId('aic-detail-back').addEventListener('click', () => { location.hash = 'ai-calls'; });
  byId('aic-detail-refresh').addEventListener('click', () => { if (aic.detailId) aicLoadDetail(aic.detailId, false); });
`;
