/**
 * The admin dashboard's AI voice agent code: the Config page (list, setup wizard, token, test call), the AI calls section
 * of a customer, the Call with AI dialog and the AI calls list. It is a fragment of the dashboard script (client.ts
 * interpolates it inside the same function), so it shares that script's helpers: byId, element, api, message, note,
 * settingsPage, secretField ... Every server string is rendered with textContent, never as HTML.
 */
export const voiceClientJavaScript = String.raw`
  // ---- AI voice agents ----
  const VOICE_STATUS = { queued: 'Waiting for the vendor', in_progress: 'In progress', completed: 'Completed', failed: 'Failed', no_answer: 'No answer', busy: 'Busy', other: 'Other' };
  const VOICE_REASONS = {
    customer_unavailable: 'This customer is no longer available.',
    invalid_phone: 'This customer has no valid phone number.',
    already_requested: 'A call to this customer was already requested in the last 30 minutes.',
    vendor_url_invalid: 'The vendor does not recognise the saved address. Check or replace it under Config > Voice agents.',
    vendor_forbidden: 'The vendor refused the request. Check the agent’s address and headers under Config > Voice agents.',
    vendor_flow_off: 'The vendor says it cannot take the call right now (for Tuning Voice: the flow is switched off).',
    vendor_rejected: 'The vendor rejected the request. Check the agent’s settings and body template.',
    rate_limited: 'The vendor is limiting requests. Try again in a minute.',
    vendor_unavailable: 'The vendor had an error or could not be reached. Try again later.',
    network_error: 'The vendor could not be reached. Try again later.',
    timeout: 'The vendor did not answer in time. The call may still have started; check the AI calls list before trying again.',
    redirect_blocked: 'The saved address redirects elsewhere, which is not allowed. Use the final address.',
    not_configured: 'The agent is not fully configured, or its saved secrets cannot be read. Open it under Config > Voice agents and save the fields again.'
  };
  const VOICE_PROBLEMS = { provider_unavailable: 'Its provider is no longer available', secrets_unreadable: 'Saved secrets cannot be read; enter them again', not_configured: 'Setup is incomplete' };
  var voiceState = { providers: null, languages: [], encryptionReady: true, agents: [], loaded: false, view: 'list', editing: null, providerId: '', reveal: null, loadError: '' };

  function voiceReason(code) { return VOICE_REASONS[code] || 'The request could not be sent.'; }
  function voiceReadyAgents() { return voiceState.agents.filter((agent) => agent.enabled && agent.problems.length === 0); }

  async function voiceLoad() {
    if (!features.customers) return;
    try {
      const [providers, agents] = await Promise.all([voiceState.providers ? null : api('/voice/providers'), api('/voice/agents')]);
      if (providers) { voiceState.providers = Array.isArray(providers.providers) ? providers.providers : []; voiceState.languages = Array.isArray(providers.languages) ? providers.languages : []; voiceState.encryptionReady = providers.encryptionReady !== false; }
      voiceState.agents = Array.isArray(agents.items) ? agents.items : [];
      voiceState.loaded = true;
      voiceState.loadError = '';
    } catch (error) { voiceState.loadError = errorMessage(error); }
    renderVoiceSection();
    voiceUpdateButtons();
  }
  function voiceUpsert(agent) {
    const index = voiceState.agents.findIndex((entry) => entry.id === agent.id);
    if (index >= 0) voiceState.agents[index] = agent; else voiceState.agents.push(agent);
    voiceUpdateButtons();
  }

  function renderVoiceSection() {
    if (voiceState.loadError) {
      const ui = settingsPage('voice', 'settings-voice-body');
      ui.body.append(element('p', 'Could not load voice agents. ' + voiceState.loadError, 'notice error'));
      return;
    }
    if (!voiceState.loaded) {
      const ui = settingsPage('voice', 'settings-voice-body');
      ui.body.append(element('p', 'Loading voice agents…', 'cfg-status'));
      return;
    }
    if (voiceState.view === 'list') renderVoiceList(); else renderVoiceEditor();
  }

  function voiceCompliance() {
    const box = element('section', undefined, 'notice cfg-block');
    box.setAttribute('aria-label', 'Responsibility for AI calls');
    box.append(element('h3', 'Before you call customers with AI'));
    box.append(element('p', 'An AI agent places real phone calls to real people, and calls may cost money. You are responsible for having each customer’s consent and for honouring Do Not Disturb (DND) and telemarketing rules that apply to you. The voice vendor records and processes the calls it makes under its own terms.'));
    box.append(element('p', 'Linekeep sends the vendor the customer’s name and phone number, a reference id and an optional note you type. It stores what comes back: status, outcome, summary, extracted answers, QA score and a recording link. Transcripts and recording copies are stored only if you turn them on for the agent.', 'muted'));
    return box;
  }

  function renderVoiceList() {
    const ui = settingsPage('voice', 'settings-voice-body');
    ui.body.append(voiceCompliance());
    if (!voiceState.encryptionReady) ui.body.append(element('p', 'Saving secrets needs TOKEN_HASH_SECRET (at least 32 bytes) to be set on the server, so agents cannot be added yet.', 'notice error'));
    const panel = formPanel('Voice agents', 'Each agent connects Linekeep to one voice vendor. Add one, then use Call with AI on a customer, or open the AI calls list to see every call.');
    const actions = element('div', undefined, 'actions');
    const add = settingsButton(ui, 'Add agent', () => { voiceState.view = 'new'; voiceState.editing = null; voiceState.providerId = ''; renderVoiceSection(); byId('config-voice-heading').focus(); });
    add.id = 'voice-add-agent';
    add.disabled = !voiceState.encryptionReady;
    const calls = settingsButton(ui, 'Open AI calls list', () => { location.hash = 'customers'; showTab(); aiPanelOpen(); }, true);
    actions.append(add, calls);
    panel.append(actions);
    const list = element('div', undefined, 'management-list cfg-list');
    list.id = 'voice-agent-list';
    for (const agent of voiceState.agents) list.append(voiceAgentCard(ui, agent));
    panel.append(list);
    if (!voiceState.agents.length) panel.append(element('p', 'No voice agents yet. Choose Add agent to connect Tuning Voice or any other vendor that accepts a JSON webhook.', 'muted'));
    ui.body.append(panel, ui.status, ui.error);
  }

  function voiceAgentCard(ui, agent) {
    const card = element('div', undefined, 'management-card');
    card.dataset.agentId = agent.id;
    const top = element('div', undefined, 'management-top');
    const info = element('div');
    const title = element('strong', agent.name);
    info.append(title, document.createTextNode(' '), element('span', agent.providerLabel || agent.provider, 'muted'), document.createTextNode(' '));
    info.append(element('span', agent.enabled ? 'On' : 'Off', 'badge ' + (agent.enabled ? 'complete' : 'deleted')));
    for (const code of agent.problems) { info.append(document.createTextNode(' '), element('span', VOICE_PROBLEMS[code] || 'Needs attention', 'badge pending')); }
    info.append(element('p', agent.lastResultAt ? 'Last result ' + dateText(agent.lastResultAt) : 'No result received yet', 'hint'));
    const actions = element('div', undefined, 'actions');
    const edit = settingsButton(ui, 'Edit', () => { voiceState.view = 'edit'; voiceState.editing = agent.id; renderVoiceSection(); byId('config-voice-heading').focus(); }, true);
    edit.setAttribute('aria-label', 'Edit ' + agent.name);
    const toggle = settingsButton(ui, agent.enabled ? 'Turn off' : 'Turn on', null, true);
    toggle.setAttribute('aria-label', (agent.enabled ? 'Turn off ' : 'Turn on ') + agent.name);
    toggle.addEventListener('click', () => runSetting(ui, toggle, 'Saving…', async () => {
      const result = await api('/voice/agents/' + encodeURIComponent(agent.id), { method: 'PATCH', body: JSON.stringify({ enabled: !agent.enabled }) });
      voiceUpsert(result.agent);
      renderVoiceList();
    }));
    actions.append(edit, toggle);
    top.append(info, actions);
    card.append(top);
    return card;
  }

  function voiceCopyBlock(block) {
    const wrap = element('div', undefined, 'cfg-fixed');
    wrap.append(element('p', block.label, 'cfg-fixed-label'));
    const code = element(block.multiline ? 'pre' : 'code', block.value, block.multiline ? 'cfg-preview cfg-code' : undefined);
    code.id = 'voice-block-' + block.id;
    const state = element('span', undefined, 'cfg-copy-state');
    state.setAttribute('role', 'status');
    state.setAttribute('aria-live', 'polite');
    const copy = element('button', 'Copy', 'secondary');
    copy.type = 'button';
    copy.setAttribute('aria-label', 'Copy ' + block.label);
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(block.value); state.textContent = 'Copied.'; }
      catch { const range = document.createRange(); range.selectNodeContents(code); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); state.textContent = 'Press Ctrl+C or Cmd+C to copy the selected text.'; }
    });
    const row = element('div', undefined, block.multiline ? 'cfg-copy-block' : 'cfg-copy');
    row.append(code, copy, state);
    wrap.append(row);
    if (block.help) wrap.append(element('p', block.help, 'hint'));
    return wrap;
  }

  function renderVoiceEditor() {
    const ui = settingsPage('voice', 'settings-voice-body');
    const agent = voiceState.view === 'edit' ? voiceState.agents.find((entry) => entry.id === voiceState.editing) || null : null;
    if (voiceState.view === 'edit' && !agent) { voiceState.view = 'list'; renderVoiceList(); return; }
    const providers = voiceState.providers || [];
    const providerId = agent ? agent.provider : voiceState.providerId || (providers[0] && providers[0].id) || '';
    const provider = providers.find((entry) => entry.id === providerId);
    const back = settingsButton(ui, 'Back to voice agents', () => { voiceState.reveal = null; voiceState.view = 'list'; voiceState.editing = null; renderVoiceSection(); byId('config-voice-heading').focus(); }, true);
    back.id = 'voice-back';
    const top = element('div', undefined, 'actions');
    top.append(back);
    ui.body.append(top, voiceCompliance());
    if (!provider) {
      ui.body.append(element('p', agent ? 'This agent’s provider is no longer available. You can still delete it.' : 'No voice providers are available.', 'notice error'));
      if (agent) ui.body.append(voiceDeletePanel(ui, agent));
      return;
    }
    if (!agent) {
      const picker = selectField(ui, 'provider', 'Voice provider', providerId, providers.map((entry) => [entry.id, entry.label]));
      picker.input.addEventListener('change', () => { voiceState.providerId = picker.input.value; renderVoiceEditor(); byId('set-voice-provider').focus(); });
      const choose = formPanel('1. Choose a provider', provider.description);
      choose.append(picker.node);
      ui.body.append(choose);
    } else {
      ui.body.append(element('p', provider.label + ' · ' + provider.description, 'muted'));
    }
    ui.body.append(stepsBlock('Set up ' + provider.label, provider.setupSteps));

    const nameField = textField(ui, 'name', 'Agent name', agent ? agent.name : provider.label, { hint: 'Shown on the Call with AI button and in the AI calls list.' });
    nameField.input.maxLength = 80;
    nameField.input.required = true;
    const controls = {};
    let followUpPanel = null;
    const groups = new Map();
    for (const field of provider.fields) {
      const key = field.group || '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(field);
    }
    const form = settingsForm(ui, async () => {
      const name = nameField.value();
      if (!name) { nameField.input.focus(); throw new Error('Enter a name for the agent.'); }
      const config = {};
      const secrets = {};
      for (const field of provider.fields) {
        const value = controls[field.key].value();
        if (field.secret) {
          if (value === undefined) continue;
          if (value === null && !agent) continue;
          secrets[field.key] = value;
        } else if (agent || value !== '') config[field.key] = value;
      }
      const options = { createCustomers: createField.value(), storeTranscripts: transcriptField.value(), storeRecordings: recordingField.value() };
      if (!agent) {
        const result = await api('/voice/agents', { method: 'POST', body: JSON.stringify({ name, provider: provider.id, config, secrets, options, interestedFollowUp: followUpPanel.value() }) });
        voiceUpsert(result.agent);
        voiceState.reveal = { agentId: result.agent.id, token: result.token, setup: result.agent.setup };
        voiceState.view = 'edit';
        voiceState.editing = result.agent.id;
        renderVoiceEditor();
        note(byId('settings-voice-status'), 'Agent saved. Copy the token below now; it is shown only once.');
        byId('voice-token-panel').scrollIntoView({ block: 'start' });
        return;
      }
      const result = await api('/voice/agents/' + encodeURIComponent(agent.id), { method: 'PATCH', body: JSON.stringify({ name, enabled: enabledField.value(), config, secrets, options, interestedFollowUp: followUpPanel.value() }) });
      voiceUpsert(result.agent);
      renderVoiceEditor();
      note(byId('settings-voice-status'), 'Saved.');
    });
    const basics = formPanel(agent ? 'Settings' : '2. Settings');
    basics.append(fieldGrid(nameField));
    form.append(basics);
    for (const [group, fields] of groups) {
      const panel = formPanel(group || (agent ? 'Connection' : 'Connection'), group ? 'Where each value sits in the JSON the agent posts back to Linekeep. Use dots for nested values, for example call.status or data.items[0].id.' : undefined);
      for (const field of fields) {
        let control;
        if (field.secret) {
          control = secretField(ui, field.key, field.label, (agent && agent.secrets[field.key]) || {}, { multiline: field.kind === 'textarea', placeholder: field.placeholder, hint: field.help });
        } else {
          const stored = agent ? agent.config[field.key] : field.default;
          control = textField(ui, field.key, field.label, stored || '', { multiline: field.kind === 'textarea', rows: field.format === 'json_template' ? 9 : 3, placeholder: field.placeholder, hint: field.help });
          control.input.maxLength = field.maxLength;
        }
        controls[field.key] = control;
        if (group) panel.append(control.node); else panel.append(control.node);
      }
      form.append(panel);
    }
    const createField = switchField(ui, 'createCustomers', 'Create a customer when an unknown number calls in', agent ? agent.options.createCustomers : true);
    const transcriptField = switchField(ui, 'storeTranscripts', 'Store call transcripts in Linekeep', agent ? agent.options.storeTranscripts : false);
    const recordingField = switchField(ui, 'storeRecordings', 'Copy call recordings into Linekeep’s private storage', agent ? agent.options.storeRecordings : false);
    const enabledField = switchField(ui, 'enabled', 'Agent is on (can place calls and receive results)', agent ? agent.enabled : true);
    const options = formPanel('Options', 'Transcripts can contain personal information. A recording link from the vendor usually expires after a few days; copies kept in Linekeep do not (they are limited to 25 MB each).');
    options.append(createField.node, transcriptField.node, recordingField.node);
    if (agent) options.append(enabledField.node);
    form.append(options);
    followUpPanel = voiceFollowUpPanel(ui, agent);
    form.append(followUpPanel.node);
    if (!agent) form.append(element('p', 'After you save, the token, the Result URL and the text to paste into the vendor’s console appear here.', 'hint'));
    form.append(actionRow(ui, saveButton(ui)), ui.status, ui.error);
    ui.body.append(form);
    if (agent) {
      ui.body.append(voiceConnectPanel(ui, agent, provider));
      if (provider.supportsTest) ui.body.append(voiceTestPanel(ui, agent));
      ui.body.append(voiceDeletePanel(ui, agent));
    }
  }

  function voiceConnectPanel(ui, agent, provider) {
    const reveal = voiceState.reveal && voiceState.reveal.agentId === agent.id ? voiceState.reveal : null;
    const panel = formPanel('Connect the results', 'Linekeep receives each call’s result from the vendor. Paste these into the vendor’s console, in the step that posts the result to another system.');
    panel.id = 'voice-token-panel';
    if (reveal) {
      const token = element('div', undefined, 'cfg-generated');
      token.append(element('p', 'Token (shown once)', 'cfg-fixed-label'), element('p', 'Copy it now. It is not stored and cannot be shown again; if you lose it, generate a new one.', 'hint'));
      token.append(voiceCopyBlock({ id: 'token', label: 'Linekeep token', value: reveal.token }));
      panel.append(token);
    } else {
      panel.append(element('p', 'The token was shown once, when it was created. It cannot be shown again. The header below has a placeholder where the token goes; if you lost it, generate a new token.', 'muted'));
    }
    for (const block of reveal ? reveal.setup : agent.setup) panel.append(voiceCopyBlock(block));
    if (!agent.setup.length) panel.append(element('p', 'The setup text is unavailable until the agent’s secrets are saved again.', 'muted'));
    panel.append(voiceRotateRow(ui, agent));
    return panel;
  }

  function voiceRotateRow(ui, agent) {
    const row = element('div', undefined, 'actions');
    const start = settingsButton(ui, 'Generate a new token', null, true);
    start.id = 'voice-rotate';
    const confirm = element('div', undefined, 'cfg-rotate-confirm');
    confirm.hidden = true;
    confirm.append(element('p', 'The current token stops working immediately. Update the vendor’s console with the new one, or results will be refused.', 'hint'));
    const go = settingsButton(ui, 'Generate and replace', null, false);
    go.id = 'voice-rotate-confirm';
    const cancel = settingsButton(ui, 'Cancel', () => { confirm.hidden = true; start.hidden = false; start.focus(); }, true);
    start.addEventListener('click', () => { confirm.hidden = false; start.hidden = true; go.focus(); });
    go.addEventListener('click', () => runSetting(ui, go, 'Generating…', async () => {
      const result = await api('/voice/agents/' + encodeURIComponent(agent.id) + '/rotate-token', { method: 'POST' });
      voiceUpsert(result.agent);
      voiceState.reveal = { agentId: result.agent.id, token: result.token, setup: result.agent.setup };
      renderVoiceEditor();
      note(byId('settings-voice-status'), 'New token generated. Copy it now; it is shown only once.');
      byId('voice-token-panel').scrollIntoView({ block: 'start' });
    }));
    confirm.append(go, cancel);
    row.append(start);
    const wrap = element('div');
    wrap.append(row, confirm);
    return wrap;
  }

  function voiceTestPanel(ui, agent) {
    const panel = formPanel('Send a test call', 'Places one real call to a number you type, marked as a test, to check the whole loop. It may cost money. Only use a number whose owner agreed to receive it.');
    const phone = textField(ui, 'testPhone', 'Phone number to call', '', { type: 'tel', inputMode: 'tel', placeholder: '+919876543210' });
    phone.input.maxLength = 40;
    const send = settingsButton(ui, 'Place test call', null, false);
    send.id = 'voice-test-send';
    send.disabled = !agent.enabled;
    const result = element('p', undefined, 'cfg-status');
    result.id = 'voice-test-result';
    result.setAttribute('role', 'status');
    result.setAttribute('aria-live', 'polite');
    send.addEventListener('click', () => runSetting(ui, send, 'Sending…', async () => {
      const number = phone.value();
      if (!number) { phone.input.focus(); throw new Error('Enter the phone number to call.'); }
      const data = await api('/voice/agents/' + encodeURIComponent(agent.id) + '/test', { method: 'POST', body: JSON.stringify({ phone: number }) });
      result.textContent = data.status === 'queued'
        ? 'Test call requested. It appears in the AI calls list; the result arrives when the agent finishes.'
        : 'The test call could not be sent. ' + voiceReason(data.reason);
    }));
    panel.append(fieldGrid(phone), send, result);
    if (!agent.enabled) panel.append(element('p', 'Turn the agent on to send a test call.', 'hint'));
    return panel;
  }

  function voiceDeletePanel(ui, agent) {
    const panel = formPanel('Delete this agent');
    panel.append(element('p', 'Removes the agent and stops its results from being accepted. If it has call history, the history stays in the AI calls list and the agent is only hidden.', 'muted'));
    const remove = settingsButton(ui, 'Delete agent', null, true);
    remove.id = 'voice-delete';
    remove.classList.add('delete-button');
    remove.addEventListener('click', () => openConfigDelete({
      title: 'Delete this voice agent?',
      description: 'Its saved address, headers and token are erased. Call history stays readable.',
      name: agent.name,
      confirmLabel: 'Delete agent',
      cancelLabel: 'Keep agent',
      opener: remove,
      run: async () => { await api('/voice/agents/' + encodeURIComponent(agent.id), { method: 'DELETE' }); },
      after: () => { voiceState.reveal = null; voiceState.agents = voiceState.agents.filter((entry) => entry.id !== agent.id); voiceState.view = 'list'; voiceState.editing = null; renderVoiceSection(); voiceUpdateButtons(); byId('config-voice-heading').focus(); }
    }));
    panel.append(remove);
    return panel;
  }

  // ---- AI calls: one call as a list item, and a paged list of them ----
  // ---- When someone is interested: the agent's follow-up options (Config) and what it did for a call (lists) ----
  const VOICE_FOLLOWUP_DEFAULTS = { enabled: false, interestField: 'interested', assignEmployeeIds: [], template: { name: 'intro_message_english', language: 'en', params: [] }, districtField: 'district', stateField: 'state', updateCustomerLocation: true };
  const VOICE_PARAM_SOURCES = [['customer_name', 'Customer name'], ['handler_name', 'Handled by: name'], ['handler_phone', 'Handled by: phone number'], ['custom', 'Fixed text']];
  const VOICE_INTRO_REASONS = {
    not_on_whatsapp: 'the number is not on WhatsApp', rate_limited: 'WhatsApp is limiting messages', send_failed: 'WhatsApp could not send it',
    template_unavailable: 'the template is missing or cannot be sent', header_image_required: 'the template needs a header file (Config > WhatsApp Business)',
    missing_value: 'a template value was empty (for example the employee has no phone number)', no_handler: 'no handler for the template',
    whatsapp_off: 'WhatsApp is not turned on', recent_template: 'a template was already sent in the last 24 hours'
  };
  function voiceFollowUpChip(followUp) {
    const who = followUp.employee ? followUp.employee.name : '';
    const why = followUp.reason ? VOICE_INTRO_REASONS[followUp.reason] || '' : '';
    let text = 'Follow-up done';
    let tone = 'deleted';
    if (followUp.status === 'assigned_sent') { text = 'Assigned to ' + who + ' · intro sent'; tone = 'complete'; }
    else if (followUp.status === 'assigned_send_failed') { text = 'Assigned to ' + who + ' · intro not sent' + (why ? ' (' + why + ')' : ''); tone = 'pending'; }
    else if (followUp.status === 'assigned_send_skipped') { text = 'Assigned to ' + who + ' · intro skipped' + (why ? ' (' + why + ')' : ''); tone = 'deleted'; }
    else if (followUp.status === 'skipped_already_assigned') { text = 'Already handled by ' + who; }
    else if (followUp.status === 'skipped_no_employee') { text = 'Not assigned: no employee in the list is available'; tone = 'pending'; }
    else if (followUp.status === 'skipped_no_customer') { text = 'Not assigned: the customer is no longer available'; tone = 'pending'; }
    else if (followUp.status === 'error') { text = 'Follow-up failed'; tone = 'failed'; }
    const line = element('p', undefined, 'ai-call-followup');
    line.append(element('span', text, 'badge ' + tone));
    return line;
  }

  function voiceFollowUpPanel(ui, agent) {
    const saved = agent ? agent.interestedFollowUp : VOICE_FOLLOWUP_DEFAULTS;
    const state = {
      template: { name: saved.template.name, language: saved.template.language },
      params: saved.template.params.map((param) => ('value' in param ? { source: 'custom', value: param.value } : { source: param.source, value: '' })),
      templates: null, loadError: ''
    };
    const panel = formPanel('When someone is interested', 'When a completed call says the person is interested, Linekeep hands the customer to the next employee below, one after another, and sends them the WhatsApp intro message. A customer who already has a handler (other than a manager) is left with that handler and gets no intro. A blank district or state is filled from the call.');
    panel.id = 'voice-followup-panel';
    const enabled = switchField(ui, 'followupEnabled', 'Follow up automatically when a call says the person is interested', saved.enabled);
    const interest = textField(ui, 'followupInterest', 'Answer that means interested', saved.interestField, { hint: 'The name of the extracted field, for example interested. Yes, true, interested, haan and हाँ count; anything else does not.' });
    const district = textField(ui, 'followupDistrict', 'District answer', saved.districtField);
    const stateField = textField(ui, 'followupState', 'State answer', saved.stateField);
    for (const field of [interest, district, stateField]) field.input.maxLength = 120;
    const location = switchField(ui, 'followupLocation', 'Fill the customer’s blank district and state from the call', saved.updateCustomerLocation);

    const people = element('fieldset', undefined, 'choice-group');
    people.append(element('legend', 'Employees who receive interested customers'));
    people.append(element('p', 'Customers go to the ticked employees in the order listed, then it starts over. Managers and inactive employees cannot be chosen.', 'hint'));
    const choices = element('div', undefined, 'choice-list');
    const eligible = Array.from(employees.values()).filter((employee) => employee.active && employee.role !== 'manager');
    const entries = eligible.map((employee) => ({ employee, usable: true }));
    for (const id of saved.assignEmployeeIds) {
      if (!eligible.some((employee) => employee.id === id)) entries.push({ employee: employees.get(id) || { id, name: 'Unknown employee' }, usable: false });
    }
    entries.sort((a, b) => a.employee.name.localeCompare(b.employee.name) || a.employee.id.localeCompare(b.employee.id));
    const boxes = [];
    for (const entry of entries) {
      const label = element('label', undefined, 'checkbox-filter');
      const box = element('input');
      box.type = 'checkbox';
      box.value = entry.employee.id;
      box.checked = saved.assignEmployeeIds.includes(entry.employee.id);
      label.append(box, document.createTextNode(entry.employee.name + (entry.usable ? '' : ' (inactive or a manager: untick to save)')));
      choices.append(label);
      boxes.push(box);
    }
    if (!entries.length) choices.append(element('p', 'There are no active employees who are not managers. Add employees first.', 'hint'));
    people.append(choices);

    const templateBox = element('div', undefined, 'cfg-followup-template');
    const templateStatus = element('p', undefined, 'hint');
    templateStatus.setAttribute('role', 'status');
    function paramsNeeded() {
      const template = state.templates && state.templates.find((entry) => entry.name === state.template.name && entry.language === state.template.language);
      return template ? template.variables : null;
    }
    function renderTemplate() {
      const nodes = [];
      if (!whatsappAvailable()) {
        nodes.push(element('p', 'WhatsApp is turned off, so the intro message is skipped (the customer is still assigned). Template: ' + state.template.name + ' (' + state.template.language + ').', 'hint'));
      } else if (!state.templates) {
        nodes.push(element('p', state.loadError || 'Loading templates…', state.loadError ? 'error-text' : 'hint'));
      } else {
        const select = element('select');
        select.id = 'set-voice-followupTemplate';
        const key = (name, language) => name + '|' + language;
        const known = state.templates.some((entry) => entry.name === state.template.name && entry.language === state.template.language);
        const options = state.templates.map((entry) => { const option = element('option', entry.name + ' · ' + entry.language); option.value = key(entry.name, entry.language); return option; });
        if (!known) { const option = element('option', state.template.name + ' · ' + state.template.language + ' (not found or not sendable)'); option.value = key(state.template.name, state.template.language); options.unshift(option); }
        select.replaceChildren(...options);
        select.value = key(state.template.name, state.template.language);
        select.addEventListener('change', () => {
          const [name, language] = select.value.split('|');
          state.template = { name, language };
          state.params = voiceDefaultParams((paramsNeeded() || []).length);
          renderTemplate();
        });
        const label = element('label', 'Intro template');
        label.append(select);
        nodes.push(label);
        const variables = paramsNeeded();
        if (variables) {
          if (state.params.length === 0 && variables.length > 0) state.params = voiceDefaultParams(variables.length);
          while (state.params.length < variables.length) state.params.push({ source: 'custom', value: '' });
          state.params.length = variables.length;
          variables.forEach((variable, index) => {
            const row = element('div', undefined, 'bulk-var');
            row.append(element('span', '{{' + variable.key + '}}' + (variable.example ? ' (for example ' + variable.example + ')' : '')));
            const source = element('select');
            source.setAttribute('aria-label', 'Fill {{' + variable.key + '}} with');
            for (const [value, text] of VOICE_PARAM_SOURCES) { const option = element('option', text); option.value = value; source.append(option); }
            source.value = state.params[index].source;
            const fixed = element('input');
            fixed.type = 'text';
            fixed.maxLength = 1024;
            fixed.autocomplete = 'off';
            fixed.setAttribute('aria-label', 'Fixed text for {{' + variable.key + '}}');
            fixed.value = state.params[index].value;
            fixed.hidden = state.params[index].source !== 'custom';
            source.addEventListener('change', () => { state.params[index].source = source.value; fixed.hidden = source.value !== 'custom'; if (!fixed.hidden) fixed.focus(); });
            fixed.addEventListener('input', () => { fixed.value = fixed.value.replace(/[\t\r\n]+/g, ' '); state.params[index].value = fixed.value; });
            row.append(source, fixed);
            nodes.push(row);
          });
          if (!variables.length) nodes.push(element('p', 'This template has no variables.', 'hint'));
          const current = state.templates.find((entry) => entry.name === state.template.name && entry.language === state.template.language);
          if (current && current.headerFormat !== 'NONE' && current.headerFormat !== 'TEXT' && !current.headerImageConfigured) {
            nodes.push(element('p', 'This template needs a header ' + current.headerFormat.toLowerCase() + '. Set a default under Config > WhatsApp Business > Template images, or the intro cannot be sent.', 'error-text'));
          }
        }
      }
      templateBox.replaceChildren(...nodes, templateStatus);
    }
    renderTemplate();
    if (whatsappAvailable()) {
      fetchTemplateList().then((list) => { state.templates = list.filter((entry) => entry.sendable); renderTemplate(); })
        .catch((error) => { state.loadError = 'Could not load templates. ' + errorMessage(error); renderTemplate(); });
    }

    panel.append(enabled.node, fieldGrid(interest, district, stateField), location.node, people, templateBox);
    return {
      node: panel,
      value() {
        const ids = boxes.filter((box) => box.checked).map((box) => box.value);
        if (enabled.value() && !ids.length) throw new Error('Tick at least one employee under When someone is interested.');
        const params = state.params.map((param) => (param.source === 'custom' ? { value: param.value.trim() } : { source: param.source }));
        if (params.some((param) => 'value' in param && !param.value)) throw new Error('Enter the fixed text for every template variable you set to Fixed text.');
        return {
          enabled: enabled.value(), interestField: interest.value(), districtField: district.value(), stateField: stateField.value(), updateCustomerLocation: location.value(),
          assignEmployeeIds: ids, template: { name: state.template.name, language: state.template.language, params }
        };
      }
    };
  }
  function voiceDefaultParams(count) {
    return Array.from({ length: count }, (_, index) => ({ source: ['customer_name', 'handler_name', 'handler_phone'][index] || 'custom', value: '' }));
  }

  function voiceFactList(call) {
    const list = element('dl', undefined, 'device-facts ai-call-facts');
    const add = (label, value) => { if (value !== '' && value !== null && value !== undefined) list.append(fact(label, value)); };
    add('Requested', dateText(call.requestedAt));
    if (call.startedAt) add('Started', dateText(call.startedAt));
    add('Phone', call.phone || '');
    add('Agent', call.agentName);
    if (call.requestedBy) add('Requested by', call.requestedBy);
    if (call.qaScore !== null && call.qaScore !== undefined) add('QA score', String(call.qaScore) + ' / 100');
    add('Language', call.language || '');
    if (call.requestedLanguage) add('Asked to start in', (voiceState.languages.find((language) => language.code === call.requestedLanguage) || { name: call.requestedLanguage }).name);
    const answers = call.extracted && typeof call.extracted === 'object' ? Object.entries(call.extracted) : [];
    for (const [key, value] of answers) add(key, value === null ? 'Not said' : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value));
    return list;
  }
  function voiceRecordingNode(call) {
    const recording = call.recording;
    if (!recording) return null;
    const wrap = element('div', undefined, 'ai-call-recording');
    const play = element('button', 'Play recording', 'secondary');
    play.type = 'button';
    play.addEventListener('click', () => {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.src = recording.url;
      audio.setAttribute('aria-label', 'Call recording');
      play.replaceWith(audio);
      audio.play().catch(() => undefined);
    });
    const save = element('a', 'Download', 'button secondary');
    save.href = recording.url;
    save.download = 'ai-call-' + call.id + '.mp3';
    save.rel = 'noopener noreferrer';
    wrap.append(play, save);
    if (!recording.stored) wrap.append(element('span', 'This is the vendor’s link and may expire after a few days.', 'hint'));
    return wrap;
  }
  function voiceTranscriptNode(call) {
    if (!call.hasTranscript) return null;
    const wrap = element('div', undefined, 'ai-call-transcript');
    const show = element('button', 'Show transcript', 'secondary');
    show.type = 'button';
    show.addEventListener('click', async () => {
      show.disabled = true;
      try {
        const data = await api('/voice/calls/' + encodeURIComponent(call.id));
        const text = data && data.call && typeof data.call.transcript === 'string' ? data.call.transcript : '';
        show.replaceWith(element('pre', text || 'No transcript is stored for this call.', 'cfg-preview cfg-code'));
      } catch (error) { show.disabled = false; wrap.append(element('p', errorMessage(error), 'error-text')); }
    });
    wrap.append(show);
    return wrap;
  }
  function renderAiCall(call, options) {
    const item = element('li', undefined, 'ai-call');
    item.dataset.callId = call.id;
    const head = element('div', undefined, 'ai-call-head');
    head.append(element('span', dateText(call.requestedAt), 'ai-call-time'));
    if (options.showCustomer) {
      if (call.customer && options.onCustomer) {
        const link = element('button', call.customer.name, 'link-button');
        link.type = 'button';
        link.addEventListener('click', () => options.onCustomer(call.customer, link));
        head.append(link);
      } else head.append(element('span', call.customer ? call.customer.name : call.isTest ? 'Test call' : 'Unknown caller', 'ai-call-customer'));
    }
    head.append(element('span', call.direction === 'received' ? 'Received' : 'Placed', 'ai-call-direction'));
    head.append(element('span', VOICE_STATUS[call.status] || 'Other', 'badge ai-' + call.status));
    if (call.isTest && !options.showCustomer) head.append(element('span', 'Test call', 'badge'));
    if (call.requestedLanguage) head.append(element('span', 'Language: ' + (voiceState.languages.find((language) => language.code === call.requestedLanguage) || { name: call.requestedLanguage }).name, 'ai-call-direction'));
    if (call.outcome) head.append(element('span', call.outcome, 'ai-call-outcome'));
    if (typeof call.durationSeconds === 'number') head.append(element('span', durationText(call.durationSeconds), 'ai-call-duration'));
    item.append(head);
    if (call.summary) item.append(element('p', call.summary, 'ai-call-summary'));
    if (call.followUp) item.append(voiceFollowUpChip(call.followUp));
    if (call.errorCode) item.append(element('p', 'Could not be sent. ' + voiceReason(call.errorCode), 'error-text'));
    const details = element('details', undefined, 'ai-call-details');
    details.append(element('summary', 'Details'));
    details.append(voiceFactList(call));
    for (const node of [voiceTranscriptNode(call), voiceRecordingNode(call)]) if (node) details.append(node);
    item.append(details);
    return item;
  }

  function createAiCallsWidget(options) {
    const state = { cursor: null, version: 0, controller: null, timer: 0, polls: 0, signature: '' };
    const listNode = () => byId(options.listId);
    function stopTimer() { clearTimeout(state.timer); state.timer = 0; }
    async function fetchPage(append, fromTimer) {
      stopTimer();
      const version = ++state.version;
      if (state.controller) state.controller.abort();
      const controller = new AbortController();
      state.controller = controller;
      if (!fromTimer) state.polls = 0;
      const params = options.params();
      params.set('limit', String(options.pageSize));
      if (append && state.cursor) params.set('cursor', state.cursor);
      if (!fromTimer) message(options.statusId, append ? 'Loading more…' : listNode().childElementCount ? '' : 'Loading AI calls…');
      let data;
      try { data = await api(options.path() + '?' + params, { signal: controller.signal }); }
      catch (error) {
        if (error.name === 'AbortError' || version !== state.version) return;
        if (!fromTimer) message(options.statusId, 'Could not load AI calls. ' + errorMessage(error));
        return;
      }
      if (version !== state.version) return;
      const items = Array.isArray(data.items) ? data.items : [];
      const signature = items.map((call) => call.id + call.updatedAt).join();
      if (!(fromTimer && signature === state.signature)) {
        if (!append) listNode().replaceChildren();
        for (const call of items) listNode().append(renderAiCall(call, options));
      }
      if (!append) state.signature = signature;
      state.cursor = typeof data.nextCursor === 'string' ? data.nextCursor : null;
      byId(options.moreId).hidden = !state.cursor;
      message(options.statusId, listNode().childElementCount ? '' : options.emptyText());
      // Waiting calls change by themselves; look again for a few minutes while anyone is looking.
      const waiting = !append && items.some((call) => call.status === 'queued' || call.status === 'in_progress');
      if (waiting && state.polls < 40) state.timer = setTimeout(() => { if (listNode().offsetParent !== null) { state.polls++; fetchPage(false, true); } }, 8000);
    }
    byId(options.moreId).addEventListener('click', () => fetchPage(true, false));
    return {
      load: () => fetchPage(false, false),
      cancel() { stopTimer(); state.version++; if (state.controller) state.controller.abort(); },
      clear() { listNode().replaceChildren(); message(options.statusId, ''); byId(options.moreId).hidden = true; state.signature = ''; }
    };
  }
  function aiEmptyText() {
    return voiceReadyAgents().length ? 'No AI calls yet.' : 'No AI calls yet. Add a voice agent under Config > Voice agents to start.';
  }

  const drawerAi = createAiCallsWidget({
    listId: 'drawer-ai-list', statusId: 'drawer-ai-status', moreId: 'drawer-ai-more', pageSize: 5, emptyText: aiEmptyText,
    path: () => '/customers/' + encodeURIComponent(drawerState.id) + '/voice-calls', params: () => new URLSearchParams()
  });
  const detailAi = createAiCallsWidget({
    listId: 'customer-ai-list', statusId: 'customer-ai-status', moreId: 'customer-ai-more', pageSize: 10, emptyText: aiEmptyText,
    path: () => '/customers/' + encodeURIComponent(customerDetail.customer.id) + '/voice-calls', params: () => new URLSearchParams()
  });

  async function voiceEnsureAgents() {
    if (voiceState.loaded || !features.customers) return;
    await voiceLoad();
  }
  function voiceUpdateButtons() {
    const ready = features.customers && voiceReadyAgents().length > 0;
    for (const id of ['drawer-call-ai', 'customer-detail-callai']) byId(id).hidden = !ready;
    byId('drawer-ai-empty-hint').hidden = !features.customers || ready || !voiceState.loaded;
    byId('customer-ai-empty-hint').hidden = !features.customers || ready || !voiceState.loaded;
    byId('customers-aicalls').hidden = !features.customers;
  }
  function voiceDrawerOpen() {
    drawerAi.clear();
    voiceEnsureAgents().then(voiceUpdateButtons);
    voiceUpdateButtons();
    drawerAi.load();
  }
  function voiceDetailOpen() {
    detailAi.clear();
    voiceEnsureAgents().then(voiceUpdateButtons);
    voiceUpdateButtons();
    detailAi.load();
  }

  // ---- Call with AI ----
  const aiCallDialog = byId('aicall-dialog');
  const aiCall = { customer: null, opener: null, busy: false, after: null };
  function openAiCallDialog(customer, opener, after) {
    const agents = voiceReadyAgents();
    if (!agents.length || aiCall.busy) return;
    aiCall.customer = customer;
    aiCall.opener = opener || null;
    aiCall.after = after || null;
    const select = byId('aicall-agent');
    select.replaceChildren(...agents.map((agent) => { const option = element('option', agent.name + ' · ' + (agent.providerLabel || agent.provider)); option.value = agent.id; return option; }));
    byId('aicall-who').textContent = customer.name + (customer.phone ? ' (' + customer.phone + ')' : '');
    byId('aicall-note').value = '';
    const defaultLanguage = element('option', 'Default (English)');
    defaultLanguage.value = '';
    byId('aicall-language').replaceChildren(defaultLanguage, ...voiceState.languages.map((language) => { const option = element('option', language.name); option.value = language.code; return option; }));
    message('aicall-error', '');
    message('aicall-status', '');
    aiCallDialog.showModal();
    byId('cancel-aicall').focus();
  }
  byId('cancel-aicall').addEventListener('click', () => { if (!aiCall.busy) aiCallDialog.close(); });
  aiCallDialog.addEventListener('cancel', (event) => { if (aiCall.busy) event.preventDefault(); });
  aiCallDialog.addEventListener('close', () => { const opener = aiCall.opener; aiCall.opener = null; if (opener && opener.isConnected) opener.focus(); });
  byId('aicall-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (aiCall.busy || !aiCall.customer) return;
    aiCall.busy = true;
    const submit = byId('confirm-aicall');
    submit.disabled = byId('cancel-aicall').disabled = true;
    message('aicall-error', '');
    message('aicall-status', 'Placing the call…');
    try {
      const body = { agentId: byId('aicall-agent').value, customerIds: [aiCall.customer.id] };
      const noteText = byId('aicall-note').value.trim();
      if (noteText) body.note = noteText;
      if (byId('aicall-language').value) body.language = byId('aicall-language').value;
      const data = await api('/voice/calls', { method: 'POST', body: JSON.stringify(body) });
      const result = Array.isArray(data.results) ? data.results[0] : null;
      if (result && result.status === 'queued') {
        message('aicall-status', '');
        const after = aiCall.after;
        aiCallDialog.close();
        if (after) after('AI call requested. The result appears under AI calls when the agent finishes.');
      } else {
        message('aicall-status', '');
        message('aicall-error', result && result.status === 'skipped' ? voiceReason(result.reason) : 'The call could not be sent. ' + voiceReason(result && result.reason));
        const after = aiCall.after;
        if (after && result && result.status === 'failed') after('');
      }
    } catch (error) {
      message('aicall-status', '');
      message('aicall-error', errorMessage(error));
    } finally {
      aiCall.busy = false;
      submit.disabled = byId('cancel-aicall').disabled = false;
    }
  });
  function aiCallTarget(kind) {
    if (kind === 'drawer') return drawerState.customer || { id: drawerState.id, name: drawerState.name || 'Customer', phone: '' };
    return customerDetail ? customerDetail.customer : null;
  }
  byId('drawer-call-ai').addEventListener('click', (event) => {
    const target = aiCallTarget('drawer');
    if (target) openAiCallDialog(target, event.currentTarget, (text) => { message('drawer-ai-status', text); drawerAi.load(); });
  });
  byId('customer-detail-callai').addEventListener('click', (event) => {
    const target = aiCallTarget('detail');
    if (target) openAiCallDialog(target, event.currentTarget, (text) => { detailAi.load().then(() => { if (text) message('customer-ai-status', text); }); });
  });

  // ---- AI calls list (Customers tab) ----
  const aiPanelNode = byId('aicalls-view');
  const aiPanelFilters = byId('aicalls-form');
  const aiPanel = createAiCallsWidget({
    listId: 'aicalls-list', statusId: 'aicalls-status', moreId: 'aicalls-more', pageSize: 25, showCustomer: true,
    onCustomer: (customer, opener) => openDrawer({ id: customer.id, name: customer.name }, opener),
    emptyText: () => (aiPanelFilters.querySelector('[name=agentId]').value || aiPanelFilters.querySelector('[name=status]').value || aiPanelFilters.querySelector('[name=direction]').value || aiPanelFilters.querySelector('[name=from]').value || aiPanelFilters.querySelector('[name=to]').value)
      ? 'No AI calls match these filters.' : aiEmptyText(),
    path: () => '/voice/calls',
    params: () => {
      const params = new URLSearchParams();
      for (const name of ['agentId', 'status', 'direction', 'from', 'to']) { const value = aiPanelFilters.querySelector('[name=' + name + ']').value; if (value) params.set(name, value); }
      return params;
    }
  });
  function aiPanelFillAgents() {
    const select = aiPanelFilters.querySelector('[name=agentId]');
    const keep = select.value;
    const all = element('option', 'All agents');
    all.value = '';
    select.replaceChildren(all, ...voiceState.agents.map((agent) => { const option = element('option', agent.name); option.value = agent.id; return option; }));
    select.value = voiceState.agents.some((agent) => agent.id === keep) ? keep : '';
  }
  function aiPanelOpen() {
    if (!features.customers) return;
    if (customerDetail) closeCustomerDetail(false);
    closeDrawer(false);
    byId('customers-browse').hidden = true;
    aiPanelNode.hidden = false;
    aiPanelFillAgents();
    voiceEnsureAgents().then(() => { aiPanelFillAgents(); voiceUpdateButtons(); });
    aiPanelApply();
    byId('aicalls-heading').focus();
  }
  function aiPanelClose() {
    aiPanel.cancel();
    aiPanelNode.hidden = true;
    byId('customers-browse').hidden = false;
    byId('customers-aicalls').focus();
  }
  function aiPanelApply() {
    const from = aiPanelFilters.querySelector('[name=from]').value;
    const to = aiPanelFilters.querySelector('[name=to]').value;
    if (from && to && from > to) { message('aicalls-filter-error', 'The From date must be on or before the To date.'); return; }
    message('aicalls-filter-error', '');
    aiPanel.load();
  }
  aiPanelFilters.addEventListener('change', aiPanelApply);
  aiPanelFilters.addEventListener('reset', () => { queueMicrotask(aiPanelApply); });
  aiPanelFilters.addEventListener('submit', (event) => { event.preventDefault(); aiPanelApply(); });
  byId('customers-aicalls').addEventListener('click', aiPanelOpen);
  byId('aicalls-back').addEventListener('click', aiPanelClose);
  byId('aicalls-refresh').addEventListener('click', aiPanelApply);
`;
