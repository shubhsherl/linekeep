import { communityReleasesUrl } from "../modules/app-download/community-build";
import { voiceClientJavaScript } from "./voice-client";
import { aiCallsClientJavaScript } from "./aicalls-client";

export const clientJavaScript = String.raw`(() => {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const audio = byId('audio');
  const employees = new Map();
  // var: updateEmployees can run before the settings code below has been evaluated.
  var defaultHandlerShown = false;
  const callTypeNames = { incoming: 'Incoming', outgoing: 'Outgoing', missed: 'Missed', rejected: 'Rejected', blocked: 'Blocked', voicemail: 'Voicemail', answered_externally: 'Answered externally', unknown: 'Unknown' };
  const statusNames = { pending: 'Pending', failed: 'Failed', complete: 'Complete', deleted: 'Deleted' };
  const matchNames = { filename: 'Filename match', media_metadata: 'Media metadata', call_log: 'Call log match', unmatched: 'Unmatched metadata' };
  const statusNotes = {
    pending: 'Waiting for the device to finish uploading. Audio is not available yet.',
    failed: 'The upload failed. Audio is not available.',
    complete: 'Audio is ready. Playback links are generated only when needed.',
    deleted: 'Audio permanently deleted. This entry is retained for reference.'
  };
  let player = null;
  let playerVersion = 0;
  let playbackController;
  let deleteTarget = null;
  let deleting = false;
  let invitationExpiresAt = 0;
  let invitationTimer;
  let invitationVersion = 0;
  let invitationController;
  let invitationPending = false;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  function message(id, text) {
    const node = byId(id);
    node.textContent = text;
    node.hidden = !text;
  }
  function errorMessage(error) {
    return error instanceof Error ? error.message : 'The request could not be completed. Please try again.';
  }
  function dateText(value) {
    if (!value) return 'Not available';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? 'Not available' : date.toLocaleString();
  }
  function durationText(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return 'Not available';
    const whole = Math.floor(seconds);
    return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
  }
  async function api(path, options = {}) {
    let response;
    try {
      response = await fetch('/v1/admin' + path, {
        ...options,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json', ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) }
      });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('Cannot reach the server. Check your connection and try again.');
    }
    return readApiResponse(response);
  }
  async function readApiResponse(response) {
    if (response.status === 401 || response.status === 403) {
      byId('auth-notice').hidden = false;
      throw new Error('Your admin session is unavailable. Sign in again to continue.');
    }
    let data;
    try { data = await response.json(); }
    catch {
      if (response.redirected) byId('auth-notice').hidden = false;
      throw new Error('The server did not return JSON. Your session may have expired; sign in again or refresh the page.');
    }
    if (!response.ok) {
      const detail = data && data.error && typeof data.error.message === 'string' ? data.error.message : 'The server rejected this request.';
      const requestId = data && typeof data.requestId === 'string' ? ' Request ID: ' + data.requestId : '';
      const failure = new Error(detail + requestId);
      failure.status = response.status;
      failure.code = data && data.error && typeof data.error.code === 'string' ? data.error.code : '';
      throw failure;
    }
    byId('auth-notice').hidden = true;
    return data;
  }
  // Uploads one file as the raw request body. Resolves with the stored attachment: { attachmentId, kind, mimeType, fileName, size }.
  async function uploadAttachment(file, signal) {
    let response;
    try {
      response = await fetch('/v1/admin/whatsapp/attachments?fileName=' + encodeURIComponent(file.name), {
        method: 'POST',
        body: file,
        signal,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json', 'Content-Type': file.type }
      });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('Cannot reach the server. Check your connection and try again.');
    }
    const data = await readApiResponse(response);
    if (!data || typeof data.attachmentId !== 'string' || !['image', 'video', 'document'].includes(data.kind)) throw new Error('The server returned an unreadable upload result. Please try again.');
    return { attachmentId: data.attachmentId, kind: data.kind, mimeType: typeof data.mimeType === 'string' ? data.mimeType : file.type, fileName: typeof data.fileName === 'string' && data.fileName ? data.fileName : file.name, size: Number.isFinite(data.size) ? data.size : file.size };
  }
  let directoryVersion = 0;
  let directoryController;
  let directoryReady = false;
  let createManagerFields = null;
  function rememberEmployee(employee) {
    if (!employee || typeof employee.id !== 'string' || typeof employee.name !== 'string') return;
    employees.set(employee.id, employee);
  }
  function updateEmployees() {
    for (const id of ['call-history-employee', 'devices-employee', 'customers-employee', 'whatsapp-employee', 'invitation-employee', 'assignment-employee']) {
      const select = byId(id);
      const selected = select.value;
      const choices = document.createDocumentFragment();
      const empty = element('option', ['call-history-employee', 'devices-employee', 'customers-employee', 'whatsapp-employee'].includes(id) ? 'All employees' : 'Select an employee');
      empty.value = '';
      choices.append(empty);
      for (const employee of employees.values()) {
        if (id === 'assignment-employee' && !employee.active) continue;
        const option = element('option', employee.name + ' · ' + employee.id + (employee.active ? '' : ' (inactive)'));
        option.value = employee.id;
        choices.append(option);
      }
      select.replaceChildren(choices);
      if (selected && !Array.from(select.options).some((option) => option.value === selected)) {
        const unavailable = element('option', selected + ' (unavailable)');
        unavailable.value = selected;
        unavailable.disabled = true;
        select.append(unavailable);
      }
      select.value = selected;
    }
    if (createManagerFields) createManagerFields.refresh();
    if (defaultHandlerShown) renderDefaultHandler();
    renderAnalyticsEmployeeChoices();
    updateActivityEmployees();
    updateInvitationAvailability();
  }
  function readPage(data) {
    if (!data || !Array.isArray(data.items) || !(data.nextCursor === null || typeof data.nextCursor === 'string')) throw new Error('The server returned an unreadable page. Please refresh.');
    return data;
  }
  async function loadDirectory() {
    const version = ++directoryVersion;
    if (directoryController) directoryController.abort();
    directoryController = new AbortController();
    directoryReady = false;
    byId('refresh-directory').disabled = true;
    message('directory-error', '');
    message('directory-status', 'Loading employee choices…');
    try {
      const directory = new Map();
      let cursor = null;
      const seen = new Set();
      do {
        const params = new URLSearchParams({ limit: '100' });
        if (cursor) params.set('cursor', cursor);
        const data = readPage(await api('/employees?' + params, { signal: directoryController.signal }));
        if (version !== directoryVersion) return false;
        for (const employee of data.items) {
          if (!employee || typeof employee.id !== 'string' || typeof employee.name !== 'string') throw new Error('An employee could not be read. Please refresh.');
          directory.set(employee.id, employee);
        }
        cursor = data.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error('Employee pagination did not advance. Please refresh.');
        seen.add(cursor);
      } while (cursor);
      employees.clear();
      for (const employee of directory.values()) rememberEmployee(employee);
      directoryReady = true;
      updateEmployees();
      message('directory-status', employees.size + ' employees available in selectors.');
      return true;
    } catch (error) {
      if (version !== directoryVersion || error.name === 'AbortError') return false;
      message('directory-status', 'Employee choices could not be refreshed.');
      message('directory-error', errorMessage(error) + ' Use Refresh employee choices to retry.');
      return false;
    } finally {
      if (version === directoryVersion) byId('refresh-directory').disabled = false;
    }
  }
  byId('refresh-directory').addEventListener('click', loadDirectory);
  function button(label, handler, className = 'secondary') {
    const node = element('button', label, className);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }
  function fact(label, value) {
    const wrapper = element('div');
    wrapper.append(element('dt', label), element('dd', value));
    return wrapper;
  }
  function renderRecording(call, options = {}) {
    if (!call || typeof call.id !== 'string' || !call.employee || typeof call.employee.name !== 'string') throw new Error('A recording could not be read. Please refresh.');
    const row = element('div', undefined, 'recording-row');
    row.dataset.recordingId = call.id;
    const info = element('div', undefined, 'recording-info');
    info.append(element('span', call.displayName || 'Unnamed recording', 'recording-name'));
    const knownStatus = Object.hasOwn(statusNames, call.uploadStatus);
    info.append(element('span', knownStatus ? statusNames[call.uploadStatus] : 'Unknown status', 'badge ' + (knownStatus ? call.uploadStatus : '')));
    const actions = element('div', undefined, 'actions');
    const playButton = button('Play', () => startPlayback(call, row), '');
    const downloadButton = button('Download', () => download(call, downloadButton, options.statusId || 'action-status'));
    playButton.disabled = downloadButton.disabled = call.uploadStatus !== 'complete';
    playButton.setAttribute('aria-label', 'Play ' + call.displayName);
    downloadButton.setAttribute('aria-label', 'Download ' + call.displayName);
    actions.append(playButton, downloadButton);
    if (!options.readOnly) {
      const deleteButton = button('Delete recording', () => openDelete('recording', call, deleteButton), 'secondary delete-button');
      deleteButton.disabled = call.uploadStatus === 'deleted';
      deleteButton.setAttribute('aria-label', 'Delete recording ' + call.displayName);
      actions.append(deleteButton);
    }
    const details = element('details', undefined, 'row-details');
    details.append(element('summary', 'Recording details'));
    details.append(element('p', 'Recording ID: ' + call.id), element('p', 'Uploaded: ' + dateText(call.uploadedAt)),
      element('p', 'Size: ' + (typeof call.actualBytes === 'number' ? call.actualBytes.toLocaleString() + ' bytes' : 'Unknown')),
      element('p', matchNames[call.matchStatus] || 'Metadata unavailable'),
      element('p', statusNotes[call.uploadStatus] || 'Audio is unavailable for this status.'));
    row.append(info, actions, details);
    return row;
  }

  const historyForm = byId('call-history-form');
  const historyList = byId('call-history-list');
  let historyQuery = new URLSearchParams({ limit: '50' });
  let historyCursors = [null];
  let historyPage = 0;
  let historyNext = null;
  let historyLoading = false;
  let historyVersion = 0;
  let historyController;
  function renderCallHistory(call, options = {}) {
    const isCall = call && call.kind === 'call';
    if (!call || !['call', 'recording'].includes(call.kind) || typeof call.id !== 'string' || typeof call.deviceId !== 'string' ||
        !call.employee || typeof call.employee.id !== 'string' || typeof call.employee.name !== 'string' ||
        typeof call.createdAt !== 'string' || !Number.isFinite(Date.parse(call.createdAt)) ||
        !Array.isArray(call.recordings) ||
        (call.startedAt !== undefined && !Number.isFinite(Date.parse(call.startedAt))) ||
        (isCall && (typeof call.startedAt !== 'string' || !Number.isInteger(call.durationSeconds) ||
          call.durationSeconds < 0 || call.durationSeconds > 604800 || !Object.hasOwn(callTypeNames, call.callType)))) {
      throw new Error('A call history entry could not be read. Please refresh.');
    }
    const row = element('article', undefined, 'history-row');
    row.dataset.callLogId = call.id;
    row.dataset.kind = call.kind;
    const caller = element('div', undefined, 'caller-cell');
    const linked = isCall && features.customers && !options.readOnly && call.customer && typeof call.customer.id === 'string' && typeof call.customer.name === 'string' ? call.customer : null;
    const heading = element('h3', linked ? undefined : isCall ? call.callerName || 'Unknown caller' : 'Unlinked recording');
    if (linked) {
      const customerButton = button(linked.name, () => openDrawer(linked, customerButton), 'link-button');
      customerButton.title = 'View customer';
      customerButton.dataset.customerLink = linked.id;
      heading.append(customerButton);
    }
    caller.append(heading);
    caller.append(element('p', isCall ? call.remoteNumber || 'Unknown / restricted number' : call.recordings[0]?.remoteNumber || 'Unknown number', 'muted'));
    const employee = element('div', undefined, 'employee-cell');
    employee.append(element('span', 'Employee', 'cell-label'), element('span', call.employee.name));
    const time = element('div', undefined, 'time-cell');
    time.append(element('span', call.startedAt ? isCall ? 'Call time' : 'Recording time' : 'Upload time', 'cell-label'),
      element('span', dateText(call.startedAt || call.createdAt)));
    const type = element('div', undefined, 'type-cell');
    type.append(element('span', isCall ? callTypeNames[call.callType] : 'Unlinked', 'badge'),
      element('span', durationText(isCall ? call.durationSeconds : call.recordings[0]?.durationSeconds)));
    const line = element('div', undefined, 'line-cell');
    line.append(element('span', 'Local line / SIM', 'cell-label'), element('span', isCall ? call.localNumber || 'Unknown local number' : 'Unknown local number'),
      element('span', isCall ? call.simLabel || 'Unknown SIM' : 'Unknown SIM', 'muted'));
    const details = element('details', undefined, 'row-details');
    details.append(element('summary', 'Call details'), element('p', 'Entry ID: ' + call.id),
      element('p', 'Employee ID: ' + call.employee.id), element('p', 'Enrollment ID: ' + call.deviceId));
    if (isCall) details.append(element('p', 'Phone account: ' + (call.phoneAccountId || 'Unknown')));
    else details.append(element('p', 'No unambiguous call match. This recording has not been assigned a call type or local line.'));
    caller.append(details);
    if (isCall && !options.readOnly) {
      const deleteButton = button('Delete call log', () => openDelete('call', call, deleteButton), 'secondary delete-button history-delete');
      deleteButton.setAttribute('aria-label', 'Delete call log for ' + (call.callerName || call.remoteNumber || 'unknown caller') + ' · ' + dateText(call.startedAt));
      caller.append(deleteButton);
    }
    row.append(caller, employee, time, type, line);
    if (call.recordings.length) {
      const recordings = element('div', undefined, 'row-recordings');
      for (const recording of call.recordings) recordings.append(renderRecording(recording, options));
      row.append(recordings);
    } else {
      type.append(element('span', 'No recording', 'hint'));
    }
    return row;
  }
  function updateHistoryPagination() {
    byId('call-history-previous').disabled = historyLoading || historyPage === 0;
    byId('call-history-next').disabled = historyLoading || !historyNext;
    byId('call-history-refresh').disabled = historyLoading;
    byId('call-history-page').textContent = 'Page ' + (historyPage + 1);
  }
  function cancelCallHistory() {
    historyVersion++;
    if (historyController) historyController.abort();
    if (!historyLoading) return;
    historyLoading = false;
    byId('call-history-results').setAttribute('aria-busy', 'false');
    message('call-history-status', 'Loading cancelled. Return to Call history or use Refresh to retry.');
    updateHistoryPagination();
  }
  async function loadCallHistory() {
    const version = ++historyVersion;
    if (historyController) historyController.abort();
    historyController = new AbortController();
    closePlayer();
    historyLoading = true;
    historyNext = null;
    updateHistoryPagination();
    historyList.replaceChildren();
    byId('call-history-results').setAttribute('aria-busy', 'true');
    message('call-history-error', '');
    message('call-history-status', 'Loading call history…');
    const params = new URLSearchParams(historyQuery);
    if (historyCursors[historyPage]) params.set('cursor', historyCursors[historyPage]);
    try {
      const data = readPage(await api('/call-logs?' + params, { signal: historyController.signal }));
      if (version !== historyVersion) return;
      if (data.nextCursor && historyCursors.some((cursor, index) => index <= historyPage && cursor === data.nextCursor)) throw new Error('Call history pagination did not advance. Clear filters to restart.');
      const content = document.createDocumentFragment();
      for (const call of data.items) content.append(renderCallHistory(call));
      if (!data.items.length) {
        const empty = element('div', undefined, 'empty-state');
        empty.append(element('h3', 'No calls on this page'));
        empty.append(element('p', historyPage > 0 ? 'Go to the previous page or apply filters to restart from the first page.' : historyQuery.size > 1 ? 'Try a wider date range or clear your filters. Unknown numbers do not match a number search; a call-type filter excludes unlinked recordings.' : 'Calls and recordings appear after a device completes setup and grants the required access.'));
        content.append(empty);
      }
      historyList.replaceChildren(content);
      historyNext = data.nextCursor || null;
      message('call-history-status', data.items.length + (data.items.length === 1 ? ' call' : ' calls') + ' on this page · newest first');
    } catch (error) {
      if (version !== historyVersion || error.name === 'AbortError') return;
      historyList.replaceChildren();
      message('call-history-status', 'Call history could not be loaded.');
      message('call-history-error', errorMessage(error) + ' Use Refresh to try this page again.');
    } finally {
      if (version === historyVersion) {
        historyLoading = false;
        byId('call-history-results').setAttribute('aria-busy', 'false');
        updateHistoryPagination();
      }
    }
  }
  function applyHistoryFilters() {
    message('call-history-filter-error', '');
    const form = new FormData(historyForm);
    const updated = new URLSearchParams();
    for (const name of ['employeeId', 'callType', 'number', 'limit']) {
      const value = String(form.get(name) || '').trim();
      if (value) updated.set(name, value);
    }
    if (form.get('hasRecording') === 'true') updated.set('hasRecording', 'true');
    for (const name of ['from', 'to']) {
      const value = String(form.get(name) || '');
      if (!value) continue;
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) {
        message('call-history-filter-error', 'Choose a valid date and time.');
        historyForm.elements.namedItem(name).focus();
        return;
      }
      updated.set(name, date.toISOString());
    }
    if (updated.has('from') && updated.has('to') && updated.get('from') > updated.get('to')) {
      message('call-history-filter-error', 'The From date must be before or equal to the To date.');
      historyForm.elements.namedItem('to').focus();
      return;
    }
    historyQuery = updated;
    historyCursors = [null];
    historyPage = 0;
    loadCallHistory();
  }
  historyForm.addEventListener('submit', (event) => { event.preventDefault(); applyHistoryFilters(); });
  historyForm.addEventListener('reset', () => { queueMicrotask(applyHistoryFilters); });
  byId('call-history-refresh').addEventListener('click', loadCallHistory);
  byId('call-history-previous').addEventListener('click', () => {
    if (historyLoading || historyPage === 0) return;
    historyPage--;
    loadCallHistory();
  });
  byId('call-history-next').addEventListener('click', () => {
    if (historyLoading || !historyNext) return;
    historyCursors = historyCursors.slice(0, historyPage + 1);
    historyCursors.push(historyNext);
    historyPage++;
    loadCallHistory();
  });

  async function playbackLink(call, signal) {
    const data = await api('/calls/' + encodeURIComponent(call.id) + '/playback', { method: 'POST', body: '{}', signal });
    if (!data || typeof data.url !== 'string' || typeof data.expiresAt !== 'string') throw new Error('The server returned an invalid playback link.');
    let url;
    try { url = new URL(data.url, location.origin); } catch { throw new Error('The server returned an invalid playback link.'); }
    if ((url.protocol !== 'https:' && !(url.origin === location.origin && url.protocol === 'http:')) || url.username || url.password) throw new Error('The server returned an unsafe playback link.');
    const expiresAt = Date.parse(data.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error('The playback link has already expired. Please try again.');
    return { url: url.href, expiresAt };
  }
  function closePlayer() {
    playerVersion++;
    if (playbackController) playbackController.abort();
    player = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    byId('player-panel').hidden = true;
    byId('call-history-panel').append(byId('player-panel'));
    byId('retry-playback').hidden = true;
    message('player-status', '');
  }
  async function refreshPlayback(position = 0) {
    if (!player || player.loading) return;
    const selected = player;
    const version = playerVersion;
    selected.loading = true;
    audio.pause();
    message('player-status', 'Getting a fresh, private playback link…');
    byId('retry-playback').hidden = true;
    playbackController = new AbortController();
    try {
      const link = await playbackLink(selected.call, playbackController.signal);
      if (version !== playerVersion || selected !== player) return;
      selected.expiresAt = link.expiresAt;
      selected.position = position;
      audio.src = link.url;
      audio.load();
      selected.loading = false;
      message('player-status', 'Private link expires ' + dateText(new Date(link.expiresAt).toISOString()) + '. If this format is unsupported, use Download.');
      try { await audio.play(); }
      catch (error) {
        if (selected !== player) return;
        if (error.name === 'NotAllowedError') message('player-status', 'Your recording is ready. Press Play in the audio controls to start.');
        else if (error.name !== 'AbortError') {
          message('player-status', 'Playback could not start. Refresh the link or download the recording if your browser does not support its audio format.');
          byId('retry-playback').hidden = false;
        }
      }
    } catch (error) {
      if (version !== playerVersion || error.name === 'AbortError') return;
      message('player-status', errorMessage(error));
      byId('retry-playback').hidden = false;
    } finally {
      if (selected === player) selected.loading = false;
    }
  }
  function startPlayback(call, row) {
    closePlayer();
    player = { call, expiresAt: 0, loading: false, position: 0, retried: false };
    byId('player-title').textContent = call.displayName || 'Call recording';
    row.append(byId('player-panel'));
    byId('player-panel').hidden = false;
    byId('player-title').focus({ preventScroll: true });
    byId('player-panel').scrollIntoView({ block: 'nearest' });
    refreshPlayback();
  }
  audio.addEventListener('loadedmetadata', () => {
    if (!player || !player.position) return;
    const position = Number.isFinite(audio.duration) ? Math.min(player.position, Math.max(0, audio.duration - 0.1)) : player.position;
    audio.currentTime = position;
    player.position = 0;
  });
  audio.addEventListener('play', () => {
    if (player && !player.loading && Date.now() >= player.expiresAt) refreshPlayback(audio.currentTime);
  });
  audio.addEventListener('error', () => {
    if (!player || player.loading || !audio.getAttribute('src')) return;
    if (Date.now() >= player.expiresAt && !player.retried) {
      player.retried = true;
      refreshPlayback(audio.currentTime);
      return;
    }
    message('player-status', 'Audio could not be played. Refresh the link, or use Download if this format is not supported by your browser.');
    byId('retry-playback').hidden = false;
  });
  byId('retry-playback').addEventListener('click', () => { if (player) { player.retried = false; refreshPlayback(audio.currentTime); } });
  byId('close-player').addEventListener('click', () => { closePlayer(); byId('call-history-refresh').focus(); });

  async function download(call, downloadButton, statusId = 'action-status') {
    downloadButton.disabled = true;
    downloadButton.textContent = 'Downloading…';
    message(statusId, 'Preparing download for ' + call.displayName + '…');
    try {
      const link = await playbackLink(call);
      const downloadUrl = new URL(link.url);
      // The Worker supports attachment disposition; external signed URLs must stay unchanged.
      if (downloadUrl.origin === location.origin) downloadUrl.searchParams.set('download', '1');
      const response = await fetch(downloadUrl, { credentials: 'same-origin', cache: 'no-store', referrerPolicy: 'no-referrer' });
      if (!response.ok) throw new Error('The audio download failed. Try again to request a fresh link.');
      const contentType = response.headers.get('Content-Type') || '';
      if (!/^(audio\/|application\/octet-stream(?:;|$))/i.test(contentType)) throw new Error('The server did not return audio. Your session may have expired; sign in again and retry.');
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = element('a');
      anchor.href = objectUrl;
      anchor.download = call.displayName || 'recording';
      anchor.hidden = true;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
      message(statusId, 'Download ready for ' + call.displayName + '. Check your browser downloads.');
    } catch (error) {
      message(statusId, 'Download failed. ' + errorMessage(error));
    } finally {
      downloadButton.disabled = false;
      downloadButton.textContent = 'Download';
    }
  }
  function openDelete(kind, item, opener) {
    if (deleting) return;
    deleteTarget = { kind, item, opener };
    const isHistory = kind === 'call';
    const label = isHistory ? 'call log' : 'recording';
    byId('delete-title').textContent = 'Delete this ' + label + '?';
    byId('delete-description').textContent = isHistory
      ? 'This call log will be removed from the call history. Its recordings are kept as unlinked audio. Deleted call metadata is retained internally to prevent re-import and incorrect recording matches. The original call log and recordings on the phone are untouched. This cannot be undone.'
      : 'This recording’s stored audio will be permanently removed from Linekeep. Its call log and other recordings are kept. The original recording and call log on the phone are untouched. This cannot be undone.';
    byId('delete-name').textContent = (isHistory
      ? [item.callerName, item.remoteNumber || 'Unknown / restricted number', dateText(item.startedAt)].filter(Boolean).join(' · ')
      : item.displayName || 'Unnamed recording') + ' · ' + item.employee.name + ' · ' + item.id;
    byId('confirm-delete').textContent = 'Delete ' + label;
    byId('cancel-delete').textContent = 'Keep ' + label;
    message('delete-error', '');
    byId('delete-dialog').showModal();
    byId('cancel-delete').focus();
  }
  byId('cancel-delete').addEventListener('click', () => { if (!deleting) byId('delete-dialog').close(); });
  byId('delete-dialog').addEventListener('cancel', (event) => { if (deleting) event.preventDefault(); });
  byId('delete-dialog').addEventListener('close', () => {
    const opener = deleteTarget?.opener;
    deleteTarget = null;
    if (!deleting) (opener?.isConnected ? opener : byId('call-history-refresh')).focus();
  });
  byId('delete-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!deleteTarget || deleting) return;
    deleting = true;
    byId('delete-dialog').setAttribute('aria-busy', 'true');
    byId('confirm-delete').disabled = byId('cancel-delete').disabled = true;
    byId('confirm-delete').textContent = 'Deleting…';
    message('delete-error', '');
    const target = deleteTarget;
    const isHistory = target.kind === 'call';
    try {
      await api((isHistory ? '/call-logs/' : '/calls/') + encodeURIComponent(target.item.id), { method: 'DELETE', body: '{}' });
      // Refresh clears any player attached to the removed row, including pending
      // playback requests. Kept audio can be played again from its unlinked row.
      closePlayer();
      byId('delete-dialog').close();
      message('action-status', isHistory
        ? 'Call log deleted. Recordings are kept as unlinked audio. Phone originals are untouched.'
        : 'Recording deleted: ' + target.item.displayName + '. Call history and phone originals are untouched.');
      historyCursors = [null];
      historyPage = 0;
      await loadCallHistory();
      byId('call-history-refresh').focus();
    } catch (error) {
      message('delete-error', errorMessage(error));
    } finally {
      deleting = false;
      byId('delete-dialog').setAttribute('aria-busy', 'false');
      byId('confirm-delete').disabled = byId('cancel-delete').disabled = false;
      byId('confirm-delete').textContent = isHistory ? 'Delete call log' : 'Delete recording';
      if (byId('delete-dialog').open) byId('cancel-delete').focus();
    }
  });

  function paginatedList(prefix, path, render) {
    let page = 0;
    let history = [null];
    let next = null;
    let busy = false;
    let version = 0;
    let controller;
    function controls() {
      byId(prefix + '-previous').disabled = busy || page === 0;
      byId(prefix + '-next').disabled = busy || !next;
      byId(prefix + '-refresh').disabled = busy;
      byId(prefix + '-page').textContent = 'Page ' + (page + 1);
    }
    async function load(reset = false) {
      if (reset) { page = 0; history = [null]; }
      const current = ++version;
      if (controller) controller.abort();
      controller = new AbortController();
      const endpoint = path();
      next = null;
      busy = true;
      controls();
      const list = byId(prefix + '-list');
      list.replaceChildren();
      list.setAttribute('aria-busy', 'true');
      message(prefix + '-error', '');
      message(prefix + '-status', endpoint ? 'Loading ' + prefix + '…' : 'Select an employee to view invitation history.');
      try {
        if (!endpoint) return;
        const params = new URLSearchParams({ limit: '20' });
        if (history[page]) params.set('cursor', history[page]);
        const data = readPage(await api(endpoint + (endpoint.includes('?') ? '&' : '?') + params, { signal: controller.signal }));
        if (current !== version) return;
        if (data.nextCursor && history.some((cursor, index) => index <= page && cursor === data.nextCursor)) throw new Error('Pagination did not advance. Refresh to restart.');
        const content = document.createDocumentFragment();
        for (const item of data.items) content.append(render(item));
        list.replaceChildren(content);
        next = data.nextCursor;
        message(prefix + '-status', data.items.length ? data.items.length + ' ' + prefix + ' on this page.' : 'No ' + prefix + ' on this page.');
      } catch (error) {
        if (current !== version || error.name === 'AbortError') return;
        message(prefix + '-status', 'Could not load ' + prefix + '.');
        message(prefix + '-error', errorMessage(error) + ' Use Refresh to retry.');
      } finally {
        if (current === version) { busy = false; list.setAttribute('aria-busy', 'false'); controls(); }
      }
    }
    byId(prefix + '-previous').addEventListener('click', () => { if (!busy && page > 0) { page--; load(); } });
    byId(prefix + '-next').addEventListener('click', () => {
      if (busy || !next) return;
      history = history.slice(0, page + 1);
      history.push(next);
      page++;
      load();
    });
    byId(prefix + '-refresh').addEventListener('click', () => load(true));
    return { load };
  }
  function selectInvitationEmployee(id) {
    clearInvitation();
    byId('invitation-employee').value = id;
    message('invitation-error', '');
    updateInvitationAvailability();
    invitationList.load(true);
  }
  const managerErrors = {
    invalid_manager: 'Choose an active manager. Nobody can report to themselves or to someone who is not a manager.',
    manager_cannot_report: 'A manager cannot report to another manager. Set the role to Employee first, or choose No manager.',
    team_full: 'That manager already has 50 reports. Choose another manager.',
    manager_has_team: 'This manager still has active reports. Choose where to move them first.'
  };
  function employeeErrorMessage(failure) {
    const code = failure && typeof failure.code === 'string' ? failure.code.toLowerCase() : '';
    return Object.prototype.hasOwnProperty.call(managerErrors, code) ? managerErrors[code] : errorMessage(failure);
  }
  function activeManagers(excludeId) {
    return Array.from(employees.values()).filter((candidate) => candidate.active && candidate.role === 'manager' && candidate.id !== excludeId);
  }
  function activeReports(managerId) {
    return Array.from(employees.values()).filter((candidate) => candidate.active && candidate.managerId === managerId);
  }
  function fillManagerSelect(select, selected, excludeId, fallbackName) {
    const none = element('option', 'No manager');
    none.value = '';
    const choices = [none];
    let found = false;
    for (const candidate of activeManagers(excludeId)) {
      const option = element('option', candidate.name);
      option.value = candidate.id;
      choices.push(option);
      if (candidate.id === selected) found = true;
    }
    if (selected && !found) {
      const option = element('option', (fallbackName || selected) + ' (unavailable)');
      option.value = selected;
      choices.push(option);
    }
    select.replaceChildren(...choices);
    select.value = selected || '';
  }
  // Role, Reports to and the notify checkbox shared by the create and edit forms. employee is null when creating.
  function managerFields(employee) {
    const roleLabel = element('label', 'Role');
    const role = element('select');
    role.name = 'role';
    for (const [value, text] of [['employee', 'Employee'], ['manager', 'Manager']]) {
      const option = element('option', text);
      option.value = value;
      role.append(option);
    }
    role.value = employee && employee.role === 'manager' ? 'manager' : 'employee';
    roleLabel.append(role);
    const managerLabel = element('label', 'Reports to');
    const manager = element('select');
    manager.name = 'managerId';
    managerLabel.append(manager);
    const notifyLabel = element('label', undefined, 'checkbox-filter');
    const notify = element('input');
    notify.type = 'checkbox';
    notify.name = 'notifyTeamMessages';
    notify.checked = Boolean(employee && employee.notifyTeamMessages);
    notifyLabel.append(notify, element('span', 'Notify manager of team messages'));
    const notifyHint = element('p', 'Send this manager a push when a customer handled by their team writes.', 'hint');
    let wanted = employee && employee.managerId ? employee.managerId : '';
    function refresh() { fillManagerSelect(manager, wanted, employee ? employee.id : '', employee ? employee.managerName : ''); }
    function sync() {
      const isManager = role.value === 'manager';
      managerLabel.hidden = isManager;
      manager.disabled = isManager;
      notifyLabel.hidden = notifyHint.hidden = !isManager;
    }
    function reset() { wanted = ''; role.value = 'employee'; notify.checked = false; refresh(); sync(); }
    manager.addEventListener('change', () => { wanted = manager.value; });
    role.addEventListener('change', sync);
    refresh();
    sync();
    return { role, manager, notify, refresh, sync, reset, nodes: [roleLabel, managerLabel, notifyLabel, notifyHint] };
  }
  function renderEmployee(employee) {
    const card = element('article', undefined, 'management-card');
    card.dataset.employeeId = employee.id;
    const heading = element('h3', employee.name);
    const details = element('details', undefined, 'row-details');
    details.append(element('summary', 'Employee details'), element('p', 'Employee ID: ' + employee.id),
      ...(employee.phoneNumber ? [element('p', 'Phone number: ' + employee.phoneNumber)] : []),
      element('p', 'Web sign-in email: ' + (employee.email || 'none') + ' · Web sessions: ' + (Number(employee.webSessions) || 0)),
      element('p', (employee.active ? 'Active' : 'Inactive') + ' · Created ' + dateText(employee.createdAt)));
    details.append(element('p', 'Role: ' + (employee.role === 'manager' ? 'Manager · ' + (employee.notifyTeamMessages ? 'notified when a team customer writes' : 'not notified of team messages') : 'Employee' + (employee.managerName ? ' · reports to ' + employee.managerName : ''))));
    if (employee.lastActiveAt !== undefined) details.append(element('p', 'Last active: ' + (employee.lastActiveAt ? istFull(employee.lastActiveAt) : 'never')));
    const actions = element('div', undefined, 'actions');
    const edit = button('Edit details', () => {
      actions.hidden = true;
      const form = element('form');
      const fields = element('fieldset');
      const label = element('label', 'Employee name');
      const input = element('input');
      input.name = 'name';
      input.value = employee.name;
      input.required = true;
      input.maxLength = 200;
      input.autocomplete = 'name';
      label.append(input);
      const phoneLabel = element('label', 'Phone number (optional)');
      const phoneInput = element('input');
      phoneInput.name = 'phoneNumber';
      phoneInput.type = 'tel';
      phoneInput.value = employee.phoneNumber || '';
      phoneInput.maxLength = 32;
      phoneInput.autocomplete = 'off';
      phoneInput.placeholder = '+919876543210';
      phoneLabel.append(phoneInput);
      const emailLabel = element('label', 'Email for web sign-in (optional)');
      const emailInput = element('input');
      emailInput.name = 'email';
      emailInput.type = 'email';
      emailInput.value = employee.email || '';
      emailInput.maxLength = 254;
      emailInput.autocomplete = 'off';
      emailInput.placeholder = 'name@example.com';
      emailLabel.append(emailInput);
      const team = managerFields(employee);
      const demotePanel = element('div', undefined, 'demote-panel');
      demotePanel.hidden = true;
      demotePanel.setAttribute('role', 'group');
      demotePanel.setAttribute('aria-label', 'Move the team of ' + employee.name + ' before demoting');
      const demoteText = element('p');
      const demoteLabel = element('label', 'Move the team to');
      const demoteTarget = element('select');
      demoteTarget.name = 'moveTeamTo';
      demoteLabel.append(demoteTarget);
      const demoteActions = element('div', undefined, 'actions');
      const demoteConfirm = element('button', 'Demote and move team');
      demoteConfirm.type = 'button';
      demoteConfirm.addEventListener('click', () => { if (!fields.disabled) saveEmployee(demoteTarget.value || null); });
      const demoteCancel = button('Keep as manager', () => { team.role.value = 'manager'; team.sync(); demotePanel.hidden = true; team.role.focus(); });
      demoteActions.append(demoteConfirm, demoteCancel);
      demotePanel.append(demoteText, demoteLabel, demoteActions);
      function openDemotePanel() {
        const count = activeReports(employee.id).length;
        demoteText.textContent = count ? 'This manager has ' + count + ' active ' + plural(count, 'report', 'reports') + '.' : 'This manager still has active reports.';
        const nobody = element('option', 'Nobody (clear)');
        nobody.value = '';
        const choices = [nobody];
        for (const candidate of activeManagers(employee.id)) {
          const option = element('option', candidate.name);
          option.value = candidate.id;
          choices.push(option);
        }
        demoteTarget.replaceChildren(...choices);
        demoteTarget.value = '';
        demotePanel.hidden = false;
        demoteTarget.focus();
      }
      team.role.addEventListener('change', () => { if (employee.role === 'manager' && team.role.value === 'employee' && activeReports(employee.id).length) openDemotePanel(); else demotePanel.hidden = true; });
      const status = element('p');
      status.setAttribute('role', 'status');
      const error = element('p', '', 'error-text');
      error.setAttribute('role', 'alert');
      const controls = element('div', undefined, 'actions');
      const save = element('button', 'Save details');
      save.type = 'submit';
      const cancel = button('Cancel', () => { form.remove(); actions.hidden = false; edit.focus(); });
      controls.append(save, cancel);
      fields.append(label, element('p', 'Correcting a name updates this same employee on historical recordings. If a phone is changing hands, cancel and reassign the device to another employee instead.', 'hint'), phoneLabel, element('p', 'Used for WhatsApp sign-in on the web app, and to fill WhatsApp template messages (for example, who the customer should call). Another active employee cannot have the same number.', 'hint'), emailLabel, element('p', 'The address this employee signs in with on the web app. Changing or clearing it signs the employee out of the web app everywhere.', 'hint'), ...team.nodes, demotePanel, controls);
      form.append(fields, status, error);
      card.append(form);
      input.focus();
      input.select();
      async function saveEmployee(moveTeamTo) {
        const name = input.value.trim();
        fields.disabled = true;
        status.textContent = 'Saving details…';
        error.textContent = '';
        const body = { name, phoneNumber: phoneInput.value.trim() || null, email: emailInput.value.trim() || null };
        const nextRole = team.role.value;
        if ((nextRole === 'manager') !== (employee.role === 'manager')) body.role = nextRole;
        if (nextRole === 'employee') {
          if (team.manager.value !== (employee.managerId || '')) body.managerId = team.manager.value || null;
        } else if (team.notify.checked !== Boolean(employee.notifyTeamMessages)) body.notifyTeamMessages = team.notify.checked;
        if (moveTeamTo !== undefined && body.role === 'employee') body.moveTeamTo = moveTeamTo;
        try {
          const data = await api('/employees/' + encodeURIComponent(employee.id), { method: 'PATCH', body: JSON.stringify(body) });
          const updated = data.employee.lastActiveAt === undefined ? { ...data.employee, lastActiveAt: employee.lastActiveAt } : data.employee;
          rememberEmployee(updated);
          updateEmployees();
          const replacement = renderEmployee(updated);
          card.replaceWith(replacement);
          replacement.querySelector('button').focus();
          message('employee-status', 'Saved details for ' + data.employee.name + '.');
          deviceList.load();
          if (byId('invitation-employee').value === employee.id && invitationExpiresAt) clearInvitation('The name changed. The displayed code was cleared; it remains usable until redeemed, revoked or expired.');
          if (['role', 'managerId', 'moveTeamTo', 'notifyTeamMessages'].some((key) => key in body)) refreshEmployeeViews(employee.id);
        } catch (failure) {
          status.textContent = '';
          if (failure && typeof failure.code === 'string' && failure.code.toLowerCase() === 'manager_has_team') { team.role.value = 'employee'; team.sync(); openDemotePanel(); error.textContent = employeeErrorMessage(failure); }
          else error.textContent = employeeErrorMessage(failure);
        }
        finally { fields.disabled = false; }
      }
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (fields.disabled) return;
        const name = input.value.trim();
        if (!name || name.length > 200) { error.textContent = 'Enter a name between 1 and 200 characters.'; input.focus(); return; }
        if (employee.role === 'manager' && team.role.value === 'employee' && activeReports(employee.id).length) { error.textContent = ''; openDemotePanel(); return; }
        saveEmployee(undefined);
      });
    });
    edit.setAttribute('aria-label', 'Edit details for ' + employee.name);
    const invitations = button('Invitations', () => {
      rememberEmployee(employee);
      updateEmployees();
      selectInvitationEmployee(employee.id);
      byId('invitations-heading').focus();
    });
    invitations.setAttribute('aria-label', 'Invitations for ' + employee.name);
    const devices = button('Devices', () => {
      rememberEmployee(employee);
      updateEmployees();
      byId('devices-employee').value = employee.id;
      deviceList.load(true);
      byId('devices-heading').focus();
    });
    devices.setAttribute('aria-label', 'Devices for ' + employee.name);
    const sessions = Number(employee.webSessions) || 0;
    const signOut = button('Sign out everywhere', async () => {
      signOut.disabled = true;
      message('employees-error', '');
      try {
        await api('/employees/' + encodeURIComponent(employee.id) + '/web-sessions', { method: 'DELETE' });
        const replacement = renderEmployee({ ...employee, webSessions: 0 });
        card.replaceWith(replacement);
        message('employee-status', 'Signed ' + employee.name + ' out of every web browser.');
      } catch (failure) { message('employees-error', errorMessage(failure)); signOut.disabled = false; }
    });
    signOut.disabled = sessions === 0;
    signOut.setAttribute('aria-label', 'Sign out ' + employee.name + ' of the web app everywhere (' + sessions + ' ' + (sessions === 1 ? 'session' : 'sessions') + ')');
    actions.append(edit, invitations, devices, signOut);
    const warnings = [];
    if (employee.active !== false) {
      if (features.webMethods.includes('whatsapp') && !employee.phoneNumber) warnings.push('No phone number: cannot sign in on the web with WhatsApp');
      if (features.webMethods.includes('email') && !employee.email) warnings.push('No email: cannot sign in on the web with email');
      if (employee.phoneShared) warnings.push('Phone number is shared with another active employee');
    }
    const identity = element('div');
    identity.append(heading);
    if (employee.lastActiveAt !== undefined) {
      const lastActive = element('p', employee.lastActiveAt ? 'Last active ' + istWhen(employee.lastActiveAt) : 'Never active', 'hint');
      if (employee.lastActiveAt) lastActive.title = istFull(employee.lastActiveAt);
      identity.append(lastActive);
    }
    const roleChips = element('p', undefined, 'actions');
    const isManager = employee.role === 'manager';
    if (isManager) roleChips.append(element('span', 'Manager', 'badge complete'));
    if (!isManager && employee.managerId) {
      const boss = employee.managerName || (employees.get(employee.managerId) || {}).name || 'a manager';
      roleChips.append(element('span', 'Reports to ' + boss, 'badge'));
    }
    if (roleChips.childElementCount) identity.append(roleChips);
    if (isManager) {
      const reports = activeReports(employee.id);
      const size = Number.isInteger(employee.teamSize) ? employee.teamSize : reports.length;
      const teamDetails = element('details', undefined, 'row-details team-details');
      teamDetails.append(element('summary', 'Team: ' + size));
      if (reports.length) teamDetails.append(element('p', reports.map((report) => report.name).join(', ')));
      else teamDetails.append(element('p', size ? 'The team list is still loading. Refresh the directory.' : 'No active reports yet. Set “Reports to” on an employee to add them.'));
      identity.append(teamDetails);
    }
    if (warnings.length) {
      const chips = element('p', undefined, 'actions');
      for (const text of warnings) chips.append(element('span', text, 'badge pending'));
      identity.append(chips);
    }
    const top = element('div', undefined, 'management-top');
    top.append(identity, actions);
    card.append(top, details);
    return card;
  }
  async function refreshEmployeeViews(focusId) {
    await loadDirectory();
    await employeeList.load();
    const list = byId('employees-list');
    if (list.contains(document.activeElement)) return;
    for (const card of list.querySelectorAll('[data-employee-id]')) {
      if (card.dataset.employeeId === focusId) { const first = card.querySelector('button'); if (first) first.focus(); }
    }
  }
  function renderDevice(device) {
    const card = element('article', undefined, 'management-card');
    card.dataset.deviceId = device.id;
    const top = element('div', undefined, 'management-top');
    const identity = element('div');
    identity.append(element('h3', device.employee.name + ' · ' + (device.model || 'Unknown device model')),
      element('p', (device.revokedAt ? 'Revoked' : 'Enrolled') + ' · Last seen ' + dateText(device.lastSeenAt), 'hint'));
    const facts = element('dl', undefined, 'device-facts');
    facts.append(
      fact('Enrollment ID', device.id),
      fact('Original invitation ID', device.invitationId || 'Unknown'),
      fact('Latest invitation ID', device.lastInvitationId || 'Unknown'),
      fact('Assigned employee', device.employee.name + ' · ' + device.employeeId),
      fact('Reported SIM numbers (unverified)', device.phoneNumbers.length ? device.phoneNumbers.join(', ') : 'Unknown / unavailable'),
      fact('SIM report received', dateText(device.phoneNumbersReportedAt)),
      fact('Last seen', device.lastSeenAt ? dateText(device.lastSeenAt) : 'Not yet seen'),
      fact('Status', device.revokedAt ? 'Revoked · ' + dateText(device.revokedAt) : 'Enrolled'),
      fact('Assigned since', dateText(device.assignedAt)),
      fact('Enrolled', dateText(device.createdAt)),
      fact('App / Android version', (device.appVersion || 'Unknown') + ' / ' + (device.androidVersion || 'Unknown')),
      fact('Pending uploads reported', device.pendingUploads)
    );
    const actions = element('div', undefined, 'actions');
    const assign = button('Reassign', () => openAssignment(device));
    const revoke = button('Revoke device', () => openRevoke('device', device), 'secondary delete-button');
    const recover = button('Recover enrollment', () => openRecovery(device));
    recover.disabled = Boolean(device.revokedAt) || employees.get(device.employeeId)?.active === false;
    recover.setAttribute('aria-label', 'Recover enrollment ' + device.id);
    assign.disabled = revoke.disabled = Boolean(device.revokedAt);
    assign.setAttribute('aria-label', 'Reassign device ' + device.id);
    revoke.setAttribute('aria-label', 'Revoke device ' + device.id);
    actions.append(assign, recover, revoke);
    top.append(identity, actions);
    const details = element('details', undefined, 'row-details');
    details.append(element('summary', 'Enrollment details'), facts);
    card.append(top, details);
    return card;
  }
  let shownInvitationId = null;
  let shownRecoveryDeviceId = null;
  function renderInvitation(invitation) {
    const card = element('article', undefined, 'management-card');
    card.dataset.invitationId = invitation.id;
    const top = element('div', undefined, 'management-top');
    const identity = element('div');
    identity.append(element('h3', (invitation.purpose === 'recovery' ? 'Recovery' : invitation.purpose === 'enrollment' ? 'Enrollment' : 'Unknown purpose') + ' · ' + invitation.status),
      element('p', 'Expires ' + dateText(invitation.expiresAt), 'hint'));
    top.append(identity);
    const facts = element('dl', undefined, 'device-facts');
    facts.append(fact('Invitation ID', invitation.id), fact('Created', dateText(invitation.createdAt)), fact('Expires', dateText(invitation.expiresAt)));
    facts.append(fact('Redeemed enrollment ID', invitation.deviceId || 'Unknown'));
    if (invitation.purpose === 'recovery') facts.append(fact('Recovery target enrollment ID', invitation.recoveryDeviceId || 'Unknown'));
    if (invitation.redeemedAt) facts.append(fact('Redeemed', dateText(invitation.redeemedAt)));
    if (invitation.revokedAt) facts.append(fact('Revoked', dateText(invitation.revokedAt)));
    const details = element('details', undefined, 'row-details');
    details.append(element('summary', 'Invitation details'), facts);
    card.append(top, details);
    if (shownInvitationId === invitation.id && invitation.status !== 'active') clearInvitation('The invitation is ' + invitation.status + '; its code was cleared.');
    if (invitation.status === 'active') top.append(button('Revoke invitation', () => openRevoke('invitation', invitation), 'secondary delete-button'));
    return card;
  }
  const employeeList = paginatedList('employees', () => '/employees', renderEmployee);
  const deviceList = paginatedList('devices', () => {
    const params = new URLSearchParams();
    if (byId('devices-employee').value) params.set('employeeId', byId('devices-employee').value);
    if (byId('devices-show-revoked').checked) params.set('includeRevoked', 'true');
    return '/devices?' + params;
  }, renderDevice);
  const invitationList = paginatedList('invitations', () => {
    if (!byId('invitation-employee').value) return null;
    return '/employees/' + encodeURIComponent(byId('invitation-employee').value) + '/invitations' + (byId('invitations-show-revoked').checked ? '?includeRevoked=true' : '');
  }, renderInvitation);
  byId('devices-show-revoked').addEventListener('change', () => deviceList.load(true));
  byId('invitations-show-revoked').addEventListener('change', () => invitationList.load(true));
  byId('invitations-refresh').addEventListener('click', () => clearInvitation('The displayed code was cleared while refreshing invitation history.'));
  byId('devices-employee').addEventListener('change', () => deviceList.load(true));
  byId('invitation-employee').addEventListener('change', () => selectInvitationEmployee(byId('invitation-employee').value));
  byId('employees-refresh').addEventListener('click', loadDirectory);
  const createTeam = managerFields(null);
  createManagerFields = createTeam;
  byId('employee-form').querySelector('button[type=submit]').before(...createTeam.nodes);
  byId('employee-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = form.querySelector('fieldset');
    if (fields.disabled) return;
    const formData = new FormData(form);
    const name = String(formData.get('name') || '').trim();
    const phoneNumber = String(formData.get('phoneNumber') || '').trim();
    const email = String(formData.get('email') || '').trim();
    message('employee-error', '');
    if (!name || name.length > 200) { message('employee-error', 'Enter a name between 1 and 200 characters.'); form.elements.namedItem('name').focus(); return; }
    fields.disabled = true;
    message('employee-status', 'Creating employee…');
    try {
      const body = { name, ...(phoneNumber ? { phoneNumber } : {}), ...(email ? { email } : {}) };
      if (createTeam.role.value === 'manager') {
        body.role = 'manager';
        if (createTeam.notify.checked) body.notifyTeamMessages = true;
      } else if (createTeam.manager.value) body.managerId = createTeam.manager.value;
      const data = await api('/employees', { method: 'POST', body: JSON.stringify(body) });
      if (!data || !data.employee || typeof data.employee.id !== 'string' || typeof data.employee.name !== 'string') throw new Error('The employee response could not be read. Refresh the directory before creating a duplicate.');
      rememberEmployee(data.employee);
      updateEmployees();
      selectInvitationEmployee(data.employee.id);
      form.reset();
      createTeam.reset();
      if (body.role || body.managerId) await loadDirectory();
      message('employee-status', 'Created ' + data.employee.name + '. Employee ID: ' + data.employee.id + '. Selected for a new device invitation.');
      employeeList.load(true);
      byId('invitation-employee').focus();
    } catch (error) { message('employee-status', ''); message('employee-error', employeeErrorMessage(error)); }
    finally { fields.disabled = false; }
  });

  let assignmentTarget = null;
  let assigning = false;
  async function openAssignment(device) {
    assignmentTarget = device;
    byId('assignment-device').textContent = device.id + ' · Currently assigned to ' + device.employee.name;
    message('assignment-error', '');
    message('assignment-status', 'Loading the employee directory…');
    byId('assignment-employee').disabled = byId('confirm-assignment').disabled = true;
    byId('assignment-dialog').showModal();
    byId('cancel-assignment').focus();
    const ready = await loadDirectory();
    if (assignmentTarget !== device || !byId('assignment-dialog').open) return;
    byId('assignment-employee').disabled = byId('confirm-assignment').disabled = !ready;
    if (ready) {
      byId('assignment-employee').value = device.employeeId;
      message('assignment-status', 'Choose the employee receiving this device.');
      byId('assignment-employee').focus();
    } else {
      message('assignment-status', '');
      message('assignment-error', 'The directory could not be loaded. Cancel and reopen Reassign to retry.');
    }
  }
  byId('cancel-assignment').addEventListener('click', () => byId('assignment-dialog').close());
  byId('assignment-dialog').addEventListener('cancel', (event) => { if (assigning) event.preventDefault(); });
  byId('assignment-dialog').addEventListener('close', () => { assignmentTarget = null; });
  byId('assignment-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (assigning || !assignmentTarget || !directoryReady) return;
    const employeeId = byId('assignment-employee').value;
    message('assignment-error', '');
    if (!employees.get(employeeId)?.active) { message('assignment-error', 'Choose an active employee.'); return; }
    if (employeeId === assignmentTarget.employeeId) { message('assignment-error', 'Choose a different employee or cancel.'); return; }
    const target = assignmentTarget;
    assigning = true;
    const fields = event.currentTarget.querySelector('fieldset');
    fields.disabled = true;
    message('assignment-status', 'Saving assignment…');
    try {
      const data = await api('/devices/' + encodeURIComponent(target.id), { method: 'PATCH', body: JSON.stringify({ employeeId }) });
      if (shownRecoveryDeviceId === target.id) clearInvitation('The enrollment assignment changed and its displayed recovery code was cleared.');
      byId('assignment-dialog').close();
      await deviceList.load();
      message('devices-status', 'Device ' + data.device.id + ' is assigned to ' + data.device.employee.name + '. Enrollment is unchanged.' + (byId('devices-employee').value ? ' The current employee filter may hide this device.' : ''));
      byId('devices-heading').focus();
    } catch (error) { message('assignment-status', ''); message('assignment-error', errorMessage(error)); }
    finally { assigning = false; fields.disabled = false; }
  });
  let revokeTarget = null;
  let revoking = false;
  function openRevoke(kind, item) {
    revokeTarget = { kind, item };
    byId('revoke-title').textContent = kind === 'device' ? 'Revoke this device?' : 'Revoke this invitation?';
    byId('revoke-description').textContent = kind === 'device' ? 'This device will no longer be able to report status or upload recordings. Its current enrollment credential will stop working. Historical recordings are retained.' : 'This unused code will no longer enroll a device. Revoking an invitation does not revoke a device already enrolled with it.';
    byId('revoke-name').textContent = item.id;
    message('revoke-error', '');
    byId('revoke-dialog').showModal();
    byId('cancel-revoke').focus();
  }
  byId('cancel-revoke').addEventListener('click', () => byId('revoke-dialog').close());
  byId('revoke-dialog').addEventListener('cancel', (event) => { if (revoking) event.preventDefault(); });
  byId('revoke-dialog').addEventListener('close', () => { revokeTarget = null; });
  byId('revoke-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!revokeTarget || revoking) return;
    const target = revokeTarget;
    revoking = true;
    byId('confirm-revoke').disabled = byId('cancel-revoke').disabled = true;
    byId('confirm-revoke').textContent = 'Revoking…';
    message('revoke-error', '');
    try {
      const path = target.kind === 'device' ? '/devices/' + encodeURIComponent(target.item.id) : '/employees/' + encodeURIComponent(target.item.employeeId) + '/invitations/' + encodeURIComponent(target.item.id);
      await api(path + '/revoke', { method: 'POST', body: '{}' });
      if (target.kind === 'invitation' && shownInvitationId === target.item.id) clearInvitation('The invitation was revoked and its code cleared.');
      if (target.kind === 'device' && shownRecoveryDeviceId === target.item.id) clearInvitation('The enrollment was revoked and its recovery code cleared.');
      byId('revoke-dialog').close();
      await (target.kind === 'device' ? deviceList : invitationList).load();
      byId(target.kind === 'device' ? 'devices-heading' : 'invitations-heading').focus();
    } catch (error) { message('revoke-error', errorMessage(error)); }
    finally {
      revoking = false;
      byId('confirm-revoke').disabled = byId('cancel-revoke').disabled = false;
      byId('confirm-revoke').textContent = 'Revoke';
    }
  });
  function updateInvitationAvailability() {
    byId('invitation-form').querySelector('fieldset').disabled = invitationPending || Boolean(invitationExpiresAt) || !employees.get(byId('invitation-employee').value)?.active;
  }
  function clearInvitation(text = '') {
    const restoreFocus = byId('invitation-result').contains(document.activeElement);
    invitationVersion++;
    if (invitationController) invitationController.abort();
    clearTimeout(invitationTimer);
    invitationExpiresAt = 0;
    invitationPending = false;
    shownInvitationId = null;
    shownRecoveryDeviceId = null;
    byId('invitation-code').value = '';
    byId('invitation-qr').replaceChildren();
    byId('invitation-expiry').textContent = '';
    byId('invitation-result').hidden = true;
    updateInvitationAvailability();
    message('copy-status', '');
    message('invitation-status', text);
    if (restoreFocus) byId('invitation-employee').focus();
  }
  function scheduleInvitationExpiry() {
    const remaining = invitationExpiresAt - Date.now();
    if (remaining <= 0) { clearInvitation('The invitation expired and its code was cleared. Generate a new invitation if needed.'); return; }
    invitationTimer = setTimeout(scheduleInvitationExpiry, Math.min(remaining, 2147483647));
  }
  async function generateInvitation(employeeId, device = null) {
    clearInvitation();
    const version = invitationVersion;
    invitationController = new AbortController();
    invitationPending = true;
    updateInvitationAvailability();
    const errorId = device ? 'recovery-error' : 'invitation-error';
    message(errorId, '');
    message('invitation-status', 'Generating a single-use ' + (device ? 'recovery code' : 'invitation') + '…');
    try {
      const path = device ? '/devices/' + encodeURIComponent(device.id) + '/recovery-invitations' : '/employees/' + encodeURIComponent(employeeId) + '/invitations';
      const data = await api(path, { method: 'POST', body: '{}', signal: invitationController.signal });
      if (version !== invitationVersion) return;
      if (!data || typeof data.invitationId !== 'string' || typeof data.invitationCode !== 'string' || !data.invitationCode || typeof data.expiresAt !== 'string' || !Number.isFinite(Date.parse(data.expiresAt)) || Date.parse(data.expiresAt) <= Date.now()) throw new Error('The server did not return a usable invitation. Refresh history before generating another.');
      invitationExpiresAt = Date.parse(data.expiresAt);
      invitationPending = false;
      shownInvitationId = data.invitationId;
      shownRecoveryDeviceId = device ? device.id : null;
      byId('invitation-title').textContent = device ? 'Recovery code ready, shown once' : 'Invitation ready, shown once';
      byId('invitation-code').value = data.invitationCode;
      // The server renders the QR from its own address and the code; parse it as an SVG document, never as HTML.
      const qrDocument = typeof data.qrSvg === 'string' ? new DOMParser().parseFromString(data.qrSvg, 'image/svg+xml') : null;
      if (qrDocument && qrDocument.documentElement.localName === 'svg' && !qrDocument.querySelector('parsererror')) {
        byId('invitation-qr').replaceChildren(document.importNode(qrDocument.documentElement, true));
      } else {
        byId('invitation-qr').replaceChildren();
      }
      byId('invitation-expiry').textContent = 'Invitation ' + data.invitationId + ' · For employee ' + employeeId + (device ? ' · Enrollment ' + device.id + ' · Existing credential rotates on redemption.' : '') + ' · Expires ' + dateText(data.expiresAt);
      byId('invitation-result').hidden = false;
      message('invitation-status', 'Code generated. Copy it now; dismissing clears the code.');
      scheduleInvitationExpiry();
      if (device) byId('recovery-dialog').close();
      byId('invitation-title').focus();
      byId('invitation-result').scrollIntoView({ block: 'nearest' });
      invitationList.load(true);
    } catch (error) {
      if (version !== invitationVersion || error.name === 'AbortError') return;
      invitationPending = false;
      updateInvitationAvailability();
      message('invitation-status', '');
      message(errorId, errorMessage(error));
    }
  }
  byId('invitation-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (event.currentTarget.querySelector('fieldset').disabled) return;
    const employeeId = byId('invitation-employee').value;
    if (!employees.get(employeeId)?.active) { message('invitation-error', 'Select an active employee.'); return; }
    await generateInvitation(employeeId);
  });
  let recoveryTarget = null;
  function openRecovery(device) {
    if (invitationPending || invitationExpiresAt) {
      message('invitation-status', 'Dismiss the current code or wait for generation to finish before requesting a recovery code.');
      byId('invitations-heading').focus();
      return;
    }
    recoveryTarget = device;
    byId('recovery-device').textContent = device.employee.name + ' · ' + device.id;
    message('recovery-error', '');
    byId('recovery-dialog').showModal();
    byId('cancel-recovery').focus();
  }
  byId('cancel-recovery').addEventListener('click', () => byId('recovery-dialog').close());
  byId('recovery-dialog').addEventListener('cancel', (event) => { if (invitationPending) event.preventDefault(); });
  byId('recovery-dialog').addEventListener('close', () => { recoveryTarget = null; });
  byId('recovery-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!recoveryTarget || invitationPending) return;
    const target = recoveryTarget;
    byId('confirm-recovery').disabled = byId('cancel-recovery').disabled = true;
    byId('invitation-employee').value = target.employeeId;
    try { await generateInvitation(target.employeeId, target); }
    finally { byId('confirm-recovery').disabled = byId('cancel-recovery').disabled = false; }
  });
  byId('dismiss-invitation').addEventListener('click', () => {
    clearInvitation('The invitation code was cleared from this page. It remains valid until redeemed, revoked or expired.');
    byId('invitation-employee').focus();
  });
  byId('copy-invitation').addEventListener('click', async () => {
    if (Date.now() >= invitationExpiresAt) { clearInvitation('This invitation has expired.'); return; }
    const version = invitationVersion;
    try {
      await navigator.clipboard.writeText(byId('invitation-code').value);
      if (version !== invitationVersion) return;
      message('copy-status', 'Code copied. Share it securely and clear your clipboard afterward.');
    } catch {
      if (version !== invitationVersion) return;
      byId('invitation-code').focus();
      byId('invitation-code').select();
      message('copy-status', 'Clipboard access is unavailable. Copy the selected code manually.');
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (invitationExpiresAt && Date.now() >= invitationExpiresAt) clearInvitation('This invitation expired and its code was cleared.');
  });
  // Customers, customer detail and stored WhatsApp chats. Every customer-supplied string is rendered with textContent.
  const customersForm = byId('customers-form');
  const customersListNode = byId('customers-list');
  const whatsappForm = byId('whatsapp-form');
  let customersLoaded = false;
  let chatsLoaded = false;
  let customerDetail = null;
  let selectedChat = null;
  let customerSearchTimer;
  let chatSearchTimer;

  function plural(count, one, many) { return count === 1 ? one : many; }
  function emptyState(title, text) {
    const empty = element('div', undefined, 'empty-state');
    empty.append(element('h3', title), element('p', text));
    return empty;
  }
  function readCustomer(customer) {
    if (!customer || typeof customer.id !== 'string' || typeof customer.name !== 'string' || typeof customer.phone !== 'string' || !Array.isArray(customer.employees) ||
        customer.employees.some((employee) => !employee || typeof employee.id !== 'string' || typeof employee.name !== 'string')) {
      throw new Error('A customer could not be read. Please refresh.');
    }
    return customer;
  }
  function handlerNames(employeeList) { return employeeList.map((employee) => employee.name).join(', '); }
  function messageTypeLabel(type) {
    if (typeof type !== 'string' || !type || type === 'text') return '';
    return type.charAt(0).toUpperCase() + type.slice(1);
  }
  function sameSet(a, b) { return a.length === b.length && a.every((value) => b.includes(value)); }

  // Cursor-paginated list that appends pages ("Load more").
  function cursorList(options) {
    const list = byId(options.listId);
    const more = byId(options.moreId);
    let next = null;
    let busy = false;
    let version = 0;
    let controller;
    let seen = new Set();
    let count = 0;
    let pages = 0;
    let refreshing = false;
    function controls() {
      more.hidden = !next;
      more.disabled = busy;
    }
    function shownStatus() {
      message(options.statusId, count ? count + ' ' + plural(count, options.noun[0], options.noun[1]) + ' shown' + (next ? '. More are available.' : '.') : '');
    }
    function cancel() {
      version++;
      if (controller) controller.abort();
      busy = false;
      next = null;
      pages = 0;
      list.setAttribute('aria-busy', 'false');
      controls();
    }
    async function load(reset = true) {
      if (!reset && (busy || !next)) return;
      const current = ++version;
      if (controller) controller.abort();
      controller = new AbortController();
      const cursor = reset ? null : next;
      if (reset) {
        if (options.beforeReset) options.beforeReset();
        list.replaceChildren();
        count = 0;
        pages = 0;
        seen = new Set();
        next = null;
      }
      const request = options.request();
      busy = true;
      controls();
      list.setAttribute('aria-busy', 'true');
      message(options.errorId, '');
      if (options.onError) options.onError(false, reset);
      message(options.statusId, 'Loading ' + options.noun[1] + '…');
      try {
        const params = new URLSearchParams(request.params);
        params.set('limit', String(options.limit || 50));
        if (cursor) params.set('cursor', cursor);
        const data = readPage(await api(request.path + '?' + params, { signal: controller.signal }));
        if (current !== version) return;
        if (data.nextCursor && (data.nextCursor === cursor || seen.has(data.nextCursor))) throw new Error('Pagination did not advance. Refresh to restart.');
        if (cursor) seen.add(cursor);
        const items = data.items;
        const content = document.createDocumentFragment();
        for (const item of items) content.append(options.render(item));
        count += data.items.length;
        if (!count) list.replaceChildren(options.empty(request.params.size > 0));
        else list.append(content);
        next = data.nextCursor;
        pages++;
        shownStatus();
        if (options.onLoaded) options.onLoaded();
      } catch (error) {
        if (current !== version || error.name === 'AbortError') return;
        message(options.statusId, 'Could not load ' + options.noun[1] + '.');
        message(options.errorId, errorMessage(error) + (reset ? ' Use Refresh to try again.' : ' Use the load button to try again.'));
        if (options.onError) options.onError(true, reset);
      } finally {
        if (current === version) {
          busy = false;
          list.setAttribute('aria-busy', 'false');
          controls();
        }
      }
    }
    // Re-reads the first page without a loading state and merges it into the rows already on screen.
    // Unchanged rows keep their nodes (focus, selection), later pages stay loaded and the scroll position is kept.
    // Needs options.nodeKey(node), which returns '' for rows that are not items. Resolves false when the request failed.
    async function refresh() {
      if (busy || refreshing || !pages) return true;
      const current = version;
      refreshing = true;
      try {
        const request = options.request();
        const params = new URLSearchParams(request.params);
        params.set('limit', String(options.limit || 50));
        const data = readPage(await api(request.path + '?' + params));
        if (current !== version || busy) return true;
        const existing = new Map();
        for (const node of list.children) {
          const key = options.nodeKey(node);
          if (key) existing.set(key, node);
        }
        const head = data.items.map((item) => {
          const node = options.render(item);
          const old = existing.get(options.nodeKey(node));
          return old && old.outerHTML === node.outerHTML ? old : node;
        });
        const headKeys = new Set(head.map(options.nodeKey));
        const tail = pages > 1 ? Array.from(list.children).filter((node) => { const key = options.nodeKey(node); return key && !headKeys.has(key); }) : [];
        const nodes = head.concat(tail);
        const active = document.activeElement;
        const focusKey = active && list.contains(active) ? options.nodeKey(active) : '';
        const scrollTop = list.scrollTop;
        if (pages <= 1) {
          next = data.nextCursor;
          seen = new Set();
        }
        count = nodes.length;
        if (!nodes.length) list.replaceChildren(options.empty(request.params.size > 0));
        else if (nodes.length !== list.children.length || nodes.some((node, index) => node !== list.children[index])) list.replaceChildren(...nodes);
        list.scrollTop = scrollTop;
        if (focusKey && !list.contains(document.activeElement)) {
          const again = nodes.find((node) => options.nodeKey(node) === focusKey);
          if (again) again.focus({ preventScroll: true });
        }
        controls();
        shownStatus();
        return true;
      } catch {
        return false;
      } finally {
        refreshing = false;
      }
    }
    more.addEventListener('click', () => load(false));
    return { load, cancel, refresh };
  }

  // ---- Customers list ----
  function customersRequest() {
    const form = new FormData(customersForm);
    const params = new URLSearchParams();
    const q = String(form.get('q') || '').trim();
    if (q) params.set('q', q);
    if (form.get('unassigned') === 'true') params.set('unassigned', 'true');
    else if (form.get('employeeId')) params.set('employeeId', String(form.get('employeeId')));
    const state = String(form.get('state') || '').trim();
    if (state) params.set('state', state);
    const source = String(form.get('source') || '').trim();
    if (source) params.set('source', source);
    return { path: '/customers', params };
  }
  function renderCustomer(customer) {
    readCustomer(customer);
    const row = element('article', undefined, 'history-row customer-row');
    row.dataset.customerId = customer.id;
    const identity = element('div', undefined, 'caller-cell');
    const nameHeading = element('h3');
    const select = element('label', undefined, 'customer-select');
    const selectBox = element('input');
    selectBox.type = 'checkbox';
    selectBox.checked = selectedCustomers.has(customer.id);
    selectBox.setAttribute('aria-label', 'Select ' + customer.name);
    selectBox.addEventListener('change', () => toggleCustomerSelection(customer, selectBox.checked));
    select.append(selectBox);
    const nameButton = button(customer.name, () => openDrawer(customer, nameButton), 'link-button customer-open');
    nameButton.title = 'View customer';
    nameHeading.append(select, nameButton);
    identity.append(nameHeading, element('p', customer.phone, 'muted'));
    const where = [customer.source ? 'Source: ' + customer.source : '', [customer.district, customer.state, customer.country].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
    if (where) identity.append(element('p', where, 'hint'));
    const handlers = element('div', undefined, 'employee-cell');
    handlers.append(element('span', 'Handled by', 'cell-label'));
    if (customer.employees.length) handlers.append(element('span', handlerNames(customer.employees)));
    else handlers.append(element('span', 'Unassigned', 'badge pending'));
    const messages = element('div', undefined, 'type-cell');
    const total = Number.isInteger(customer.messageCount) ? customer.messageCount : 0;
    messages.append(element('span', 'WhatsApp', 'cell-label'), element('span', total + ' ' + plural(total, 'message', 'messages')));
    const time = element('div', undefined, 'time-cell');
    time.append(element('span', 'Last message', 'cell-label'), element('span', customer.lastMessageAt ? dateText(customer.lastMessageAt) : 'None'),
      element('span', 'Last call', 'cell-label'), element('span', customer.lastCallAt ? dateText(customer.lastCallAt) : 'None'));
    const actions = element('div', undefined, 'actions actions-cell');
    const detailsButton = button('Details', () => openCustomerDetail(customer, detailsButton), '');
    detailsButton.setAttribute('aria-label', 'Details for ' + customer.name);
    const editButton = button('Edit', () => openCustomerDialog(customer, editButton));
    editButton.setAttribute('aria-label', 'Edit ' + customer.name);
    const handlersButton = button('Handled by', () => openHandlers(customer, handlersButton));
    handlersButton.setAttribute('aria-label', 'Change handling employees for ' + customer.name);
    const archiveButton = button('Archive', () => openArchive(customer, archiveButton), 'secondary delete-button');
    archiveButton.setAttribute('aria-label', 'Archive ' + customer.name);
    actions.append(detailsButton, editButton, handlersButton, archiveButton);
    row.append(identity, handlers, messages, time, actions);
    row.addEventListener('click', (event) => {
      if (event.target.closest('button, a, summary, input, select, textarea') || String(window.getSelection()).length) return;
      openDrawer(customer, nameButton);
    });
    return row;
  }
  const customersList = cursorList({
    listId: 'customers-list', moreId: 'customers-more', statusId: 'customers-status', errorId: 'customers-error', noun: ['customer', 'customers'],
    request: customersRequest,
    render: renderCustomer,
    beforeReset: () => { selectedCustomers.clear(); updateCustomerSelectionBar(); },
    empty: (filtered) => emptyState('No customers found', filtered ? 'Try a different search or clear the filters.' : 'Use Add customer to create the first customer, then choose who handles it.')
  });
  const selectedCustomers = new Map();
  function updateCustomerSelectionBar() {
    const count = selectedCustomers.size;
    byId('customers-selection').hidden = count === 0;
    byId('customers-selection-count').textContent = count ? count + ' ' + plural(count, 'customer', 'customers') + ' selected' : '';
  }
  function toggleCustomerSelection(customer, checked) {
    if (checked) selectedCustomers.set(customer.id, { id: customer.id, name: customer.name, phone: customer.phone });
    else selectedCustomers.delete(customer.id);
    updateCustomerSelectionBar();
  }
  byId('customers-selection-clear').addEventListener('click', () => {
    selectedCustomers.clear();
    for (const box of customersListNode.querySelectorAll('.customer-select input')) box.checked = false;
    updateCustomerSelectionBar();
    byId('customers-heading').focus();
  });
  byId('customers-schedule').addEventListener('click', (event) => {
    if (!selectedCustomers.size) return;
    openScheduleDialog([...selectedCustomers.values()], event.currentTarget);
  });
  function applyCustomerFilters() {
    clearTimeout(customerSearchTimer);
    byId('customers-employee').disabled = byId('customers-unassigned').checked;
    customersList.load(true);
  }
  customersForm.addEventListener('submit', (event) => { event.preventDefault(); applyCustomerFilters(); });
  customersForm.addEventListener('input', (event) => {
    if (event.target.type !== 'search') return;
    clearTimeout(customerSearchTimer);
    customerSearchTimer = setTimeout(applyCustomerFilters, 350);
  });
  customersForm.addEventListener('change', (event) => { if (event.target.type !== 'search') applyCustomerFilters(); });
  customersForm.addEventListener('reset', () => { queueMicrotask(applyCustomerFilters); });
  byId('customers-refresh').addEventListener('click', () => customersList.load(true));
  byId('customer-add').addEventListener('click', (event) => openCustomerDialog(null, event.currentTarget));

  function announceCustomer(text) {
    message(byId('customer-detail').hidden ? 'customers-action-status' : 'customer-detail-status', text);
  }
  function focusCustomerSurface(opener, customerId) {
    if (opener && opener.isConnected) { opener.focus(); return; }
    const row = customerId ? customersListNode.querySelector('[data-customer-id="' + CSS.escape(customerId) + '"] button') : null;
    if (row) { row.focus(); return; }
    (byId('customer-detail').hidden ? byId('customers-heading') : byId('customer-detail-heading')).focus();
  }
  // Replaces the list row and the open detail view after an edit, assignment change or refresh.
  function applyCustomerUpdate(customer) {
    const row = customersListNode.querySelector('[data-customer-id="' + CSS.escape(customer.id) + '"]');
    if (row) row.replaceWith(renderCustomer(customer));
    if (customerDetail && customerDetail.customer.id === customer.id) {
      customerDetail.customer = customer;
      renderCustomerDetail(customer);
    }
    if (drawerState.open && drawerState.id === customer.id) applyDrawerCustomer(customer);
  }

  // ---- Customer detail ----
  const detailCalls = cursorList({
    listId: 'customer-calls-list', moreId: 'customer-calls-more', statusId: 'customer-calls-status', errorId: 'customer-calls-error', noun: ['call', 'calls'],
    request: () => ({ path: '/customers/' + encodeURIComponent(customerDetail.customer.id) + '/calls', params: new URLSearchParams() }),
    beforeReset: closePlayer,
    render: (call) => renderCallHistory(call, { readOnly: true, statusId: 'customer-calls-action-status' }),
    empty: () => emptyState('No calls', 'No call log matches this phone number yet.')
  });
  function renderCustomerDetail(customer) {
    readCustomer(customer);
    byId('customer-detail-heading').textContent = customer.name;
    const notes = fact('Notes', customer.notes || 'None');
    notes.classList.add('fact-wide');
    notes.querySelector('dd').classList.add('pre');
    byId('customer-detail-facts').replaceChildren(
      fact('Phone', customer.phone), fact('Email', customer.email || 'Not set'), fact('Source', (customer.source || 'Not set') + (customer.createdBy && customer.createdBy.name ? ' · added by ' + customer.createdBy.name : '')),
      fact('District', customer.district || 'Not set'), fact('State', customer.state || 'Not set'), fact('Country', customer.country || 'Not set'),
      fact('Handled by', customer.employees.length ? handlerNames(customer.employees) : 'Unassigned'),
      fact('WhatsApp messages', Number.isInteger(customer.messageCount) ? customer.messageCount : 0),
      fact('Last message', customer.lastMessageAt ? dateText(customer.lastMessageAt) : 'None'),
      fact('Last call', customer.lastCallAt ? dateText(customer.lastCallAt) : 'None'),
      fact('Created', dateText(customer.createdAt)), fact('Updated', dateText(customer.updatedAt)),
      notes, fact('Customer ID', customer.id));
    const messageTotal = Number.isInteger(customer.messageCount) ? customer.messageCount : 0;
    byId('customer-wa-summary').textContent = messageTotal + ' ' + plural(messageTotal, 'message', 'messages') + (customer.lastMessageAt ? ' · Last message ' + dateText(customer.lastMessageAt) : ' · No messages yet');
  }
  function openCustomerDetail(customer, opener) {
    readCustomer(customer);
    closePlayer();
    customerDetail = { customer, opener: opener || null };
    byId('customers-browse').hidden = true;
    byId('customer-detail').hidden = false;
    message('customer-detail-status', '');
    message('customer-detail-error', '');
    message('customer-calls-action-status', '');
    renderCustomerDetail(customer);
    voiceDetailOpen();
    detailCalls.load(true);
    byId('customer-detail-heading').focus();
    byId('customer-detail').scrollIntoView({ block: 'start' });
  }
  function closeCustomerDetail(restoreFocus = true) {
    closePlayer();
    detailCalls.cancel();
    detailAi.cancel();
    const opener = customerDetail ? customerDetail.opener : null;
    customerDetail = null;
    byId('customer-detail').hidden = true;
    byId('customers-browse').hidden = false;
    if (restoreFocus) (opener && opener.isConnected ? opener : byId('customers-heading')).focus();
  }
  function showCustomerDetail(customer) {
    if (location.hash !== '#customers') location.hash = 'customers';
    showTab();
    if (customerDetail) closeCustomerDetail(false);
    openCustomerDetail(customer, null);
  }
  async function openCustomerById(id) {
    if (location.hash !== '#customers') location.hash = 'customers';
    showTab();
    if (customerDetail) closeCustomerDetail(false);
    message('customers-error', '');
    try {
      const data = await api('/customers/' + encodeURIComponent(id));
      openCustomerDetail(readCustomer(data && data.customer), null);
    } catch (error) {
      message('customers-error', errorMessage(error));
      byId('customers-heading').focus();
    }
  }
  async function refreshCustomerDetail() {
    if (!customerDetail) return;
    const id = customerDetail.customer.id;
    message('customer-detail-error', '');
    try {
      const data = await api('/customers/' + encodeURIComponent(id));
      if (customerDetail && customerDetail.customer.id === id) applyCustomerUpdate(readCustomer(data && data.customer));
    } catch (error) { message('customer-detail-error', errorMessage(error)); }
    if (customerDetail && customerDetail.customer.id === id) { detailCalls.load(true); detailAi.load(); }
  }
  byId('customer-detail-back').addEventListener('click', () => closeCustomerDetail());
  byId('customer-detail-refresh').addEventListener('click', refreshCustomerDetail);
  byId('customer-detail-edit').addEventListener('click', (event) => { if (customerDetail) openCustomerDialog(customerDetail.customer, event.currentTarget); });
  byId('customer-detail-handlers').addEventListener('click', (event) => { if (customerDetail) openHandlers(customerDetail.customer, event.currentTarget); });
  byId('customer-detail-archive').addEventListener('click', (event) => { if (customerDetail) openArchive(customerDetail.customer, event.currentTarget); });
  byId('customer-open-chat').addEventListener('click', (event) => { if (customerDetail) openDrawer(customerDetail.customer, event.currentTarget, 'chat'); });

  // ---- Add / edit dialog ----
  const customerDialog = byId('customer-dialog');
  const customerForm = byId('customer-form');
  const customerFieldNames = ['name', 'phone', 'email', 'source', 'district', 'state', 'country', 'notes'];
  const clearableFields = ['email', 'notes', 'source', 'district', 'state'];
  let customerTarget = null;
  let customerOpener = null;
  let customerSaving = false;
  let customerChoicesReady = false;
  let customerDialogVersion = 0;
  function fillEmployeeChoices(container, selected, customer) {
    const children = [];
    const active = Array.from(employees.values()).filter((employee) => employee.active);
    for (const employee of active) {
      const label = element('label', undefined, 'checkbox-filter');
      const input = element('input');
      input.type = 'checkbox';
      input.value = employee.id;
      input.checked = selected.has(employee.id);
      label.append(input, element('span', employee.name + ' · ' + employee.id));
      children.push(label);
    }
    if (!active.length) children.push(element('p', 'No active employees exist yet. Create one in the Employees tab.', 'hint'));
    if (customer && customer.employees.some((employee) => !employees.get(employee.id)?.active)) children.push(element('p', 'Inactive employees cannot be assigned and are removed when the handling employees change.', 'hint'));
    container.replaceChildren(...children);
  }
  function selectedEmployeeIds(container) {
    return Array.from(container.querySelectorAll('input[type=checkbox]:checked'), (input) => input.value);
  }
  function activeHandlerIds(customer) {
    return customer.employees.map((employee) => employee.id).filter((id) => employees.get(id)?.active);
  }
  async function openCustomerDialog(customer, opener) {
    const version = ++customerDialogVersion;
    customerTarget = customer;
    customerOpener = opener || null;
    customerChoicesReady = false;
    customerForm.reset();
    for (const name of customerFieldNames) customerForm.elements.namedItem(name).value = (customer && customer[name]) || (name === 'country' ? 'India' : '');
    byId('customer-dialog-title').textContent = customer ? 'Edit customer' : 'Add customer';
    byId('confirm-customer').textContent = customer ? 'Save changes' : 'Add customer';
    message('customer-dialog-error', '');
    message('customer-dialog-status', '');
    byId('customer-employee-choices').replaceChildren();
    byId('customer-employee-fields').disabled = true;
    customerDialog.showModal();
    customerForm.elements.namedItem('name').focus();
    if (!directoryReady) {
      message('customer-dialog-status', 'Loading employee choices…');
      await loadDirectory();
    }
    if (version !== customerDialogVersion || !customerDialog.open) return;
    message('customer-dialog-status', '');
    if (directoryReady) {
      fillEmployeeChoices(byId('customer-employee-choices'), new Set(customer ? activeHandlerIds(customer) : []), customer);
      byId('customer-employee-fields').disabled = false;
      customerChoicesReady = true;
    } else {
      message('customer-dialog-error', 'Employee choices could not be loaded. You can still save the customer details; handling employees stay unchanged.');
    }
  }
  byId('cancel-customer').addEventListener('click', () => customerDialog.close());
  customerDialog.addEventListener('cancel', (event) => { if (customerSaving) event.preventDefault(); });
  customerDialog.addEventListener('close', () => {
    const opener = customerOpener;
    const id = customerTarget ? customerTarget.id : null;
    customerOpener = null;
    customerTarget = null;
    customerDialogVersion++;
    focusCustomerSurface(opener, id);
  });
  customerForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (customerSaving) return;
    const form = new FormData(customerForm);
    const values = {};
    for (const name of customerFieldNames) values[name] = String(form.get(name) || '').trim();
    message('customer-dialog-error', '');
    message('customer-dialog-status', '');
    if (!values.name || values.name.length > 200) { message('customer-dialog-error', 'Enter a name between 1 and 200 characters.'); customerForm.elements.namedItem('name').focus(); return; }
    if (!values.phone) { message('customer-dialog-error', 'Enter a phone number.'); customerForm.elements.namedItem('phone').focus(); return; }
    const target = customerTarget;
    const chosen = customerChoicesReady ? selectedEmployeeIds(byId('customer-employee-choices')) : null;
    if (chosen && chosen.length > 50) { message('customer-dialog-error', 'Choose at most 50 handling employees.'); return; }
    const body = {};
    if (!target) {
      body.name = values.name;
      body.phone = values.phone;
      for (const name of [...clearableFields, 'country']) if (values[name]) body[name] = values[name];
      if (chosen && chosen.length) body.employeeIds = chosen;
    } else {
      if (values.name !== target.name) body.name = values.name;
      if (values.phone !== target.phone) body.phone = values.phone;
      for (const name of clearableFields) if (values[name] !== (target[name] || '')) body[name] = values[name] || null;
      if (values.country && values.country !== (target.country || '')) body.country = values.country;
    }
    const assignmentChanged = Boolean(target && chosen && !sameSet(chosen, activeHandlerIds(target)));
    if (target && !Object.keys(body).length && !assignmentChanged) { message('customer-dialog-status', 'No changes to save.'); return; }
    customerSaving = true;
    byId('customer-fields').disabled = true;
    message('customer-dialog-status', 'Saving customer…');
    let detailsSaved = false;
    try {
      let saved = target;
      if (!target) {
        const data = await api('/customers', { method: 'POST', body: JSON.stringify(body) });
        saved = readCustomer(data && data.customer);
      } else {
        if (Object.keys(body).length) {
          const data = await api('/customers/' + encodeURIComponent(target.id), { method: 'PATCH', body: JSON.stringify(body) });
          saved = readCustomer(data && data.customer);
          customerTarget = saved;
          detailsSaved = true;
          applyCustomerUpdate(saved);
        }
        if (assignmentChanged) {
          const data = await api('/customers/' + encodeURIComponent(target.id) + '/employees', { method: 'PUT', body: JSON.stringify({ employeeIds: chosen }) });
          saved = readCustomer(data && data.customer);
          customerTarget = saved;
          applyCustomerUpdate(saved);
        }
      }
      customerDialog.close();
      if (target) announceCustomer('Saved ' + saved.name + '.');
      else { message('customers-action-status', 'Added ' + saved.name + '.'); customersList.load(true); }
    } catch (failure) {
      customerSaving = false;
      byId('customer-fields').disabled = false;
      message('customer-dialog-status', '');
      message('customer-dialog-error', (detailsSaved ? 'The customer details were saved, but the handling employees could not be updated. ' : '') + errorMessage(failure));
      if (failure.code === 'CUSTOMER_PHONE_EXISTS') customerForm.elements.namedItem('phone').focus();
    } finally {
      customerSaving = false;
      byId('customer-fields').disabled = false;
    }
  });

  // ---- Handled by dialog ----
  const handlersDialog = byId('handlers-dialog');
  let handlersTarget = null;
  let handlersOpener = null;
  let handlersSaving = false;
  let handlersVersion = 0;
  async function openHandlers(customer, opener) {
    const version = ++handlersVersion;
    handlersTarget = customer;
    handlersOpener = opener || null;
    byId('handlers-customer').textContent = customer.name + ' · ' + customer.phone;
    message('handlers-error', '');
    message('handlers-status', '');
    byId('handlers-choices').replaceChildren();
    byId('confirm-handlers').disabled = true;
    handlersDialog.showModal();
    byId('cancel-handlers').focus();
    if (!directoryReady) {
      message('handlers-status', 'Loading employee choices…');
      await loadDirectory();
    }
    if (version !== handlersVersion || !handlersDialog.open) return;
    message('handlers-status', '');
    if (directoryReady) {
      fillEmployeeChoices(byId('handlers-choices'), new Set(activeHandlerIds(customer)), customer);
      byId('confirm-handlers').disabled = false;
      const first = byId('handlers-choices').querySelector('input');
      if (first) first.focus();
    } else {
      message('handlers-error', 'Employee choices could not be loaded. Cancel and reopen to retry.');
    }
  }
  byId('cancel-handlers').addEventListener('click', () => handlersDialog.close());
  handlersDialog.addEventListener('cancel', (event) => { if (handlersSaving) event.preventDefault(); });
  handlersDialog.addEventListener('close', () => {
    const opener = handlersOpener;
    const id = handlersTarget ? handlersTarget.id : null;
    handlersOpener = null;
    handlersTarget = null;
    handlersVersion++;
    focusCustomerSurface(opener, id);
  });
  byId('handlers-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!handlersTarget || handlersSaving || byId('confirm-handlers').disabled) return;
    const employeeIds = selectedEmployeeIds(byId('handlers-choices'));
    message('handlers-error', '');
    if (employeeIds.length > 50) { message('handlers-error', 'Choose at most 50 handling employees.'); return; }
    const target = handlersTarget;
    handlersSaving = true;
    byId('handlers-fields').disabled = true;
    message('handlers-status', 'Saving handling employees…');
    try {
      const data = await api('/customers/' + encodeURIComponent(target.id) + '/employees', { method: 'PUT', body: JSON.stringify({ employeeIds }) });
      const saved = readCustomer(data && data.customer);
      applyCustomerUpdate(saved);
      handlersDialog.close();
      announceCustomer(saved.employees.length ? 'Saved. ' + saved.name + ' is handled by ' + handlerNames(saved.employees) + '.' : 'Saved. ' + saved.name + ' is now unassigned.');
    } catch (failure) {
      message('handlers-status', '');
      message('handlers-error', errorMessage(failure));
    } finally {
      handlersSaving = false;
      byId('handlers-fields').disabled = false;
    }
  });

  // ---- Archive dialog ----
  const archiveDialog = byId('archive-dialog');
  let archiveTarget = null;
  let archiveOpener = null;
  let archiving = false;
  let archiveDone = false;
  function openArchive(customer, opener) {
    if (archiving) return;
    archiveTarget = customer;
    archiveOpener = opener || null;
    archiveDone = false;
    byId('archive-name').textContent = customer.name + ' · ' + customer.phone + ' · ' + customer.id;
    message('archive-error', '');
    archiveDialog.showModal();
    byId('cancel-archive').focus();
  }
  byId('cancel-archive').addEventListener('click', () => { if (!archiving) archiveDialog.close(); });
  archiveDialog.addEventListener('cancel', (event) => { if (archiving) event.preventDefault(); });
  archiveDialog.addEventListener('close', () => {
    const opener = archiveOpener;
    archiveOpener = null;
    archiveTarget = null;
    if (!archiveDone) focusCustomerSurface(opener, null);
  });
  byId('archive-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!archiveTarget || archiving) return;
    const target = archiveTarget;
    archiving = true;
    byId('confirm-archive').disabled = byId('cancel-archive').disabled = true;
    byId('confirm-archive').textContent = 'Archiving…';
    message('archive-error', '');
    try {
      await api('/customers/' + encodeURIComponent(target.id), { method: 'DELETE', body: '{}' });
      archiveDone = true;
      archiveDialog.close();
      if (customerDetail && customerDetail.customer.id === target.id) closeCustomerDetail(false);
      if (drawerState.open && drawerState.id === target.id) closeDrawer(false);
      message('customers-action-status', 'Archived ' + target.name + '. Its WhatsApp messages are kept.');
      await customersList.load(true);
      byId('customers-heading').focus();
    } catch (failure) {
      message('archive-error', errorMessage(failure));
    } finally {
      archiving = false;
      byId('confirm-archive').disabled = byId('cancel-archive').disabled = false;
      byId('confirm-archive').textContent = 'Archive customer';
    }
  });

  // ---- WhatsApp (WhatsApp Web style): chat list, conversation and template picker ----
  // All server strings are rendered with textContent; the only DOM created from constants is the SVG icon set.
  const WA_DAY_MS = 86400000;
  const WA_WINDOW_MS = 24 * 3600000;
  const waTimeFormat = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
  const waIcons = {
    back: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z',
    send: 'M2.01 21L23 12 2.01 3 2 10l15 2-15 2z',
    document: 'M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z',
    tick: 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
    ticks: 'M18 7l-1.41-1.41-6.34 6.34 1.41 1.41L18 7zm4.24-1.41L11.66 16.17 7.48 12l-1.41 1.41L11.66 19l12-12-1.42-1.41zM.41 13.41L6 19l1.41-1.41L1.83 12 .41 13.41z',
    alert: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z',
    clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm.5 5v5.25l4.5 2.67-.75 1.23L11 13V7h1.5z',
    refresh: 'M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z',
    download: 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z',
    close: 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    bolt: 'M11 21h-1l1-7H7.5c-.58 0-.57-.32-.38-.66.19-.34.05-.08.07-.12C8.48 10.94 10.42 7.54 13 3h1l-1 7h3.5c.49 0 .56.33.47.51l-.07.15C12.96 17.55 11 21 11 21z',
    paperclip: 'M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.38 1.12-2.5 2.5-2.5s2.5 1.12 2.5 2.5v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5c0 1.38 1.12 2.5 2.5 2.5s2.5-1.12 2.5-2.5V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z'
  };
  // ---- Outgoing attachments (uploaded first, then referenced by id when sending) ----
  const ATTACH_MAX_BYTES = 16 * 1024 * 1024;
  const ATTACH_TYPES = {
    image: ['image/jpeg', 'image/png', 'image/webp'],
    video: ['video/mp4'],
    document: [
      'application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'text/plain', 'text/csv'
    ]
  };
  const ATTACH_KIND_LABELS = { image: 'JPEG, PNG or WebP images', video: 'MP4 videos', document: 'PDF, Word, Excel, PowerPoint, text or CSV documents' };
  function attachAccept(kinds) { return kinds.flatMap((kind) => ATTACH_TYPES[kind]).join(','); }
  // Returns a message when the file cannot be sent, otherwise an empty string.
  function attachProblem(file, kinds) {
    const type = String(file.type || '').split(';')[0].trim().toLowerCase();
    if (!kinds.some((kind) => ATTACH_TYPES[kind].includes(type))) return 'This file type is not supported. Choose ' + kinds.map((kind) => ATTACH_KIND_LABELS[kind]).join(' or ') + '.';
    if (file.size <= 0) return 'This file is empty.';
    if (file.size > ATTACH_MAX_BYTES) return 'This file is larger than 16 MB (' + waFileSize(file.size) + ').';
    return '';
  }
  function attachmentThumb(attachment, className) {
    if (attachment.kind === 'image') {
      const image = document.createElement('img');
      image.className = className;
      image.alt = '';
      image.src = '/v1/admin/whatsapp/attachments/' + encodeURIComponent(attachment.attachmentId);
      return image;
    }
    const holder = element('span', undefined, className + ' wa-attach-icon');
    holder.setAttribute('aria-hidden', 'true');
    holder.append(waIcon('document'));
    return holder;
  }
  const waStatusInfo = {
    queued: { icon: 'clock', label: 'Sending' },
    sent: { icon: 'tick', label: 'Sent' },
    delivered: { icon: 'ticks', label: 'Delivered' },
    read: { icon: 'ticks', label: 'Read' },
    failed: { icon: 'alert', label: 'Message failed to send' }
  };
  const waNotConfigured = 'WhatsApp sending is not configured.';
  const waWindowClosed = "Free text can only be sent within 24 hours of the customer's last message. Use a template.";
  let waSendState = 'unknown';
  const waConversations = [];

  // ---- Unread tracking: per-viewer counts come from the server. Everything here fails silently. ----
  let unreadVersion = 0;
  function unreadLabel(count) { return count > 99 ? '99+' : String(count); }
  function renderTabBadge(chats) {
    const badge = byId('whatsapp-unread');
    badge.hidden = chats <= 0;
    byId('whatsapp-unread-count').textContent = chats > 0 ? unreadLabel(chats) : '';
    byId('whatsapp-unread-text').textContent = chats > 0 ? chats + ' ' + (chats === 1 ? 'chat' : 'chats') + ' with unread messages' : '';
  }
  async function refreshUnread() {
    if (!featuresLoaded || !features.customers || !features.whatsapp) return;
    const current = ++unreadVersion;
    try {
      const data = await api('/whatsapp/unread');
      if (current !== unreadVersion) return;
      renderTabBadge(data && Number.isInteger(data.chats) && data.chats > 0 ? data.chats : 0);
    } catch { /* The badge keeps its last value until the next refresh. */ }
  }
  // Drops the unread badge from a chat row after the server accepted the mark-read call.
  function clearChatUnread(customerId) {
    const row = byId('whatsapp-list').querySelector('[data-customer-id="' + CSS.escape(customerId) + '"]');
    if (!row) return;
    row.classList.remove('wa-unread');
    const badge = row.querySelector('.wa-unread-badge');
    if (badge) badge.remove();
  }

  // ---- Live updates: one tiny version endpoint is polled; only what is on screen is refreshed when it changes. ----
  // 5 s while a conversation is displayed, 15 s otherwise, paused while the page is hidden, doubled up to 60 s after failures.
  const LIVE_ACTIVE_MS = 5000;
  const LIVE_IDLE_MS = 15000;
  const LIVE_MAX_MS = 60000;
  let liveTimer = 0;
  let liveSeen = null;
  let liveFailures = 0;
  let liveBusy = false;
  let liveWhatsAppStale = false;
  function liveInterval() {
    const base = waConversations.some((conversation) => conversation.displayed()) ? LIVE_ACTIVE_MS : LIVE_IDLE_MS;
    return Math.min(LIVE_MAX_MS, base * 2 ** liveFailures);
  }
  function scheduleLive() {
    clearTimeout(liveTimer);
    liveTimer = 0;
    if (!document.hidden) liveTimer = setTimeout(pollLive, liveInterval());
  }
  // Refreshes the open customer summary (Customers tab detail and drawer) without any loading state.
  async function refreshOpenCustomers() {
    const ids = new Set();
    if (drawerState.open && drawerState.id) ids.add(drawerState.id);
    if (activeTab === 'customers' && customerDetail) ids.add(customerDetail.customer.id);
    await Promise.all(Array.from(ids, async (id) => {
      try {
        const data = await api('/customers/' + encodeURIComponent(id));
        const customer = readCustomer(data && data.customer);
        const open = (drawerState.open && drawerState.id === id) || (customerDetail && customerDetail.customer.id === id);
        if (!open) return;
        const keepChat = drawerState.chatId;
        applyCustomerUpdate(customer);
        drawerState.chatId = keepChat;
      } catch { /* The summary refreshes with the next change or when it is reopened. */ }
    }));
  }
  async function refreshLive() {
    const tasks = [refreshUnread()];
    if (activeTab === 'whatsapp' && chatsLoaded) tasks.push(chatList.refresh());
    else liveWhatsAppStale = true;
    for (const conversation of waConversations) if (conversation.displayed()) tasks.push(conversation.poll());
    tasks.push(refreshOpenCustomers());
    const results = await Promise.all(tasks);
    return results.every((result) => result !== false);
  }
  async function pollLive() {
    clearTimeout(liveTimer);
    if (!featuresLoaded || !features.customers || !features.whatsapp) return;
    liveTimer = 0;
    if (document.hidden || liveBusy) return;
    liveBusy = true;
    let ok = false;
    try {
      const data = await api('/whatsapp/version');
      if (!data || !Number.isSafeInteger(data.version)) throw new Error('The server returned an unreadable version.');
      if (liveSeen === null) {
        liveSeen = data.version;
        ok = true;
      } else if (data.version !== liveSeen) {
        ok = await refreshLive();
        if (ok) liveSeen = data.version;
      } else {
        ok = true;
      }
    } catch { /* Backs off below and tries again. */ }
    liveBusy = false;
    liveFailures = ok ? 0 : liveFailures + 1;
    scheduleLive();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(liveTimer);
      liveTimer = 0;
      return;
    }
    pollLive();
    for (const conversation of waConversations) conversation.markRead();
  });

  // ---- Quick messages: one cache shared by the Config tab and every composer ----
  const QUICK_STALE_MS = 60000;
  const QUICK_PLACEHOLDER = /\{\{\s*(name|handler_name|handler_phone)\s*\}\}/g;
  const quickPlaceholderNames = { name: 'the customer name', handler_name: 'the handler name', handler_phone: 'the handler phone number' };
  const quickState = { items: null, loadedAt: 0, promise: null, error: '' };
  const quickSubscribers = new Set();
  function notifyQuick() { for (const listener of Array.from(quickSubscribers)) listener(); }
  function readQuickMessage(item) {
    if (!item || typeof item.id !== 'string' || typeof item.title !== 'string' || typeof item.text !== 'string') return null;
    return { id: item.id, title: item.title, text: item.text };
  }
  function setQuickItems(items) {
    quickState.items = items.slice().sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
    quickState.loadedAt = Date.now();
    quickState.error = '';
    notifyQuick();
  }
  // Resolves once the cache is fresh (or the refresh failed; the failure is kept in quickState.error).
  function loadQuickMessages(force) {
    if (quickState.promise) return quickState.promise;
    if (!force && quickState.items && Date.now() - quickState.loadedAt < QUICK_STALE_MS) return Promise.resolve();
    const promise = api('/whatsapp/quick-messages').then((data) => {
      if (!data || !Array.isArray(data.items)) throw new Error('The server returned unreadable quick messages. Please try again.');
      setQuickItems(data.items.map(readQuickMessage).filter(Boolean));
    }).catch((error) => {
      quickState.error = errorMessage(error);
    }).then(() => {
      quickState.promise = null;
      notifyQuick();
    });
    quickState.promise = promise;
    quickState.error = '';
    notifyQuick();
    return promise;
  }
  // Replaces {{name}}, {{handler_name}} and {{handler_phone}}. Placeholders without a value stay as typed and are reported in missing.
  function fillQuickPlaceholders(text, values) {
    const missing = [];
    const filled = text.replace(QUICK_PLACEHOLDER, (whole, key) => {
      const value = String(values[key] || '').trim();
      if (value) return value;
      if (!missing.includes(key)) missing.push(key);
      return whole;
    });
    return { text: filled, missing };
  }

  function waIcon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'wa-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', waIcons[name]);
    svg.append(path);
    return svg;
  }
  function waIconButton(icon, label, className) {
    const button = element('button', undefined, 'wa-icon-btn' + (className ? ' ' + className : ''));
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.append(waIcon(icon));
    return button;
  }
  function waStatusMark(status, detail) {
    if (!Object.hasOwn(waStatusInfo, status)) return null;
    const info = waStatusInfo[status];
    const mark = element('span', undefined, 'wa-mark wa-' + status);
    const label = detail ? info.label + ' · ' + detail : info.label;
    mark.title = label;
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', label);
    mark.append(waIcon(info.icon));
    return mark;
  }
  function waDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  function waTime(value) {
    const date = waDate(value);
    return date ? waTimeFormat.format(date) : '';
  }
  function waDayStart(date) { return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime(); }
  function waDaysAgo(date) { return Math.round((waDayStart(new Date()) - waDayStart(date)) / WA_DAY_MS); }
  function waDayLabel(date) {
    const ago = waDaysAgo(date);
    if (ago === 0) return 'Today';
    if (ago === 1) return 'Yesterday';
    return date.toLocaleDateString([], ago > 1 && ago < 7 ? { weekday: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' });
  }
  function waListTime(value) {
    const date = waDate(value);
    if (!date) return '';
    const ago = waDaysAgo(date);
    if (ago === 0) return waTimeFormat.format(date);
    if (ago === 1) return 'Yesterday';
    return date.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: 'numeric' });
  }
  function waInitials(name) {
    const words = String(name).trim().split(/\s+/).filter(Boolean);
    if (!words.length) return '?';
    const first = Array.from(words[0])[0];
    const last = words.length > 1 ? Array.from(words[words.length - 1])[0] : '';
    return (first + last).toUpperCase();
  }
  function waAvatar(name, id) {
    let hash = 0;
    for (const character of String(id)) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
    const node = element('span', waInitials(name), 'wa-avatar wa-av' + (hash % 8));
    node.setAttribute('aria-hidden', 'true');
    return node;
  }
  function readWaMessage(item) {
    if (!item || typeof item.id !== 'string' || !['in', 'out'].includes(item.direction) || typeof item.sentAt !== 'string') throw new Error('A WhatsApp message could not be read. Please refresh.');
    return item;
  }
  function waMessageText(item) {
    if (item.body) return item.body;
    if (item.templateName) return 'Template: ' + item.templateName;
    const label = messageTypeLabel(item.messageType);
    return label ? '[' + label + ']' : 'No text';
  }
  const WA_MEDIA_LABELS = { image: 'Image', video: 'Video', audio: 'Audio', document: 'Document', sticker: 'Sticker' };
  const WA_MEDIA_PREVIEW = { image: 'Photo', video: 'Video', audio: 'Audio', document: 'Document', sticker: 'Sticker' };
  function readWaMedia(item) {
    const media = item.media;
    if (!media || typeof media !== 'object' || !Object.hasOwn(WA_MEDIA_LABELS, media.kind)) return null;
    if (typeof media.url !== 'string' || !media.url.startsWith('/') || media.url.startsWith('//')) return null;
    return media;
  }
  function waFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return Math.round(bytes) + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  }
  const mediaDialog = byId('media-dialog');
  const mediaImage = byId('media-image');
  let mediaOpener = null;
  byId('media-close').append(waIcon('close'));
  const mediaDownload = byId('media-download');
  mediaDownload.prepend(waIcon('download'));
  function openMediaViewer(media, alt, opener, id) {
    mediaOpener = opener;
    mediaImage.alt = alt;
    mediaImage.src = media.url;
    mediaDownload.href = media.url;
    mediaDownload.setAttribute('download', waDownloadName(media, id));
    mediaDownload.setAttribute('aria-label', 'Download ' + (media.kind === 'sticker' ? 'sticker' : 'image'));
    mediaDialog.showModal();
    byId('media-close').focus();
  }
  byId('media-close').addEventListener('click', () => mediaDialog.close());
  mediaDialog.addEventListener('click', (event) => { if (event.target === mediaDialog) mediaDialog.close(); });
  mediaDialog.addEventListener('close', () => {
    mediaImage.removeAttribute('src');
    mediaDownload.removeAttribute('href');
    const opener = mediaOpener;
    mediaOpener = null;
    if (opener && opener.isConnected) opener.focus();
  });
  const WA_EXTENSIONS = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov',
    'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'application/pdf': 'pdf'
  };
  function waDownloadName(media, id) {
    if (typeof media.fileName === 'string' && media.fileName.trim()) return media.fileName.trim();
    const type = typeof media.mimeType === 'string' ? media.mimeType.split(';')[0].trim().toLowerCase() : '';
    const subtype = type.includes('/') ? type.split('/')[1].replace(/[^a-z0-9]/g, '') : '';
    const extension = Object.hasOwn(WA_EXTENSIONS, type) ? WA_EXTENSIONS[type] : subtype.slice(0, 8) || 'bin';
    return 'whatsapp-' + media.kind + '-' + String(id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) + '.' + extension;
  }
  // Icon-only download link for image, sticker, video and audio bubbles. The server sets the real Content-Type.
  function waDownloadLink(media, id) {
    const label = 'Download ' + (media.kind === 'sticker' ? 'sticker' : media.kind);
    const link = element('a', undefined, 'wa-icon-btn wa-media-dl');
    link.href = media.url;
    link.setAttribute('download', waDownloadName(media, id));
    link.setAttribute('aria-label', label);
    link.title = label;
    link.rel = 'noopener';
    link.append(waIcon('download'));
    return link;
  }
  function waMediaNode(media, caption, id, out) {
    const origin = out ? 'sent' : 'from customer';
    const wrap = element('div', undefined, 'wa-media wa-media-' + media.kind);
    const label = WA_MEDIA_LABELS[media.kind];
    const failed = () => {
      wrap.className = 'wa-media wa-media-failed';
      wrap.replaceChildren(element('span', label + ' unavailable', 'wa-media-gone'));
    };
    if (media.kind === 'image' || media.kind === 'sticker') {
      const alt = caption || (media.kind === 'sticker' ? 'Sticker ' + origin : 'Image ' + origin);
      const button = element('button', undefined, 'wa-media-btn');
      button.type = 'button';
      button.setAttribute('aria-label', 'View full size: ' + alt);
      const image = document.createElement('img');
      image.alt = alt;
      image.loading = 'lazy';
      image.decoding = 'async';
      image.addEventListener('load', () => wrap.classList.add('wa-media-loaded'));
      image.addEventListener('error', failed);
      image.src = media.url;
      button.append(image);
      button.addEventListener('click', () => openMediaViewer(media, alt, button, id));
      const frame = element('div', undefined, 'wa-media-frame');
      frame.append(button, waDownloadLink(media, id));
      wrap.append(frame);
    } else if (media.kind === 'video') {
      const video = document.createElement('video');
      video.controls = true;
      video.preload = 'metadata';
      video.setAttribute('aria-label', caption || 'Video ' + origin);
      video.addEventListener('error', failed);
      video.src = media.url;
      const frame = element('div', undefined, 'wa-media-frame');
      frame.append(video, waDownloadLink(media, id));
      wrap.append(frame);
    } else if (media.kind === 'audio') {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.setAttribute('aria-label', caption || 'Audio message');
      audio.addEventListener('error', failed);
      audio.src = media.url;
      const frame = element('div', undefined, 'wa-media-frame wa-media-audio-frame');
      frame.append(audio, waDownloadLink(media, id));
      wrap.append(frame);
    } else {
      const icon = element('span', undefined, 'wa-doc-icon');
      icon.append(waIcon('document'));
      const info = element('span', undefined, 'wa-doc-info');
      info.append(element('span', typeof media.fileName === 'string' && media.fileName ? media.fileName : 'Document', 'wa-doc-name'));
      const size = waFileSize(media.size);
      if (size) info.append(element('span', size, 'wa-doc-size'));
      const link = element('a', 'Download', 'wa-doc-link');
      link.href = media.url;
      link.setAttribute('download', waDownloadName(media, id));
      link.setAttribute('aria-label', 'Download ' + (typeof media.fileName === 'string' && media.fileName ? media.fileName : 'document'));
      link.rel = 'noopener';
      wrap.append(icon, info, link);
    }
    return wrap;
  }
  function waBubble(item, first) {
    const out = item.direction === 'out';
    const node = element('div', undefined, 'wa-msg ' + item.direction + (first ? ' wa-first' : ''));
    node.dataset.messageId = item.id;
    const bubble = element('div', undefined, 'wa-bubble');
    if (item.templateName) bubble.append(element('span', 'Template', 'wa-tag'));
    const media = readWaMedia(item);
    if (media) {
      bubble.classList.add('wa-has-media', 'wa-has-' + media.kind);
      if (media.kind === 'sticker' && !item.body) bubble.classList.add('wa-sticker');
      bubble.append(waMediaNode(media, item.body, item.id, out));
      if (item.body) bubble.append(element('div', item.body, 'wa-text'));
    } else {
      bubble.append(element('div', waMessageText(item), 'wa-text'));
    }
    const meta = element('span', undefined, 'wa-meta');
    if (out && item.sentBy && typeof item.sentBy.name === 'string') meta.append(element('span', item.sentBy.name, 'wa-by'));
    const time = element('time', waTime(item.sentAt), 'wa-time');
    time.dateTime = item.sentAt;
    time.title = dateText(item.sentAt);
    meta.append(time);
    if (out) {
      const detail = item.status === 'read' && item.readAt ? dateText(item.readAt) : item.status === 'delivered' && item.deliveredAt ? dateText(item.deliveredAt) : '';
      const mark = waStatusMark(item.status, detail);
      if (mark) meta.append(mark);
    }
    bubble.append(meta);
    node.append(bubble);
    return node;
  }
  function waDaySeparator(date) {
    const separator = element('div', undefined, 'wa-day');
    separator.append(element('span', waDayLabel(date)));
    return separator;
  }

  // One conversation view: header (not when embedded), scrolling message list, 24h banner and composer.
  // Messages are kept newest first (server order) and drawn oldest first with the newest at the bottom.
  // Older pages load when the list is scrolled near its top (or with the "Load older messages" button) and keep the visible message in place.
  function createConversation(root, options) {
    const embedded = Boolean(options.embedded);
    const headAvatar = element('span', undefined, 'wa-head-avatar');
    const headName = element('h2', undefined, 'wa-head-name');
    headName.tabIndex = -1;
    const headNameButton = element('button', undefined, 'link-button wa-name-btn');
    headNameButton.type = 'button';
    headName.append(headNameButton);
    const headSub = element('p', undefined, 'wa-head-sub');
    const headPhone = element('span');
    const handlerBtn = element('button', undefined, 'wa-handler-btn');
    handlerBtn.type = 'button';
    handlerBtn.setAttribute('aria-haspopup', 'true');
    handlerBtn.setAttribute('aria-expanded', 'false');
    headSub.append(headPhone, document.createTextNode(' · '), handlerBtn);
    const handlerPanel = element('div', undefined, 'wa-handler-panel');
    handlerPanel.hidden = true;
    handlerPanel.setAttribute('role', 'group');
    handlerPanel.setAttribute('aria-label', 'Choose who handles this customer');
    const handlerChoices = element('div', undefined, 'wa-handler-choices');
    const handlerError = element('p', undefined, 'wa-handler-error');
    handlerError.setAttribute('role', 'alert');
    handlerError.hidden = true;
    const handlerSave = element('button', 'Save', 'wa-text-btn wa-handler-save');
    handlerSave.type = 'button';
    const handlerCancel = element('button', 'Cancel', 'wa-text-btn');
    handlerCancel.type = 'button';
    const handlerActions = element('div', undefined, 'wa-handler-actions');
    handlerActions.append(handlerCancel, handlerSave);
    handlerPanel.append(element('p', 'Handled by', 'wa-handler-title'), handlerChoices, handlerError, handlerActions);
    let handlerList = [];
    let handlerSaving = false;
    const back = waIconButton('back', 'Back to chats', 'wa-back');
    const openCustomer = element('button', 'View customer', 'wa-text-btn wa-open-customer');
    openCustomer.type = 'button';
    const head = element('header', undefined, 'wa-conv-head');
    const headText = element('div', undefined, 'wa-head-text');
    headText.append(headName, headSub);
    head.append(back, headAvatar, headText, openCustomer, handlerPanel);
    function renderHandlerButton() {
      handlerBtn.textContent = (handlerList.length ? 'Handled by ' + handlerNames(handlerList) : 'Unassigned (assign)') + ' ▾';
    }
    function closeHandlerPanel(focusButton) {
      if (handlerPanel.hidden) return;
      handlerPanel.hidden = true;
      handlerBtn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', onHandlerOutside, true);
      if (focusButton) handlerBtn.focus();
    }
    function onHandlerOutside(event) {
      if (!handlerPanel.contains(event.target) && event.target !== handlerBtn) closeHandlerPanel(false);
    }
    async function openHandlerPanel() {
      if (!customer) return;
      const target = customer;
      handlerError.hidden = true;
      handlerPanel.hidden = false;
      handlerBtn.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', onHandlerOutside, true);
      handlerSave.disabled = true;
      handlerChoices.replaceChildren(element('p', 'Loading employees…', 'hint'));
      if (!directoryReady) await loadDirectory();
      if (handlerPanel.hidden || customer !== target) return;
      if (!directoryReady) {
        handlerChoices.replaceChildren();
        handlerError.textContent = 'Employee choices could not be loaded. Close and try again.';
        handlerError.hidden = false;
        return;
      }
      const chosen = new Set(handlerList.map((employee) => employee.id));
      const active = Array.from(employees.values()).filter((employee) => employee.active);
      handlerChoices.replaceChildren(...(active.length ? active.map((employee) => {
        const label = element('label', undefined, 'checkbox-filter');
        const box = element('input');
        box.type = 'checkbox';
        box.value = employee.id;
        box.checked = chosen.has(employee.id);
        label.append(box, element('span', employee.name));
        return label;
      }) : [element('p', 'No active employees exist yet. Create one in the Employees tab.', 'hint')]));
      handlerSave.disabled = false;
      const first = handlerChoices.querySelector('input');
      if (first) first.focus();
    }
    handlerBtn.addEventListener('click', () => { if (handlerPanel.hidden) openHandlerPanel(); else closeHandlerPanel(true); });
    handlerCancel.addEventListener('click', () => closeHandlerPanel(true));
    handlerPanel.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeHandlerPanel(true); } });
    handlerSave.addEventListener('click', async () => {
      if (!customer || handlerSaving || handlerSave.disabled) return;
      const target = customer;
      const employeeIds = selectedEmployeeIds(handlerChoices);
      handlerError.hidden = true;
      handlerSaving = true;
      handlerSave.disabled = true;
      handlerSave.textContent = 'Saving…';
      try {
        const data = await api('/customers/' + encodeURIComponent(target.id) + '/employees', { method: 'PUT', body: JSON.stringify({ employeeIds }) });
        const saved = readCustomer(data && data.customer);
        applyCustomerUpdate(saved);
        if (customer === target) {
          handlerList = saved.employees;
          renderHandlerButton();
          closeHandlerPanel(true);
        }
        if (options.onHandlersChanged) options.onHandlersChanged(saved);
      } catch (failure) {
        handlerError.textContent = errorMessage(failure);
        handlerError.hidden = false;
      } finally {
        handlerSaving = false;
        handlerSave.disabled = false;
        handlerSave.textContent = 'Save';
      }
    });

    const loadStatus = element('p', undefined, 'wa-status');
    loadStatus.setAttribute('role', 'status');
    loadStatus.setAttribute('aria-live', 'polite');
    loadStatus.setAttribute('aria-atomic', 'true');
    const loadError = element('div', undefined, 'wa-notice wa-error');
    loadError.setAttribute('role', 'alert');
    loadError.hidden = true;
    const loadErrorText = element('span');
    const retry = element('button', 'Try again', 'wa-text-btn');
    retry.type = 'button';
    loadError.append(loadErrorText, retry);

    const scroller = element('div', undefined, 'wa-scroll');
    scroller.tabIndex = 0;
    scroller.setAttribute('role', 'region');
    scroller.setAttribute('aria-label', 'Messages, oldest first, newest at the bottom');
    const older = element('button', 'Load older messages', 'wa-older');
    older.type = 'button';
    older.hidden = true;
    const list = element('div', undefined, 'wa-list');
    scroller.append(older, list);
    const newPill = element('button', 'New messages', 'wa-new-pill');
    newPill.type = 'button';
    newPill.hidden = true;
    const scrollWrap = element('div', undefined, 'wa-scroll-wrap');
    scrollWrap.append(scroller, newPill);

    const banner = element('p', undefined, 'wa-banner');
    banner.setAttribute('role', 'status');
    banner.hidden = true;
    const sendError = element('p', undefined, 'wa-notice wa-error');
    sendError.setAttribute('role', 'alert');
    sendError.hidden = true;
    const form = element('form', undefined, 'wa-composer');
    form.setAttribute('aria-label', 'Send WhatsApp message');
    const templateButton = waIconButton('document', 'Send a template message', 'wa-template-btn');
    const attachButton = waIconButton('paperclip', 'Attach a file', 'wa-attach-btn');
    const fileInput = element('input');
    fileInput.type = 'file';
    fileInput.accept = attachAccept(['image', 'video', 'document']);
    fileInput.hidden = true;
    fileInput.tabIndex = -1;
    fileInput.setAttribute('aria-hidden', 'true');
    const attachChip = element('div', undefined, 'wa-attach-chip');
    attachChip.hidden = true;
    attachChip.setAttribute('role', 'group');
    attachChip.setAttribute('aria-label', 'Attached file');
    const attachThumb = element('span', undefined, 'wa-attach-thumb');
    const attachName = element('span', undefined, 'wa-attach-name');
    const attachMeta = element('span', undefined, 'wa-attach-meta');
    attachMeta.setAttribute('role', 'status');
    const attachText = element('span', undefined, 'wa-attach-text');
    attachText.append(attachName, attachMeta);
    const attachRemove = waIconButton('close', 'Remove attachment', 'wa-attach-remove');
    attachChip.append(attachThumb, attachText, attachRemove);
    const input = element('textarea', undefined, 'wa-input');
    input.rows = 1;
    input.maxLength = 4096;
    input.setAttribute('aria-label', 'Message');
    input.placeholder = 'Type a message';
    const sendButton = waIconButton('send', 'Send message', 'wa-send');
    sendButton.type = 'submit';
    const quickButton = waIconButton('bolt', 'Quick messages', 'wa-quick-btn');
    quickButton.setAttribute('aria-expanded', 'false');
    form.append(templateButton, attachButton, quickButton, input, sendButton, fileInput);
    const quickPanel = element('div', undefined, 'wa-quick');
    quickPanel.hidden = true;
    quickPanel.tabIndex = -1;
    quickPanel.setAttribute('role', 'group');
    quickPanel.setAttribute('aria-label', 'Quick messages');
    const quickSearch = element('input', undefined, 'wa-quick-search');
    quickSearch.type = 'search';
    quickSearch.placeholder = 'Search quick messages';
    quickSearch.maxLength = 100;
    quickSearch.autocomplete = 'off';
    quickSearch.setAttribute('aria-label', 'Search quick messages');
    const quickNote = element('p', undefined, 'wa-quick-note');
    quickNote.setAttribute('role', 'status');
    quickNote.setAttribute('aria-live', 'polite');
    const quickRetry = element('button', 'Try again', 'wa-text-btn');
    quickRetry.type = 'button';
    const quickList = element('ul', undefined, 'wa-quick-list');
    quickList.setAttribute('role', 'list');
    quickPanel.append(quickSearch, quickNote, quickRetry, quickList);
    const quickNotice = element('p', undefined, 'wa-banner');
    quickNotice.setAttribute('role', 'status');
    quickNotice.hidden = true;
    const composerWrap = element('div', undefined, 'wa-composer-wrap');
    composerWrap.append(quickPanel, attachChip, form);

    root.replaceChildren();
    if (!embedded) root.append(head);
    root.append(loadError, loadStatus, scrollWrap, banner, quickNotice, sendError, composerWrap);

    let customer = null;
    let messages = [];
    let next = null;
    let loaded = false;
    let busy = false;
    let version = 0;
    let controller;
    let pending = false;
    let attempt = null;
    let attachment = null;
    let uploading = false;
    let uploadToken = 0;
    let uploadController = null;
    let serverClosed = false;
    let stickToBottom = false;
    let bubbleCache = new Map();
    let openToken = 0;
    let markedKey = null;
    let markingKey = null;
    let handlerCache = null;
    function customerHandlers() {
      if (!customer) return Promise.resolve([]);
      const id = customer.id;
      if (!handlerCache || handlerCache.id !== id) {
        const held = Array.isArray(customer.employees) ? customer.employees : null;
        const cache = { id, promise: held ? Promise.resolve(held) : api('/customers/' + encodeURIComponent(id)).then((data) => readCustomer(data && data.customer).employees) };
        cache.promise.catch(() => { if (handlerCache === cache) handlerCache = null; });
        handlerCache = cache;
      }
      return handlerCache.promise;
    }

    let quickOpen = false;
    function showQuickNotice(text) {
      quickNotice.textContent = text;
      quickNotice.hidden = !text;
    }
    function renderQuick() {
      const items = quickState.items;
      const showSearch = Boolean(items) && items.length > 8;
      quickSearch.hidden = !showSearch;
      if (!showSearch) quickSearch.value = '';
      const query = quickSearch.value.trim().toLowerCase();
      const shown = (items || []).filter((item) => !query || (item.title + ' ' + item.text).toLowerCase().includes(query));
      quickList.replaceChildren(...shown.map((item) => {
        const row = element('li');
        const choice = element('button', undefined, 'wa-quick-item');
        choice.type = 'button';
        choice.dataset.quickId = item.id;
        choice.append(element('span', item.title, 'wa-quick-title'), element('span', item.text.replace(/\s+/g, ' ').trim().slice(0, 200), 'wa-quick-preview'));
        choice.addEventListener('click', () => useQuick(item));
        row.append(choice);
        return row;
      }));
      quickRetry.hidden = !quickState.error;
      if (!items) {
        quickNote.replaceChildren(quickState.error ? 'Could not load quick messages. ' + quickState.error : 'Loading quick messages…');
      } else if (!items.length) {
        const link = element('a', 'Config');
        link.href = '#config';
        link.addEventListener('click', () => { closeQuick(false); if (embedded) closeDrawer(false); });
        quickNote.replaceChildren('No quick messages yet, add them in ', link);
      } else if (!shown.length) {
        quickNote.replaceChildren('No quick messages match your search.');
      } else if (quickState.error) {
        quickNote.replaceChildren('Could not refresh quick messages. ' + quickState.error);
      } else {
        quickNote.replaceChildren();
      }
    }
    function focusQuick() {
      const first = quickList.querySelector('button');
      if (!quickSearch.hidden) quickSearch.focus();
      else if (first) first.focus();
      else if (!quickRetry.hidden) quickRetry.focus();
      else quickPanel.focus();
    }
    function onQuickChange() {
      const active = document.activeElement;
      const keepId = active && quickList.contains(active) ? active.dataset.quickId : null;
      const onPanel = active === quickPanel;
      renderQuick();
      if (keepId) {
        const same = quickList.querySelector('[data-quick-id="' + CSS.escape(keepId) + '"]');
        if (same) same.focus(); else focusQuick();
      } else if (onPanel || (active === quickRetry && quickRetry.hidden)) {
        focusQuick();
      }
    }
    function quickOutside(event) {
      if (!composerWrap.contains(event.target)) closeQuick(false);
    }
    function closeQuick(restoreFocus) {
      if (!quickOpen) return;
      quickOpen = false;
      quickPanel.hidden = true;
      quickButton.setAttribute('aria-expanded', 'false');
      quickSubscribers.delete(onQuickChange);
      document.removeEventListener('pointerdown', quickOutside, true);
      document.removeEventListener('focusin', quickOutside);
      if (restoreFocus && !quickButton.disabled) quickButton.focus();
    }
    function openQuick() {
      if (quickOpen || quickButton.disabled) return;
      quickOpen = true;
      quickSearch.value = '';
      quickPanel.hidden = false;
      quickButton.setAttribute('aria-expanded', 'true');
      quickSubscribers.add(onQuickChange);
      document.addEventListener('pointerdown', quickOutside, true);
      document.addEventListener('focusin', quickOutside);
      renderQuick();
      focusQuick();
      loadQuickMessages(false);
    }
    // Inserts the chosen text, with placeholders filled, into the message box. Nothing is sent.
    async function useQuick(item) {
      if (!customer || input.disabled) return;
      const customerId = customer.id;
      const values = { name: customer.name, handler_name: '', handler_phone: '' };
      closeQuick(false);
      input.focus();
      if (/\{\{\s*handler_(name|phone)\s*\}\}/.test(item.text)) {
        try {
          const handler = (await customerHandlers())[0];
          if (handler) {
            values.handler_name = handler.name;
            values.handler_phone = (employees.get(handler.id) || {}).phoneNumber || '';
          }
        } catch { /* the handler placeholders are reported as left as typed */ }
      }
      if (!customer || customer.id !== customerId || input.disabled) return;
      const filled = fillQuickPlaceholders(item.text, values);
      const base = input.value.trim() ? input.value : '';
      const gap = !base || /\s$/.test(base) ? '' : base.includes('\n') || filled.text.includes('\n') ? '\n' : ' ';
      const combined = base + gap + filled.text;
      if (combined.length > input.maxLength) {
        showQuickNotice('Not inserted: the message would be longer than ' + input.maxLength + ' characters.');
        return;
      }
      input.value = combined;
      input.rows = Math.min(5, combined.split('\n').length);
      controls();
      input.focus();
      input.setSelectionRange(combined.length, combined.length);
      input.scrollTop = input.scrollHeight;
      showQuickNotice(filled.missing.length ? 'Left as typed: ' + filled.missing.map((key) => '{{' + key + '}} (' + quickPlaceholderNames[key] + ' is not available)').join(', ') + '. Edit the message before sending.' : '');
    }

    function time(item) { return Date.parse(item.sentAt) || 0; }
    function windowState() {
      if (!loaded) return 'unknown';
      if (serverClosed) return 'closed';
      const incoming = messages.find((item) => item.direction === 'in');
      if (incoming) return Date.now() - time(incoming) < WA_WINDOW_MS ? 'open' : 'closed';
      if (!next) return 'closed';
      return Date.now() - time(messages[messages.length - 1]) >= WA_WINDOW_MS ? 'closed' : 'unknown';
    }
    function controls() {
      const state = windowState();
      const canSend = waSendState === 'yes' && Boolean(customer);
      const textOff = pending || !canSend || state === 'closed';
      input.disabled = textOff;
      input.placeholder = state === 'closed' ? 'Use a template to message this customer' : 'Type a message';
      sendButton.disabled = textOff || uploading || (!input.value.trim() && !attachment);
      attachButton.disabled = textOff || uploading;
      const attachLabel = state === 'closed' && canSend ? 'Files can only be sent within 24 hours of the customer\u2019s last message. Use a template.' : uploading ? 'Uploading the file…' : 'Attach a file';
      attachButton.title = attachLabel;
      attachButton.setAttribute('aria-label', attachLabel);
      attachRemove.disabled = pending;
      templateButton.disabled = pending || !canSend;
      quickButton.disabled = textOff;
      if (quickButton.disabled) closeQuick(false);
      older.disabled = busy;
      const text = waSendState === 'no' ? waNotConfigured : state === 'closed' && customer ? waWindowClosed : '';
      banner.textContent = text;
      banner.hidden = !text;
    }
    function setSendError(text) {
      sendError.textContent = text;
      sendError.hidden = !text;
    }
    function setLoadError(text, canRetry) {
      loadErrorText.textContent = text;
      retry.hidden = !canRetry;
      loadError.hidden = !text;
    }
    function firstVisible() {
      const top = scroller.getBoundingClientRect().top;
      for (const node of list.children) if (node.dataset.messageId && node.getBoundingClientRect().bottom > top) return node;
      return null;
    }
    function render(mode) {
      const anchor = mode === 'prepend' ? firstVisible() : null;
      const anchorId = anchor ? anchor.dataset.messageId : '';
      const anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;
      const content = document.createDocumentFragment();
      // Unchanged bubbles keep their nodes so playing audio/video, loaded images and focus survive a refresh.
      const nextCache = new Map();
      let day;
      let direction = '';
      for (let index = messages.length - 1; index >= 0; index--) {
        const item = messages[index];
        const date = waDate(item.sentAt);
        const key = date ? waDayStart(date) : null;
        if (key !== day) {
          if (date) content.append(waDaySeparator(date));
          day = key;
          direction = '';
        }
        const first = item.direction !== direction;
        const signature = JSON.stringify(item) + (first ? '|first' : '');
        const cached = bubbleCache.get(item.id);
        const entry = cached && cached.signature === signature ? cached : { signature, node: waBubble(item, first) };
        nextCache.set(item.id, entry);
        content.append(entry.node);
        direction = item.direction;
      }
      if (loaded && !messages.length) content.append(element('p', 'No messages yet. Send a template to start the conversation.', 'wa-empty'));
      const active = document.activeElement;
      const held = active && list.contains(active) ? active : null;
      list.replaceChildren(content);
      bubbleCache = nextCache;
      if (held && held.isConnected && document.activeElement !== held) held.focus({ preventScroll: true });
      older.hidden = !loaded || !next;
      older.disabled = busy;
      if (mode === 'bottom') {
        scroller.scrollTop = scroller.scrollHeight;
        newPill.hidden = true;
      } else if (anchorId) {
        const again = list.querySelector('[data-message-id="' + CSS.escape(anchorId) + '"]');
        if (again) scroller.scrollTop += again.getBoundingClientRect().top - anchorTop;
      }
    }
    function merge(items) {
      const byMessage = new Map();
      for (const item of items) byMessage.set(item.id, item);
      for (const item of messages) if (!byMessage.has(item.id)) byMessage.set(item.id, item);
      messages = Array.from(byMessage.values()).sort((a, b) => time(b) - time(a));
    }
    async function load(mode) {
      if (!customer) return;
      if (mode === 'older' && (busy || !next || !loaded)) return;
      const current = ++version;
      if (controller) controller.abort();
      controller = new AbortController();
      const id = customer.id;
      const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
      const stick = stickToBottom || nearBottom;
      stickToBottom = false;
      if (mode === 'reset') {
        messages = [];
        next = null;
        loaded = false;
        bubbleCache = new Map();
        newPill.hidden = true;
        list.replaceChildren();
      }
      busy = true;
      setLoadError('', false);
      loadStatus.textContent = mode === 'older' ? 'Loading older messages…' : 'Loading messages…';
      controls();
      try {
        const params = new URLSearchParams({ limit: '50' });
        if (mode === 'older') params.set('cursor', next);
        const data = readPage(await api('/customers/' + encodeURIComponent(id) + '/messages?' + params, { signal: controller.signal }));
        if (current !== version) return;
        const items = data.items.map(readWaMessage);
        if (mode === 'older') {
          if (data.nextCursor && data.nextCursor === next) throw new Error('Pagination did not advance. Reload to restart.');
          merge(items);
          next = data.nextCursor;
          render('prepend');
        } else if (mode === 'refresh' && loaded) {
          const known = new Set(messages.map((item) => item.id));
          const overlaps = !messages.length || !data.nextCursor || items.some((item) => known.has(item.id));
          if (overlaps) {
            merge(items);
            if (!known.size) next = data.nextCursor;
          } else {
            messages = items.slice();
            next = data.nextCursor;
          }
          render(stick ? 'bottom' : 'keep');
        } else {
          messages = items.slice();
          next = data.nextCursor;
          loaded = true;
          render('bottom');
        }
        loaded = true;
        loadStatus.textContent = '';
        markRead();
      } catch (error) {
        if (current !== version || error.name === 'AbortError') return;
        loadStatus.textContent = '';
        setLoadError('Could not load messages. ' + errorMessage(error), !loaded || mode !== 'older');
      } finally {
        if (current === version) {
          busy = false;
          controls();
          if (loaded && next && loadError.hidden && scroller.scrollHeight <= scroller.clientHeight + 4) load('older');
        }
      }
    }
    // Live update: re-reads the newest page without a loading state and merges it by id.
    // Stays at the bottom only when the reader already was there; otherwise the scroll position is left alone and a pill offers the jump.
    // Resolves false when the request failed so the poller can back off.
    async function poll() {
      if (!customer || !loaded || busy) return true;
      const current = ++version;
      if (controller) controller.abort();
      controller = new AbortController();
      const id = customer.id;
      const stick = stickToBottom || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
      try {
        const data = readPage(await api('/customers/' + encodeURIComponent(id) + '/messages?' + new URLSearchParams({ limit: '50' }), { signal: controller.signal }));
        if (current !== version) return true;
        const items = data.items.map(readWaMessage);
        const known = new Map(messages.map((item) => [item.id, JSON.stringify(item)]));
        const added = items.filter((item) => !known.has(item.id)).length;
        const changed = added > 0 || items.some((item) => known.get(item.id) !== JSON.stringify(item));
        if (changed) {
          const overlaps = !messages.length || !data.nextCursor || items.some((item) => known.has(item.id));
          if (overlaps) {
            const empty = !messages.length;
            merge(items);
            if (empty) next = data.nextCursor;
          } else {
            messages = items.slice();
            next = data.nextCursor;
          }
          render(stick ? 'bottom' : 'keep');
          if (added > 0 && !stick) newPill.hidden = false;
          controls();
        }
        markRead();
        return true;
      } catch (error) {
        return error.name === 'AbortError' || current !== version;
      }
    }
    async function chooseAttachment(file) {
      if (!customer || attachButton.disabled) return;
      setSendError('');
      const problem = attachProblem(file, ['image', 'video', 'document']);
      if (problem) { setSendError(problem); return; }
      const customerId = customer.id;
      clearAttachment();
      const token = ++uploadToken;
      uploadController = new AbortController();
      uploading = true;
      attachName.textContent = file.name;
      attachMeta.textContent = 'Uploading… ' + waFileSize(file.size);
      attachThumb.replaceChildren();
      attachChip.hidden = false;
      attachRemove.disabled = false;
      controls();
      try {
        const uploaded = await uploadAttachment(file, uploadController.signal);
        if (token !== uploadToken || !customer || customer.id !== customerId) return;
        attachment = uploaded;
        attachName.textContent = uploaded.fileName;
        attachMeta.textContent = waFileSize(uploaded.size);
        attachThumb.replaceChildren(attachmentThumb(uploaded, 'wa-attach-img'));
      } catch (error) {
        if (token !== uploadToken || error.name === 'AbortError') return;
        attachChip.hidden = true;
        setSendError('Could not upload the file. ' + errorMessage(error));
      } finally {
        if (token === uploadToken) {
          uploading = false;
          controls();
          if (attachment) input.focus();
        }
      }
    }
    function clearAttachment() {
      uploadToken++;
      if (uploadController) uploadController.abort();
      uploadController = null;
      uploading = false;
      attachment = null;
      attachChip.hidden = true;
      attachThumb.replaceChildren();
      controls();
    }
    async function sendText() {
      if (pending || uploading || !customer || waSendState !== 'yes') return;
      const text = input.value.trim();
      const media = attachment;
      if (!text && !media) return;
      const customerId = customer.id;
      const key = customerId + '|' + (media ? media.attachmentId + '|' : '') + text;
      if (!attempt || attempt.key !== key) attempt = { key, id: crypto.randomUUID() };
      pending = true;
      setSendError('');
      showQuickNotice('');
      controls();
      let needTemplate = false;
      try {
        const body = media
          ? { clientMessageId: attempt.id, type: 'media', attachmentId: media.attachmentId, ...(text ? { caption: text } : {}) }
          : { clientMessageId: attempt.id, text };
        await api('/customers/' + encodeURIComponent(customerId) + '/messages', { method: 'POST', body: JSON.stringify(body) });
        attempt = null;
        if (customer && customer.id === customerId) {
          input.value = '';
          input.rows = 1;
          if (media) clearAttachment();
          stickToBottom = true;
          load('refresh');
          if (options.onSent) options.onSent();
          refreshUnread();
        }
      } catch (error) {
        if (customer && customer.id === customerId) {
          if (error.status === 409 && (error.code === 'window_closed' || error.code === 'TEMPLATE_REQUIRED')) {
            serverClosed = true;
            needTemplate = true;
          } else if (error.status === 502) {
            setSendError('WhatsApp could not send the message. Try again.');
          } else {
            setSendError(errorMessage(error));
          }
        }
      } finally {
        pending = false;
        controls();
        if (needTemplate) templateButton.focus();
      }
    }
    // Marks the open chat read for this viewer once per newest customer message while it is displayed and the page is visible.
    // A hidden page or a failed call is retried by the next refresh, tab switch or visibilitychange.
    async function markRead() {
      if (!customer || !loaded || document.hidden || !options.isDisplayed || !options.isDisplayed()) return;
      const incoming = messages.find((item) => item.direction === 'in');
      const key = incoming ? incoming.id : '';
      if (key === markedKey || key === markingKey) return;
      const id = customer.id;
      const token = openToken;
      markingKey = key;
      try {
        await api('/whatsapp/chats/' + encodeURIComponent(id) + '/read', { method: 'POST' });
      } catch {
        if (token === openToken) markingKey = null;
        return;
      }
      if (token === openToken) {
        markingKey = null;
        markedKey = key;
        const latest = messages.find((item) => item.direction === 'in');
        if ((latest ? latest.id : '') !== key) { markRead(); return; }
      }
      clearChatUnread(id);
      refreshUnread();
    }
    older.addEventListener('click', () => load('older'));
    retry.addEventListener('click', () => load(loaded ? 'refresh' : 'reset'));
    scroller.addEventListener('scroll', () => {
      if (scroller.scrollTop < 120) load('older');
      if (!newPill.hidden && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160) newPill.hidden = true;
    }, { passive: true });
    newPill.addEventListener('click', () => {
      newPill.hidden = true;
      scroller.scrollTop = scroller.scrollHeight;
      scroller.focus({ preventScroll: true });
    });
    form.addEventListener('submit', (event) => { event.preventDefault(); sendText(); });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); form.requestSubmit(); }
    });
    input.addEventListener('input', () => {
      input.rows = Math.min(5, input.value.split('\n').length);
      controls();
    });
    templateButton.addEventListener('click', () => {
      if (!customer) return;
      openTemplatePicker({
        customerId: () => (customer ? customer.id : null),
        customerName: () => (customer ? customer.name : ''),
        handlers: customerHandlers,
        opener: templateButton,
        onSent: () => {
          stickToBottom = true;
          load('refresh');
          if (options.onSent) options.onSent();
          refreshUnread();
        }
      });
    });
    quickButton.addEventListener('click', () => { if (quickOpen) closeQuick(true); else openQuick(); });
    attachButton.addEventListener('click', () => { if (!attachButton.disabled) fileInput.click(); });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (file) chooseAttachment(file);
    });
    attachRemove.addEventListener('click', () => { clearAttachment(); input.focus(); });
    quickSearch.addEventListener('input', renderQuick);
    quickRetry.addEventListener('click', () => { quickPanel.focus(); loadQuickMessages(true); });
    composerWrap.addEventListener('keydown', (event) => {
      if (!quickOpen || event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeQuick(true);
        return;
      }
      if (!quickPanel.contains(event.target)) return;
      const choices = Array.from(quickList.querySelectorAll('button'));
      const index = choices.indexOf(event.target);
      let target = null;
      if (event.key === 'ArrowDown' && choices.length) target = choices[index < 0 ? 0 : (index + 1) % choices.length];
      else if (event.key === 'ArrowUp' && choices.length && index >= 0) target = index === 0 && !quickSearch.hidden ? quickSearch : choices[(index + choices.length - 1) % choices.length];
      else if (event.key === 'Home' && index >= 0) target = choices[0];
      else if (event.key === 'End' && index >= 0) target = choices[choices.length - 1];
      else if (event.key === 'Enter' && event.target === quickSearch && choices.length) target = choices[0];
      if (!target) return;
      event.preventDefault();
      if (event.key === 'Enter') target.click(); else target.focus();
    });
    back.addEventListener('click', () => { if (options.onBack) options.onBack(); });
    openCustomer.addEventListener('click', (event) => { if (options.onOpenCustomer) options.onOpenCustomer(event.currentTarget); });
    headNameButton.addEventListener('click', (event) => { if (options.onOpenCustomer) options.onOpenCustomer(event.currentTarget); });
    const conversation = {
      controls,
      setHandlers(list) {
        handlerList = Array.isArray(list) ? list : [];
        renderHandlerButton();
      },
      open(target) {
        closeHandlerPanel(false);
        customer = target;
        openToken++;
        markedKey = null;
        markingKey = null;
        handlerCache = null;
        serverClosed = false;
        attempt = null;
        clearAttachment();
        input.value = '';
        input.rows = 1;
        setSendError('');
        showQuickNotice('');
        closeQuick(false);
        headAvatar.replaceChildren(waAvatar(target.name, target.id));
        headNameButton.textContent = target.name;
        headPhone.textContent = target.phone;
        handlerList = [];
        renderHandlerButton();
        load('reset');
      },
      close() {
        openToken++;
        markedKey = null;
        markingKey = null;
        version++;
        if (controller) controller.abort();
        customer = null;
        handlerCache = null;
        messages = [];
        next = null;
        loaded = false;
        busy = false;
        bubbleCache = new Map();
        newPill.hidden = true;
        attempt = null;
        clearAttachment();
        loadStatus.textContent = '';
        setLoadError('', false);
        setSendError('');
        showQuickNotice('');
        closeQuick(false);
        list.replaceChildren();
        older.hidden = true;
        controls();
      },
      refresh() { return load(loaded ? 'refresh' : 'reset'); },
      poll,
      displayed() { return Boolean(customer) && loaded && Boolean(options.isDisplayed) && options.isDisplayed(); },
      markRead,
      focusHeading() { headName.focus(); }
    };
    waConversations.push(conversation);
    controls();
    return conversation;
  }

  // ---- Template picker ----
  const templateDialog = byId('template-dialog');
  const templateForm = byId('template-form');
  const templateState = { templates: null, loadedAt: 0, loading: false, query: '', selected: null, values: [], sources: [], refs: [], handlers: null, handlerId: '', handlerField: null, handlerToken: 0, target: null, sending: false, attempt: null, headerOverride: null, headerUploading: false, headerError: '', headerToken: 0 };
  byId('template-close').append(waIcon('close'));
  function readTemplate(item) {
    if (!item || typeof item.name !== 'string' || typeof item.language !== 'string' || typeof item.body !== 'string' || !Array.isArray(item.variables)) return null;
    return {
      name: item.name,
      language: item.language,
      category: typeof item.category === 'string' ? item.category : '',
      header: typeof item.header === 'string' ? item.header : '',
      body: item.body,
      footer: typeof item.footer === 'string' ? item.footer : '',
      buttons: Array.isArray(item.buttons) ? item.buttons.filter((button) => button && typeof button.text === 'string') : [],
      variables: item.variables.filter((variable) => variable && typeof variable.key === 'string').map((variable) => ({ key: variable.key, example: typeof variable.example === 'string' ? variable.example : '' })),
      sendable: item.sendable === true,
      headerFormat: ['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'].includes(item.headerFormat) ? item.headerFormat : 'NONE',
      headerImageConfigured: item.headerImageConfigured === true,
      headerImageUrl: typeof item.headerImageUrl === 'string' ? item.headerImageUrl : '',
      reason: typeof item.reason === 'string' ? item.reason : ''
    };
  }
  function sameTemplate(a, b) { return Boolean(a) && Boolean(b) && a.name === b.name && a.language === b.language; }
  function renderTemplateList() {
    const query = templateState.query.trim().toLowerCase();
    const all = templateState.templates || [];
    const shown = all.filter((item) => !query || (item.name + ' ' + item.category + ' ' + item.language + ' ' + item.body).toLowerCase().includes(query));
    const nodes = shown.map((item) => {
      const button = element('button', undefined, 'wa-tpl-item' + (item.sendable ? '' : ' wa-disabled'));
      button.type = 'button';
      button.dataset.name = item.name;
      button.dataset.language = item.language;
      button.setAttribute('aria-pressed', String(sameTemplate(item, templateState.selected)));
      if (!item.sendable) button.setAttribute('aria-disabled', 'true');
      button.append(element('strong', item.name, 'wa-tpl-name'), element('span', [item.category, item.language].filter(Boolean).join(' · '), 'wa-tpl-sub'));
      if (templateNeedsHeader(item)) button.append(element('span', item.headerFormat === 'IMAGE' ? 'Image header' : item.headerFormat === 'VIDEO' ? 'Video header' : 'Document header', 'wa-tpl-badge'));
      button.append(element('span', item.body, 'wa-tpl-snippet'));
      if (!item.sendable) button.append(element('span', item.reason || 'This template cannot be sent from here.', 'wa-tpl-reason'));
      button.addEventListener('click', () => selectTemplate(item));
      return button;
    });
    if (!nodes.length && templateState.templates) nodes.push(element('p', all.length ? 'No templates match your search.' : 'No templates are available.', 'wa-empty'));
    byId('template-list').replaceChildren(...nodes);
  }
  async function loadTemplates() {
    if (templateState.loading) return;
    if (templateState.templates && Date.now() - templateState.loadedAt < 300000) { renderTemplateList(); return; }
    templateState.loading = true;
    message('template-list-error', '');
    message('template-list-status', 'Loading templates…');
    byId('template-reload').hidden = true;
    try {
      const data = await api('/whatsapp/templates');
      if (!data || !Array.isArray(data.items)) throw new Error('The server returned unreadable templates. Please try again.');
      templateState.templates = data.items.map(readTemplate).filter(Boolean);
      templateState.loadedAt = Date.now();
      note(byId('template-cache-note'), data.cache && data.cache.fetchedAt ? 'Template list saved ' + dateText(data.cache.fetchedAt) + '. Refresh it in Config > WhatsApp Business.' : '');
    } catch (error) {
      message('template-list-error', error.status === 503 && error.code === 'WHATSAPP_NOT_CONFIGURED' ? 'WhatsApp templates are unavailable because WhatsApp is not configured.' : errorMessage(error));
      byId('template-reload').hidden = false;
    } finally {
      templateState.loading = false;
      message('template-list-status', '');
      renderTemplateList();
    }
  }
  // Splits text around {{key}} placeholders; filled ones become plain text, unfilled ones a highlighted marker.
  function templateParts(text, template, values) {
    const parts = [];
    const pattern = /\{\{\s*([^{}\s]+)\s*\}\}/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(text))) {
      if (match.index > last) parts.push(text.slice(last, match.index));
      const index = template.variables.findIndex((variable) => variable.key === match[1]);
      const value = index >= 0 ? String(values[index] || '').trim() : '';
      parts.push(value || element('mark', '{{' + match[1] + '}}', 'wa-var'));
      last = pattern.lastIndex;
    }
    if (last < text.length) parts.push(text.slice(last));
    return parts;
  }
  function templatePreview(template, values) {
    const node = element('div', undefined, 'wa-msg out wa-first');
    const bubble = element('div', undefined, 'wa-bubble');
    if (templateNeedsHeader(template)) {
      const media = element('div', undefined, 'wa-tpl-header-media');
      media.append(templateHeaderMedia(template));
      bubble.append(media);
    }
    if (template.header) {
      const header = element('div', undefined, 'wa-tpl-header');
      header.append(...templateParts(template.header, template, values));
      bubble.append(header);
    }
    const body = element('div', undefined, 'wa-text');
    body.append(...templateParts(template.body, template, values));
    bubble.append(body);
    if (template.footer) {
      const footer = element('div', undefined, 'wa-tpl-footer');
      footer.append(...templateParts(template.footer, template, values));
      bubble.append(footer);
    }
    const meta = element('span', undefined, 'wa-meta');
    meta.append(element('time', waTimeFormat.format(new Date()), 'wa-time'));
    bubble.append(meta);
    node.append(bubble);
    if (template.buttons.length) {
      const buttons = element('div', undefined, 'wa-tpl-btns');
      for (const button of template.buttons) buttons.append(element('span', button.text, 'wa-tpl-btn'));
      node.append(buttons);
    }
    return node;
  }
  function templateNeedsHeader(template) { return template.headerFormat === 'IMAGE' || template.headerFormat === 'VIDEO' || template.headerFormat === 'DOCUMENT'; }
  function templateHeaderMissing(template) {
    return templateNeedsHeader(template) && (templateState.headerUploading || !(templateState.headerOverride || template.headerImageConfigured));
  }
  function templateComplete() {
    const template = templateState.selected;
    return Boolean(template) && !templateHeaderMissing(template) && template.variables.every((variable, index) => String(templateState.values[index] || '').trim());
  }
  // The file shown in the header: the override for this send, else the configured default.
  function templateHeaderMedia(template) {
    const override = templateState.headerOverride;
    if (override) return attachmentThumb(override, 'wa-tpl-header-img');
    if (template.headerImageConfigured && template.headerImageUrl.startsWith('/') && !template.headerImageUrl.startsWith('//')) {
      if (template.headerFormat !== 'IMAGE') return attachmentThumb({ kind: template.headerFormat === 'VIDEO' ? 'video' : 'document', attachmentId: '' }, 'wa-tpl-header-img');
      const image = document.createElement('img');
      image.className = 'wa-tpl-header-img';
      image.alt = 'Default header image';
      image.src = template.headerImageUrl;
      return image;
    }
    return element('div', 'Header ' + template.headerFormat.toLowerCase() + ' needed', 'wa-tpl-header-missing');
  }
  function renderTemplateHeader() {
    const template = templateState.selected;
    const box = byId('template-header-box');
    if (!template || !templateNeedsHeader(template)) { box.hidden = true; box.replaceChildren(); return; }
    const kind = template.headerFormat.toLowerCase();
    const noun = kind === 'image' ? 'header image' : kind === 'video' ? 'header video' : 'header file';
    const override = templateState.headerOverride;
    const fileInput = byId('template-header-file');
    fileInput.accept = attachAccept([kind]);
    let note;
    if (templateState.headerUploading) note = 'Uploading…';
    else if (override) note = 'Using ' + override.fileName + ' for this send only.';
    else if (template.headerImageConfigured) note = 'Default ' + noun + ' from Config.';
    else note = 'No default ' + noun + ' is set. Choose one for this send or set a default in Config > WhatsApp Business > Template images.';
    const pick = element('button', override || template.headerImageConfigured ? 'Use a different ' + noun : 'Choose ' + noun, 'wa-text-btn');
    pick.type = 'button';
    pick.id = 'template-header-pick';
    pick.disabled = templateState.headerUploading || templateState.sending;
    pick.addEventListener('click', () => fileInput.click());
    const actions = element('div', undefined, 'wa-tpl-media-actions');
    actions.append(pick);
    if (override) {
      const reset = element('button', template.headerImageConfigured ? 'Use default' : 'Remove', 'wa-text-btn');
      reset.type = 'button';
      reset.disabled = templateState.headerUploading || templateState.sending;
      reset.addEventListener('click', () => {
        templateState.headerOverride = null;
        templateState.headerError = '';
        renderTemplateHeader();
        updateTemplatePreview();
        byId('template-header-pick').focus();
      });
      actions.append(reset);
    }
    const status = element('p', note, 'wa-tpl-media-note' + (!override && !template.headerImageConfigured && !templateState.headerUploading ? ' wa-tpl-media-warn' : ''));
    status.setAttribute('role', 'status');
    const nodes = [element('span', 'Header ' + kind, 'wa-field-label'), status, actions];
    if (templateState.headerError) {
      const failure = element('p', templateState.headerError, 'wa-field-hint');
      failure.setAttribute('role', 'alert');
      nodes.push(failure);
    }
    box.hidden = false;
    box.replaceChildren(...nodes);
  }
  async function uploadTemplateHeader(file) {
    const template = templateState.selected;
    if (!template || !templateNeedsHeader(template) || templateState.sending) return;
    const kind = template.headerFormat.toLowerCase();
    const problem = attachProblem(file, [kind]);
    if (problem) {
      templateState.headerError = problem;
      renderTemplateHeader();
      return;
    }
    const token = ++templateState.headerToken;
    templateState.headerUploading = true;
    templateState.headerError = '';
    renderTemplateHeader();
    updateTemplatePreview();
    try {
      const uploaded = await uploadAttachment(file);
      if (token !== templateState.headerToken) return;
      if (uploaded.kind !== kind) throw new Error('The uploaded file is not a ' + kind + '.');
      templateState.headerOverride = uploaded;
    } catch (error) {
      if (token !== templateState.headerToken) return;
      templateState.headerError = 'Could not upload the file. ' + errorMessage(error);
    }
    templateState.headerUploading = false;
    renderTemplateHeader();
    updateTemplatePreview();
    byId('template-header-pick').focus();
  }
  byId('template-header-file').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (file) uploadTemplateHeader(file);
  });
  function updateTemplatePreview() {
    const template = templateState.selected;
    if (!template) return;
    byId('template-preview').replaceChildren(templatePreview(template, templateState.values));
    updateTemplateSend();
  }
  function updateTemplateSend() {
    byId('template-send').disabled = templateState.sending || !templateComplete();
    byId('template-send').textContent = templateState.sending ? 'Sending…' : 'Send template';
    byId('template-fields').disabled = templateState.sending;
    for (const control of byId('template-header-box').querySelectorAll('button')) control.disabled = templateState.sending || templateState.headerUploading;
  }
  const TEMPLATE_SOURCES = [
    ['handler-name', 'Handled by: name'],
    ['handler-phone', 'Handled by: phone number'],
    ['customer-name', 'Customer name'],
    ['custom', 'Custom text']
  ];
  function defaultTemplateSource(variable, index) {
    if (variable.key === '2') return 'handler-phone';
    if (variable.key === '1' || index === 0) return 'handler-name';
    if (index === 1) return 'handler-phone';
    return 'custom';
  }
  function templateHandler() {
    const list = Array.isArray(templateState.handlers) ? templateState.handlers : [];
    return list.find((item) => item.id === templateState.handlerId) || list[0] || null;
  }
  // Resolves a non-custom source to the text it fills and the hint to show when that text is empty.
  function resolveTemplateSource(source) {
    if (source === 'customer-name') return { value: templateState.target ? String(templateState.target.customerName()) : '', hint: '' };
    if (templateState.handlers === null) return { value: '', hint: 'Loading handler…' };
    if (templateState.handlers === 'error') return { value: '', hint: 'Handler could not be loaded' };
    const handler = templateHandler();
    if (!handler) return { value: '', hint: 'No handler assigned' };
    if (source === 'handler-name') return { value: handler.name, hint: '' };
    const phone = employees.get(handler.id)?.phoneNumber || '';
    return { value: phone, hint: phone ? '' : 'Handler has no phone number, add one in Employees' };
  }
  function applyTemplateSource(index) {
    const ref = templateState.refs[index];
    if (!ref) return;
    const source = templateState.sources[index];
    ref.select.value = source;
    if (source === 'custom') { ref.hint.textContent = ''; ref.hint.hidden = true; return; }
    const resolved = resolveTemplateSource(source);
    const value = resolved.value.replace(/[\t\r\n]+/g, ' ');
    ref.input.value = value;
    templateState.values[index] = value;
    ref.hint.textContent = value.trim() ? '' : resolved.hint;
    ref.hint.hidden = !ref.hint.textContent;
  }
  function refreshTemplateSources() {
    if (!templateState.selected) return;
    templateState.refs.forEach((ref, index) => applyTemplateSource(index));
    updateTemplatePreview();
  }
  function ensureTemplateHandlerField() {
    if (templateState.handlerField) { templateState.handlerField.remove(); templateState.handlerField = null; }
    const handlers = Array.isArray(templateState.handlers) ? templateState.handlers : [];
    if (!templateState.selected || !templateState.selected.variables.length || handlers.length < 2) return;
    const label = element('label', undefined, 'wa-field');
    label.append(element('span', 'Handler', 'wa-field-label'));
    const select = element('select');
    select.id = 'template-handler';
    for (const handler of handlers) {
      const option = element('option', handler.name);
      option.value = handler.id;
      select.append(option);
    }
    select.value = templateHandler().id;
    select.addEventListener('change', () => { templateState.handlerId = select.value; refreshTemplateSources(); });
    label.append(select);
    templateState.handlerField = label;
    byId('template-field-list').prepend(label);
  }
  function selectTemplate(template) {
    if (!template.sendable || templateState.sending) return;
    if (!sameTemplate(template, templateState.selected)) {
      templateState.selected = template;
      templateState.headerOverride = null;
      templateState.headerUploading = false;
      templateState.headerError = '';
      templateState.headerToken++;
      templateState.values = template.variables.map(() => '');
      templateState.sources = template.variables.map(defaultTemplateSource);
      templateState.refs = [];
      templateState.handlerField = null;
      message('template-error', '');
      byId('template-placeholder').hidden = true;
      templateForm.hidden = false;
      byId('template-selected').textContent = template.name + ' · ' + template.language + (template.category ? ' · ' + template.category : '');
      const fields = template.variables.map((variable, index) => {
        const group = element('div', undefined, 'wa-field');
        group.append(element('span', '{{' + variable.key + '}}', 'wa-field-label'));
        const row = element('div', undefined, 'wa-field-row');
        const select = element('select');
        select.setAttribute('aria-label', 'Fill {{' + variable.key + '}} with');
        for (const [value, text] of TEMPLATE_SOURCES) {
          const option = element('option', text);
          option.value = value;
          select.append(option);
        }
        const field = element('input');
        field.type = 'text';
        field.maxLength = 1024;
        field.autocomplete = 'off';
        field.required = true;
        field.placeholder = variable.example || 'Value';
        field.setAttribute('aria-label', 'Value for {{' + variable.key + '}}');
        const hint = element('p', '', 'wa-field-hint');
        hint.hidden = true;
        select.addEventListener('change', () => {
          templateState.sources[index] = select.value;
          applyTemplateSource(index);
          updateTemplatePreview();
          field.focus();
        });
        field.addEventListener('input', () => {
          if (/[\t\r\n]/.test(field.value)) field.value = field.value.replace(/[\t\r\n]+/g, ' ');
          templateState.values[index] = field.value;
          templateState.sources[index] = 'custom';
          select.value = 'custom';
          hint.textContent = '';
          hint.hidden = true;
          updateTemplatePreview();
        });
        row.append(select, field);
        group.append(row, hint);
        templateState.refs.push({ select, input: field, hint });
        return group;
      });
      if (!fields.length) fields.push(element('p', 'This template has no variables.', 'wa-hint'));
      byId('template-field-list').replaceChildren(...fields);
      ensureTemplateHandlerField();
      templateState.refs.forEach((ref, index) => applyTemplateSource(index));
    }
    for (const node of byId('template-list').children) node.setAttribute('aria-pressed', String(node.dataset.name === template.name && node.dataset.language === template.language));
    byId('template-body').dataset.view = 'form';
    renderTemplateHeader();
    updateTemplatePreview();
    const first = byId('template-field-list').querySelector('input');
    (first || byId('template-send')).focus();
  }
  function openTemplatePicker(target) {
    templateState.target = target;
    templateState.selected = null;
    templateState.headerOverride = null;
    templateState.headerUploading = false;
    templateState.headerError = '';
    templateState.headerToken++;
    byId('template-header-box').hidden = true;
    templateState.values = [];
    templateState.sources = [];
    templateState.refs = [];
    templateState.handlerField = null;
    templateState.handlers = null;
    templateState.handlerId = '';
    const loadToken = ++templateState.handlerToken;
    target.handlers().then((list) => {
      if (loadToken !== templateState.handlerToken) return;
      templateState.handlers = list;
      templateState.handlerId = list.length ? list[0].id : '';
    }, () => {
      if (loadToken !== templateState.handlerToken) return;
      templateState.handlers = 'error';
    }).then(() => {
      if (loadToken !== templateState.handlerToken) return;
      ensureTemplateHandlerField();
      refreshTemplateSources();
    });
    templateState.query = '';
    byId('template-search').value = '';
    byId('template-placeholder').hidden = false;
    templateForm.hidden = true;
    byId('template-body').dataset.view = 'list';
    message('template-error', '');
    renderTemplateList();
    templateDialog.showModal();
    byId('template-search').focus();
    loadTemplates();
  }
  function closeTemplatePicker() { if (!templateState.sending) templateDialog.close(); }
  byId('template-close').addEventListener('click', closeTemplatePicker);
  byId('template-cancel').addEventListener('click', closeTemplatePicker);
  byId('template-reload').addEventListener('click', () => { templateState.templates = null; loadTemplates(); });
  byId('template-back').addEventListener('click', () => {
    byId('template-body').dataset.view = 'list';
    const current = Array.from(byId('template-list').children).find((node) => node.getAttribute('aria-pressed') === 'true');
    (current || byId('template-search')).focus();
  });
  byId('template-search').addEventListener('input', (event) => { templateState.query = event.target.value; renderTemplateList(); });
  templateDialog.addEventListener('cancel', (event) => { if (templateState.sending) event.preventDefault(); });
  templateDialog.addEventListener('close', () => {
    const opener = templateState.target ? templateState.target.opener : null;
    templateState.target = null;
    if (opener && opener.isConnected && !opener.disabled) opener.focus();
  });
  templateForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const template = templateState.selected;
    const target = templateState.target;
    if (!template || !target || templateState.sending) return;
    const customerId = target.customerId();
    if (!customerId) { message('template-error', 'Open a chat first.'); return; }
    if (!templateComplete()) { message('template-error', 'Fill in every variable before sending.'); return; }
    const params = template.variables.map((variable, index) => String(templateState.values[index]).trim());
    const overrideId = templateNeedsHeader(template) && templateState.headerOverride ? templateState.headerOverride.attachmentId : '';
    const key = [customerId, template.name, template.language, JSON.stringify(params), overrideId].join('|');
    if (!templateState.attempt || templateState.attempt.key !== key) templateState.attempt = { key, id: crypto.randomUUID() };
    templateState.sending = true;
    message('template-error', '');
    updateTemplateSend();
    let sent = false;
    try {
      const headerAttachmentId = templateNeedsHeader(template) && templateState.headerOverride ? templateState.headerOverride.attachmentId : '';
      const body = { clientMessageId: templateState.attempt.id, template: { name: template.name, language: template.language } };
      if (params.length) body.template.params = params;
      if (headerAttachmentId) body.template.headerAttachmentId = headerAttachmentId;
      await api('/customers/' + encodeURIComponent(customerId) + '/messages', { method: 'POST', body: JSON.stringify(body) });
      templateState.attempt = null;
      sent = true;
    } catch (error) {
      message('template-error', error.status === 502 ? 'WhatsApp could not send the message. Try again.' : error.code === 'template_header_image_required' ? 'This template needs a header file. Choose one for this send or set a default in Config > WhatsApp Business > Template images.' : errorMessage(error));
    } finally {
      templateState.sending = false;
      updateTemplateSend();
    }
    if (sent) {
      templateDialog.close();
      target.onSent();
    }
  });

  // ---- Bulk add customers: paste or choose a CSV, assign, optional intro template, then add in batches of 25 ----
  // Everything shown comes from textContent. The file is read in the browser and never uploaded.
  const bulkDialog = byId('bulk-dialog');
  const BULK_MAX_ROWS = 2000;
  const BULK_BATCH = 25;
  const BULK_REASONS = {
    name_required: 'Name is missing',
    name_too_long: 'Name is longer than 200 characters',
    invalid_phone: 'Phone number is not valid',
    notes_too_long: 'Notes are longer than 4000 characters',
    duplicate_phone: 'Same phone number as an earlier row',
    invalid_employee: 'The chosen employee is not active',
    not_saved: 'Could not be saved; try again',
    no_handler: 'No handler assigned, so a handler variable could not be filled',
    missing_value: 'A template value was empty (for example the handler has no phone number)',
    header_image_required: 'The template needs a header file and none is set',
    send_failed: 'WhatsApp could not send the message',
    not_on_whatsapp: 'The number is not on WhatsApp',
    rate_limited: 'WhatsApp is limiting messages right now'
  };
  const BULK_STATUS_TEXT = { created: 'Added', exists: 'Already exists', invalid: 'Invalid', duplicate_in_request: 'Duplicate', not_sent: 'Not sent' };
  const BULK_SOURCES = [['customer_name', 'Customer name'], ['handler_name', 'Handled by: name'], ['handler_phone', 'Handled by: phone number'], ['custom', 'Fixed text']];
  const bulk = freshBulk();
  function freshBulk() {
    return { step: 'data', rows: [], tooMany: false, mode: 'none', oneId: '', splitIds: new Set(), intro: false, templates: null, template: null, sources: [], values: [], header: null, headerUploading: false, headerError: '', headerToken: 0, templateLoading: false, results: [], running: false, stopRequested: false, decide: null, finished: false, opener: null };
  }
  function resetBulk() {
    const next = freshBulk();
    for (const key of Object.keys(next)) bulk[key] = next[key];
  }
  function bulkIntroAvailable() { return featuresLoaded && whatsappAvailable() && waSendState === 'yes'; }
  function bulkStepList() { return bulkIntroAvailable() ? ['data', 'assign', 'intro', 'confirm', 'run'] : ['data', 'assign', 'confirm', 'run']; }

  // Same rules as the server: ten digits (or a leading zero and ten) are Indian, 8 to 15 digits in all, key = last ten digits.
  function bulkPhone(value) {
    const text = String(value);
    if (text.length > 64) return null;
    const digits = text.replace(/\D/g, '');
    const normalized = digits.length === 10 ? '91' + digits : digits.length === 11 && digits.startsWith('0') ? '91' + digits.slice(1) : digits;
    if (normalized.length < 8 || normalized.length > 15) return null;
    return { phone: '+' + normalized, key: normalized.slice(-10) };
  }
  // Splits the text into records at line ends that are not inside a quoted field.
  function bulkRecords(text) {
    const records = [];
    let current = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') {
        if (quoted && text[i + 1] === '"') { current += '""'; i++; continue; }
        if (quoted) quoted = false;
        else if (/(^|[,\t])\s*$/.test(current)) quoted = true;
        current += ch;
        continue;
      }
      if (!quoted && (ch === '\n' || ch === '\r')) {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        records.push(current);
        current = '';
        continue;
      }
      current += ch;
    }
    records.push(current);
    return records.filter((record) => record.trim() !== '');
  }
  function bulkFields(record, delimiter) {
    const fields = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < record.length; i++) {
      const ch = record[i];
      if (quoted) {
        if (ch === '"') { if (record[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += ch;
        continue;
      }
      if (ch === delimiter) { fields.push(field.trim()); field = ''; continue; }
      if (ch === '"' && field.trim() === '') { quoted = true; field = ''; continue; }
      field += ch;
    }
    fields.push(field.trim());
    return fields;
  }
  function bulkSplit(record) {
    if (record.includes('\t')) {
      const tabbed = bulkFields(record, '\t');
      if (tabbed.length > 1) return tabbed;
    }
    return bulkFields(record, ',');
  }
  function parseBulk(text) {
    const records = bulkRecords(text);
    const rows = [];
    const seen = new Map();
    records.forEach((record, position) => {
      const fields = bulkSplit(record);
      if (position === 0 && /^(name|customer|customer name)$/i.test(fields[0] || '') && /^(phone|mobile|number|phone number|mobile number)$/i.test(fields[1] || '')) return;
      const name = (fields[0] || '').replace(/\s+/g, ' ').trim();
      const rawPhone = fields[1] || '';
      const notes = fields.slice(2).filter((part) => part !== '').join(', ').trim();
      const phone = bulkPhone(rawPhone);
      let problem = '';
      if (!name) problem = 'name_required';
      else if (name.length > 200) problem = 'name_too_long';
      else if (!phone) problem = 'invalid_phone';
      else if (notes.length > 4000) problem = 'notes_too_long';
      else if (seen.has(phone.key)) problem = 'duplicate_phone';
      const row = { number: rows.length + 1, name, rawPhone, phone: phone ? phone.phone : '', notes, problem, employeeId: '' };
      if (!problem) seen.set(phone.key, row.number);
      else if (problem === 'duplicate_phone') row.duplicateOf = seen.get(phone.key);
      rows.push(row);
    });
    return rows;
  }
  function bulkReady() { return bulk.rows.filter((row) => !row.problem); }
  function bulkReasonText(reason) { return BULK_REASONS[reason] || reason || ''; }
  function bulkTable(headings, rows) {
    const table = element('table');
    const head = element('tr');
    for (const heading of headings) head.append(element('th', heading));
    const thead = element('thead');
    thead.append(head);
    table.append(thead);
    const body = element('tbody');
    for (const cells of rows) {
      const tr = element('tr');
      for (const cell of cells) {
        const td = element('td', cell.text);
        if (cell.className) td.className = cell.className;
        tr.append(td);
      }
      body.append(tr);
    }
    table.append(body);
    return table;
  }
  function renderBulkPreview() {
    const rows = bulk.rows;
    const ready = bulkReady().length;
    const invalid = rows.filter((row) => row.problem && row.problem !== 'duplicate_phone').length;
    const duplicates = rows.filter((row) => row.problem === 'duplicate_phone').length;
    bulk.tooMany = rows.length > BULK_MAX_ROWS;
    const preview = byId('bulk-preview');
    if (!rows.length) {
      byId('bulk-summary').textContent = '';
      preview.hidden = true;
      preview.replaceChildren();
      return;
    }
    let summary = rows.length + (rows.length === 1 ? ' row' : ' rows') + ': ' + ready + ' ready, ' + invalid + ' invalid, ' + duplicates + (duplicates === 1 ? ' duplicate' : ' duplicates') + '.';
    if (bulk.tooMany) summary += ' That is more than the ' + BULK_MAX_ROWS + ' customers allowed at a time; split the list.';
    byId('bulk-summary').textContent = summary;
    const onlyProblems = byId('bulk-problems-only').checked;
    const shown = rows.filter((row) => !onlyProblems || row.problem);
    const limit = 200;
    const cells = shown.slice(0, limit).map((row) => [
      { text: String(row.number) }, { text: row.name || '(missing)' }, { text: row.phone || row.rawPhone || '(missing)' }, { text: row.notes },
      row.problem ? { text: bulkReasonText(row.problem) + (row.duplicateOf ? ' (row ' + row.duplicateOf + ')' : ''), className: 'bulk-bad' } : { text: 'Ready', className: 'bulk-good' }
    ]);
    const nodes = [bulkTable(['#', 'Name', 'Phone', 'Notes', 'Check'], cells)];
    if (shown.length > limit) nodes.push(element('p', 'Showing the first ' + limit + ' of ' + shown.length + ' rows.', 'hint'));
    if (!shown.length) nodes.push(element('p', 'No rows have problems.', 'hint'));
    preview.replaceChildren(...nodes);
    preview.hidden = false;
  }
  function reparseBulk() {
    bulk.rows = parseBulk(byId('bulk-text').value);
    renderBulkPreview();
  }
  byId('bulk-text').addEventListener('input', reparseBulk);
  byId('bulk-problems-only').addEventListener('change', renderBulkPreview);
  byId('bulk-file').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    message('bulk-error', '');
    if (file.size > 2 * 1024 * 1024) { message('bulk-error', 'This file is larger than 2 MB. Split it into smaller files.'); return; }
    try {
      byId('bulk-text').value = await file.text();
      reparseBulk();
    } catch {
      message('bulk-error', 'The file could not be read.');
    }
  });

  function bulkActiveEmployees() { return Array.from(employees.values()).filter((employee) => employee.active); }
  function bulkChosenEmployees() {
    if (bulk.mode === 'one') return bulk.oneId ? [bulk.oneId] : [];
    if (bulk.mode === 'split') return bulkActiveEmployees().filter((employee) => bulk.splitIds.has(employee.id)).map((employee) => employee.id);
    return [];
  }
  // The employee of each ready row; computed here so every batch can be sent on its own.
  function applyBulkAssignment() {
    const ids = bulkChosenEmployees();
    bulkReady().forEach((row, index) => { row.employeeId = ids.length ? ids[index % ids.length] : ''; });
  }
  function renderBulkAssign() {
    const active = bulkActiveEmployees();
    const select = byId('bulk-one-employee');
    const options = [];
    const blank = element('option', 'Choose an employee');
    blank.value = '';
    options.push(blank);
    for (const employee of active) {
      const option = element('option', employee.name + ' · ' + employee.id);
      option.value = employee.id;
      options.push(option);
    }
    select.replaceChildren(...options);
    select.value = active.some((employee) => employee.id === bulk.oneId) ? bulk.oneId : '';
    const container = byId('bulk-split-choices');
    fillEmployeeChoices(container, bulk.splitIds);
    for (const input of container.querySelectorAll('input[type=checkbox]')) {
      input.addEventListener('change', () => { if (input.checked) bulk.splitIds.add(input.value); else bulk.splitIds.delete(input.value); updateBulkAssignNote(); });
    }
    for (const radio of bulkDialog.querySelectorAll('input[name=bulk-mode]')) radio.checked = radio.value === bulk.mode;
    byId('bulk-one-field').hidden = bulk.mode !== 'one';
    byId('bulk-split-field').hidden = bulk.mode !== 'split';
    updateBulkAssignNote();
  }
  function updateBulkAssignNote() {
    const ready = bulkReady().length;
    const ids = bulkChosenEmployees();
    let text = '';
    if (bulk.mode === 'none') text = 'The ' + ready + ' new customers will be unassigned; assign them later from the Customers list.';
    else if (bulk.mode === 'one') text = ids.length ? ready + ' customers will be assigned to ' + bulkEmployeeName(ids[0]) + '.' : 'Choose the employee.';
    else text = ids.length ? 'About ' + Math.ceil(ready / ids.length) + ' customers each across ' + ids.length + (ids.length === 1 ? ' employee.' : ' employees.') : 'Choose at least one employee.';
    byId('bulk-assign-note').textContent = text;
  }
  function bulkEmployeeName(id) { const employee = employees.get(id); return employee ? employee.name : id; }
  for (const radio of bulkDialog.querySelectorAll('input[name=bulk-mode]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      bulk.mode = radio.value;
      byId('bulk-one-field').hidden = bulk.mode !== 'one';
      byId('bulk-split-field').hidden = bulk.mode !== 'split';
      updateBulkAssignNote();
    });
  }
  byId('bulk-one-employee').addEventListener('change', (event) => { bulk.oneId = event.target.value; updateBulkAssignNote(); });

  // ---- Intro message ----
  function bulkStorageKey(template) { return 'linekeep.bulkIntro.' + template.name + '.' + template.language; }
  function bulkStoredMapping(template) {
    try {
      const stored = JSON.parse(localStorage.getItem(bulkStorageKey(template)) || 'null');
      if (!Array.isArray(stored) || stored.length !== template.variables.length) return null;
      const sources = stored.map((item) => item && BULK_SOURCES.some((entry) => entry[0] === item.source) ? item.source : null);
      if (sources.includes(null)) return null;
      return { sources, values: stored.map((item) => typeof item.value === 'string' ? item.value.slice(0, 1024) : '') };
    } catch { return null; }
  }
  function saveBulkMapping() {
    const template = bulk.template;
    if (!template) return;
    try {
      localStorage.setItem(bulkStorageKey(template), JSON.stringify(template.variables.map((_, index) => ({ source: bulk.sources[index], value: bulk.sources[index] === 'custom' ? bulk.values[index] : '' }))));
    } catch { /* Remembering the mapping is optional. */ }
  }
  function bulkHandlerSource(source) { return source === 'handler_name' || source === 'handler_phone'; }
  function selectBulkTemplate(template) {
    bulk.template = template;
    bulk.header = null;
    bulk.headerUploading = false;
    bulk.headerError = '';
    bulk.headerToken++;
    if (!template) { bulk.sources = []; bulk.values = []; return; }
    const stored = bulkStoredMapping(template);
    bulk.sources = stored ? stored.sources : template.variables.map((_, index) => index === 0 ? 'customer_name' : 'custom');
    bulk.values = stored ? stored.values : template.variables.map(() => '');
    if (bulk.mode === 'none') bulk.sources = bulk.sources.map((source) => bulkHandlerSource(source) ? 'custom' : source);
  }
  function bulkSample() {
    const row = bulkReady()[0];
    const handler = row && row.employeeId ? employees.get(row.employeeId) : null;
    return { name: row ? row.name : 'Customer', handlerName: handler ? handler.name : 'Handler', handlerPhone: handler ? handler.phoneNumber || '' : '' };
  }
  function bulkSampleValues() {
    const sample = bulkSample();
    return bulk.sources.map((source, index) => source === 'customer_name' ? sample.name : source === 'handler_name' ? sample.handlerName : source === 'handler_phone' ? sample.handlerPhone : String(bulk.values[index] || '').trim());
  }
  function renderBulkIntroPreview() {
    const template = bulk.template;
    const box = byId('bulk-intro-preview');
    if (!template) { box.replaceChildren(); return; }
    const values = bulkSampleValues();
    const parts = [];
    if (templateNeedsHeader(template)) parts.push(element('div', '[' + template.headerFormat.toLowerCase() + ' header]', 'bulk-bubble-part bulk-sample'));
    for (const [text, className] of [[template.header, ''], [template.body, ''], [template.footer, 'bulk-bubble-footer']]) {
      if (!text) continue;
      const part = element('div', undefined, 'bulk-bubble-part ' + className);
      part.append(...templateParts(text, template, values));
      parts.push(part);
    }
    box.replaceChildren(...parts);
  }
  function bulkHeaderState(template) {
    if (!template || !templateNeedsHeader(template)) return null;
    return bulk.header ? 'override' : template.headerImageConfigured ? 'default' : 'missing';
  }
  function renderBulkHeader() {
    const template = bulk.template;
    const box = byId('bulk-header-box');
    const state = bulkHeaderState(template);
    if (!state) { box.hidden = true; box.replaceChildren(); return; }
    const kind = template.headerFormat.toLowerCase();
    const noun = kind === 'image' ? 'image' : kind === 'video' ? 'video' : 'document';
    const fileInput = byId('bulk-header-file');
    fileInput.accept = attachAccept([kind]);
    const note = bulk.headerUploading ? 'Uploading…'
      : state === 'override' ? 'Header ' + noun + ': using ' + bulk.header.fileName + ' for every message.'
      : 'Default ' + noun + ': ' + (state === 'default' ? 'configured (set in Config > WhatsApp Business > Template images).' : 'missing. Choose a file below or set a default in Config > WhatsApp Business > Template images.');
    const status = element('p', note, state === 'missing' && !bulk.headerUploading ? 'bulk-warn' : undefined);
    status.setAttribute('role', 'status');
    const actions = element('div', undefined, 'actions');
    const pick = element('button', state === 'missing' ? 'Choose ' + noun : 'Use a different ' + noun, 'secondary');
    pick.type = 'button';
    pick.disabled = bulk.headerUploading;
    pick.addEventListener('click', () => fileInput.click());
    actions.append(pick);
    if (bulk.header) {
      const reset = element('button', template.headerImageConfigured ? 'Use the default' : 'Remove file', 'secondary');
      reset.type = 'button';
      reset.disabled = bulk.headerUploading;
      reset.addEventListener('click', () => { bulk.header = null; bulk.headerError = ''; renderBulkHeader(); });
      actions.append(reset);
    }
    const nodes = [status, actions];
    if (bulk.headerError) { const failure = element('p', bulk.headerError, 'error-text'); failure.setAttribute('role', 'alert'); nodes.push(failure); }
    box.hidden = false;
    box.replaceChildren(...nodes);
  }
  byId('bulk-header-file').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    const template = bulk.template;
    if (!file || !template || !templateNeedsHeader(template)) return;
    const kind = template.headerFormat.toLowerCase();
    const problem = attachProblem(file, [kind]);
    if (problem) { bulk.headerError = problem; renderBulkHeader(); return; }
    const token = ++bulk.headerToken;
    bulk.headerUploading = true;
    bulk.headerError = '';
    renderBulkHeader();
    try {
      const uploaded = await uploadAttachment(file);
      if (token !== bulk.headerToken) return;
      if (uploaded.kind !== kind) throw new Error('The uploaded file is not a ' + kind + '.');
      bulk.header = uploaded;
    } catch (error) {
      if (token !== bulk.headerToken) return;
      bulk.headerError = 'Could not upload the file. ' + errorMessage(error);
    }
    bulk.headerUploading = false;
    renderBulkHeader();
  });
  function renderBulkVars() {
    const template = bulk.template;
    const container = byId('bulk-vars');
    byId('bulk-handler-note').hidden = bulk.mode !== 'none' || !template || !template.variables.length;
    if (!template) { container.replaceChildren(); return; }
    const nodes = template.variables.map((variable, index) => {
      const wrapper = element('div', undefined, 'bulk-var');
      wrapper.append(element('span', '{{' + variable.key + '}}' + (variable.example ? ' (for example ' + variable.example + ')' : '')));
      const select = element('select');
      select.setAttribute('aria-label', 'Fill {{' + variable.key + '}} with');
      for (const [value, text] of BULK_SOURCES) {
        const option = element('option', text);
        option.value = value;
        option.disabled = bulk.mode === 'none' && bulkHandlerSource(value);
        select.append(option);
      }
      select.value = bulk.sources[index];
      const input = element('input');
      input.type = 'text';
      input.maxLength = 1024;
      input.autocomplete = 'off';
      input.placeholder = variable.example || 'Text for every customer';
      input.setAttribute('aria-label', 'Fixed text for {{' + variable.key + '}}');
      input.value = bulk.values[index] || '';
      input.hidden = bulk.sources[index] !== 'custom';
      select.addEventListener('change', () => {
        bulk.sources[index] = select.value;
        input.hidden = select.value !== 'custom';
        if (!input.hidden) input.focus();
        renderBulkIntroPreview();
      });
      input.addEventListener('input', () => {
        if (/[\t\r\n]/.test(input.value)) input.value = input.value.replace(/[\t\r\n]+/g, ' ');
        bulk.values[index] = input.value;
        renderBulkIntroPreview();
      });
      wrapper.append(select, input);
      return wrapper;
    });
    if (!nodes.length) nodes.push(element('p', 'This template has no variables.', 'hint'));
    container.replaceChildren(...nodes);
  }
  function renderBulkIntro() {
    byId('bulk-intro-on').checked = bulk.intro;
    byId('bulk-intro-body').hidden = !bulk.intro;
    if (!bulk.intro) return;
    renderBulkTemplateChoices();
    renderBulkVars();
    renderBulkHeader();
    renderBulkIntroPreview();
  }
  function renderBulkTemplateChoices() {
    const select = byId('bulk-template');
    const sendable = (bulk.templates || []).filter((item) => item.sendable);
    const blank = element('option', bulk.templateLoading ? 'Loading templates…' : sendable.length ? 'Choose a template' : 'No templates available');
    blank.value = '';
    const options = [blank];
    sendable.forEach((item, index) => {
      const option = element('option', item.name + ' · ' + item.language + (templateNeedsHeader(item) ? ' · ' + item.headerFormat.toLowerCase() + ' header' : ''));
      option.value = String(index);
      options.push(option);
    });
    select.replaceChildren(...options);
    const current = bulk.template ? sendable.findIndex((item) => sameTemplate(item, bulk.template)) : -1;
    select.value = current >= 0 ? String(current) : '';
  }
  async function loadBulkTemplates() {
    if (bulk.templateLoading) return;
    if (templateState.templates && Date.now() - templateState.loadedAt < 300000) { bulk.templates = templateState.templates; renderBulkIntro(); return; }
    bulk.templateLoading = true;
    message('bulk-template-error', '');
    byId('bulk-template-reload').hidden = true;
    message('bulk-template-status', 'Loading templates…');
    renderBulkTemplateChoices();
    try {
      const data = await api('/whatsapp/templates');
      if (!data || !Array.isArray(data.items)) throw new Error('The server returned unreadable templates. Please try again.');
      templateState.templates = data.items.map(readTemplate).filter(Boolean);
      templateState.loadedAt = Date.now();
      bulk.templates = templateState.templates;
    } catch (error) {
      message('bulk-template-error', error.status === 503 && error.code === 'WHATSAPP_NOT_CONFIGURED' ? 'WhatsApp templates are unavailable because WhatsApp is not configured.' : errorMessage(error));
      byId('bulk-template-reload').hidden = false;
    } finally {
      bulk.templateLoading = false;
      message('bulk-template-status', '');
      if (bulkDialog.open) renderBulkIntro();
    }
  }
  byId('bulk-template-reload').addEventListener('click', () => { templateState.templates = null; loadBulkTemplates(); });
  byId('bulk-intro-on').addEventListener('change', (event) => {
    bulk.intro = event.target.checked;
    renderBulkIntro();
    if (bulk.intro && !bulk.templates) loadBulkTemplates();
  });
  byId('bulk-template').addEventListener('change', (event) => {
    const sendable = (bulk.templates || []).filter((item) => item.sendable);
    selectBulkTemplate(event.target.value === '' ? null : sendable[Number(event.target.value)] || null);
    renderBulkVars();
    renderBulkHeader();
    renderBulkIntroPreview();
  });
  // Returns a message for the first thing wrong with the intro settings, else an empty string.
  function bulkIntroProblem() {
    if (!bulk.intro) return '';
    const template = bulk.template;
    if (!template) return 'Choose a template, or untick the intro message.';
    if (bulk.headerUploading) return 'Wait for the file to finish uploading.';
    if (bulkHeaderState(template) === 'missing') return 'This template needs a header ' + template.headerFormat.toLowerCase() + '. Choose a file or set a default in Config.';
    for (let index = 0; index < template.variables.length; index++) {
      const source = bulk.sources[index];
      if (bulk.mode === 'none' && bulkHandlerSource(source)) return 'Handler variables need the customers to be assigned. Go back and choose an employee, or pick another source for {{' + template.variables[index].key + '}}.';
      if (source === 'custom' && !String(bulk.values[index] || '').trim()) return 'Enter the fixed text for {{' + template.variables[index].key + '}}.';
    }
    return '';
  }
  function bulkIntroPayload() {
    const template = bulk.template;
    const body = { template: { name: template.name, language: template.language, params: template.variables.map((_, index) => bulk.sources[index] === 'custom' ? { value: String(bulk.values[index]).trim() } : { source: bulk.sources[index] }) } };
    if (bulkHeaderState(template) === 'override') body.template.headerAttachmentId = bulk.header.attachmentId;
    return body;
  }

  // ---- Steps ----
  function updateBulkSteps() {
    const list = bulkStepList();
    for (const item of byId('bulk-steps').children) {
      item.hidden = !list.includes(item.dataset.step);
      if (item.dataset.step === bulk.step) item.setAttribute('aria-current', 'step'); else item.removeAttribute('aria-current');
    }
  }
  function showBulkStep(step) {
    bulk.step = step;
    const list = bulkStepList();
    for (const name of ['data', 'assign', 'intro', 'confirm', 'run']) byId('bulk-step-' + name).hidden = name !== step;
    updateBulkSteps();
    const position = list.indexOf(step);
    const running = step === 'run';
    byId('bulk-back').hidden = running || position <= 0;
    byId('bulk-next').hidden = running;
    byId('bulk-next').textContent = step === 'confirm' ? 'Add ' + bulkReady().length + (bulkReady().length === 1 ? ' customer' : ' customers') : 'Next';
    byId('bulk-cancel').textContent = bulk.finished ? 'Close' : 'Cancel';
    byId('bulk-cancel').hidden = running && !bulk.finished;
    message('bulk-error', '');
    if (step === 'assign') renderBulkAssign();
    if (step === 'intro') { renderBulkIntro(); if (bulk.intro && !bulk.templates) loadBulkTemplates(); }
    if (step === 'confirm') renderBulkConfirm();
    const heading = byId({ data: 'bulk-data-heading', assign: 'bulk-assign-heading', intro: 'bulk-intro-heading', confirm: 'bulk-confirm-heading', run: 'bulk-run-heading' }[step]);
    heading.focus();
  }
  function renderBulkConfirm() {
    const rows = bulk.rows;
    const ready = bulkReady().length;
    const skipped = rows.length - ready;
    const ids = bulkChosenEmployees();
    const facts = [
      ['New customers', ready + ' to add' + (skipped ? ' (' + skipped + ' skipped as invalid or duplicate)' : '') + '. Numbers that already exist are left untouched.'],
      ['Assignment', bulk.mode === 'none' ? 'Unassigned' : bulk.mode === 'one' ? 'All to ' + bulkEmployeeName(ids[0]) : 'Split evenly across ' + ids.map(bulkEmployeeName).join(', ')],
      ['Intro message', bulk.intro && bulk.template ? 'Yes, template ' + bulk.template.name + ' (' + bulk.template.language + '), only to customers added now' : 'No']
    ];
    byId('bulk-confirm-facts').replaceChildren(...facts.map(([label, value]) => fact(label, value)));
  }
  function bulkNext() {
    message('bulk-error', '');
    const list = bulkStepList();
    const step = bulk.step;
    if (step === 'data') {
      reparseBulk();
      if (!bulk.rows.length) { message('bulk-error', 'Paste at least one customer or choose a file.'); return; }
      if (bulk.tooMany) { message('bulk-error', 'There are more than ' + BULK_MAX_ROWS + ' rows. Split the list and add it in parts.'); return; }
      if (!bulkReady().length) { message('bulk-error', 'No row is ready to add. Fix the rows marked in the table.'); return; }
      if (!directoryReady) loadDirectory();
    } else if (step === 'assign') {
      if (bulk.mode === 'one' && !bulk.oneId) { message('bulk-error', 'Choose the employee.'); return; }
      if (bulk.mode === 'split' && !bulkChosenEmployees().length) { message('bulk-error', 'Choose at least one employee.'); return; }
      applyBulkAssignment();
    } else if (step === 'intro') {
      const problem = bulkIntroProblem();
      if (problem) { message('bulk-error', problem); return; }
    } else if (step === 'confirm') {
      runBulk();
      return;
    }
    showBulkStep(list[list.indexOf(step) + 1]);
  }
  function bulkBack() {
    const list = bulkStepList();
    const position = list.indexOf(bulk.step);
    if (position > 0) showBulkStep(list[position - 1]);
  }
  byId('bulk-next').addEventListener('click', bulkNext);
  byId('bulk-back').addEventListener('click', bulkBack);
  byId('bulk-cancel').addEventListener('click', () => bulkDialog.close());
  bulkDialog.addEventListener('cancel', (event) => { if (bulk.running) event.preventDefault(); });
  bulkDialog.addEventListener('close', () => {
    const opener = bulk.opener;
    resetBulk();
    byId('bulk-text').value = '';
    byId('bulk-problems-only').checked = false;
    byId('bulk-results').replaceChildren();
    if (opener && opener.isConnected) opener.focus();
  });
  async function openBulk(opener) {
    resetBulk();
    bulk.opener = opener || null;
    byId('bulk-text').value = '';
    byId('bulk-summary').textContent = '';
    byId('bulk-preview').hidden = true;
    byId('bulk-intro-on').checked = false;
    byId('bulk-run-failure').hidden = true;
    byId('bulk-results').hidden = true;
    byId('bulk-download').hidden = true;
    byId('bulk-stop').hidden = true;
    byId('bulk-progress').value = 0;
    byId('bulk-run-status').textContent = '';
    byId('bulk-run-heading').textContent = 'Adding customers';
    showBulkStep('data');
    bulkDialog.showModal();
    byId('bulk-text').focus();
    if (!directoryReady) loadDirectory();
    if (whatsappAvailable()) loadSendState().then(() => { if (bulkDialog.open) updateBulkSteps(); });
  }
  byId('customer-bulk').addEventListener('click', (event) => openBulk(event.currentTarget));

  // ---- Running the batches ----
  function bulkResultFor(row) { return bulk.results[row.number - 1]; }
  function applyBulkBatch(batch, data) {
    batch.forEach((row, position) => {
      const result = data.results[position];
      bulk.results[row.number - 1] = result && typeof result.status === 'string' ? result : { status: 'invalid', reason: 'not_saved' };
    });
  }
  function readBulkResponse(data, size) {
    if (!data || !Array.isArray(data.results) || data.results.length !== size) throw new Error('The server returned an unreadable result. Retry this batch: customers already saved are reported as existing and are not messaged again.');
    return data;
  }
  function waitForBulkDecision() { return new Promise((resolve) => { bulk.decide = resolve; }); }
  async function runBulk() {
    const ready = bulkReady();
    if (bulk.intro) saveBulkMapping();
    bulk.results = bulk.rows.map((row) => row.problem ? { status: row.problem === 'duplicate_phone' ? 'duplicate_in_request' : 'invalid', reason: row.problem } : null);
    bulk.running = true;
    bulk.finished = false;
    bulk.stopRequested = false;
    showBulkStep('run');
    byId('bulk-stop').hidden = false;
    byId('bulk-stop').disabled = false;
    byId('bulk-results').hidden = true;
    byId('bulk-download').hidden = true;
    byId('bulk-run-heading').textContent = 'Adding customers';
    const introBody = bulk.intro && bulk.template ? bulkIntroPayload() : null;
    const batches = [];
    for (let start = 0; start < ready.length; start += BULK_BATCH) batches.push(ready.slice(start, start + BULK_BATCH));
    const progress = byId('bulk-progress');
    progress.max = Math.max(1, ready.length);
    progress.value = 0;
    let finishedRows = 0;
    let aborted = false;
    for (let index = 0; index < batches.length && !aborted; index++) {
      if (bulk.stopRequested) break;
      const batch = batches[index];
      byId('bulk-run-status').textContent = 'Adding customers ' + (finishedRows + 1) + '–' + (finishedRows + batch.length) + ' of ' + ready.length + '…';
      const body = { rows: batch.map((row) => { const item = { name: row.name, phone: row.rawPhone }; if (row.notes) item.notes = row.notes; if (row.employeeId) item.employeeId = row.employeeId; return item; }) };
      if (introBody) body.intro = introBody;
      for (;;) {
        try {
          const data = readBulkResponse(await api('/customers/bulk', { method: 'POST', body: JSON.stringify(body) }), batch.length);
          applyBulkBatch(batch, data);
          break;
        } catch (error) {
          byId('bulk-run-failure-text').textContent = 'Customers ' + (finishedRows + 1) + '–' + (finishedRows + batch.length) + ' could not be added. ' + errorMessage(error);
          byId('bulk-run-failure').hidden = false;
          byId('bulk-retry').focus();
          byId('bulk-stop').hidden = true;
          const retry = await waitForBulkDecision();
          byId('bulk-run-failure').hidden = true;
          byId('bulk-stop').hidden = false;
          if (!retry) { aborted = true; break; }
        }
      }
      if (aborted) break;
      finishedRows += batch.length;
      progress.value = finishedRows;
    }
    bulk.running = false;
    bulk.finished = true;
    bulk.results = bulk.results.map((result) => result || { status: 'not_sent', reason: '' });
    byId('bulk-stop').hidden = true;
    byId('bulk-run-heading').textContent = aborted || bulk.stopRequested ? 'Stopped' : 'Done';
    renderBulkResults(aborted || bulk.stopRequested);
    byId('bulk-cancel').textContent = 'Close';
    byId('bulk-cancel').hidden = false;
    byId('bulk-download').hidden = false;
    customersList.load(true);
    refreshUnread();
    byId('bulk-run-heading').focus();
  }
  byId('bulk-retry').addEventListener('click', () => { if (bulk.decide) { const decide = bulk.decide; bulk.decide = null; decide(true); } });
  byId('bulk-give-up').addEventListener('click', () => { if (bulk.decide) { const decide = bulk.decide; bulk.decide = null; decide(false); } });
  byId('bulk-stop').addEventListener('click', () => {
    bulk.stopRequested = true;
    byId('bulk-stop').disabled = true;
    byId('bulk-run-status').textContent = 'Stopping after this batch…';
  });
  function renderBulkResults(stopped) {
    const counts = { created: 0, exists: 0, invalid: 0, duplicate_in_request: 0, not_sent: 0 };
    const intro = { sent: 0, failed: 0, skipped: 0 };
    for (const result of bulk.results) {
      counts[result.status] = (counts[result.status] || 0) + 1;
      if (result.intro && intro[result.intro.status] !== undefined) intro[result.intro.status]++;
    }
    let summary = 'Added ' + counts.created + ' · already existed ' + counts.exists + ' · invalid ' + counts.invalid + ' · duplicates ' + counts.duplicate_in_request;
    if (counts.not_sent) summary += ' · not sent ' + counts.not_sent;
    if (bulk.intro) summary += '. Intro messages: ' + intro.sent + ' sent, ' + intro.failed + ' failed, ' + intro.skipped + ' skipped';
    byId('bulk-run-status').textContent = summary + '.' + (stopped ? ' Customers already added stay added.' : '');
    const rows = bulk.rows.map((row, index) => {
      const result = bulk.results[index];
      const reason = bulkReasonText(result.reason);
      const good = result.status === 'created';
      const cells = [
        { text: String(row.number) }, { text: row.name || '(missing)' }, { text: row.phone || row.rawPhone },
        { text: BULK_STATUS_TEXT[result.status] || result.status, className: good ? 'bulk-good' : result.status === 'invalid' || result.status === 'not_sent' ? 'bulk-bad' : '' },
        { text: result.status === 'created' && row.employeeId ? (result.assigned ? bulkEmployeeName(row.employeeId) : 'Not assigned') : '' }
      ];
      if (bulk.intro) {
        const state = result.intro;
        cells.push({ text: state ? (state.status === 'sent' ? 'Sent' : state.status === 'skipped' ? 'Skipped' : 'Failed') : '', className: state && state.status === 'failed' ? 'bulk-bad' : state && state.status === 'sent' ? 'bulk-good' : '' });
      }
      cells.push({ text: [reason, bulkIntroReason(result)].filter(Boolean).join(' · ') });
      return cells;
    });
    const headings = ['#', 'Name', 'Phone', 'Result', 'Assigned'].concat(bulk.intro ? ['Intro'] : [], ['Details']);
    byId('bulk-results').replaceChildren(bulkTable(headings, rows));
    byId('bulk-results').hidden = false;
  }
  function bulkIntroReason(result) { return result.intro && result.intro.reason ? bulkReasonText(result.intro.reason) : ''; }
  function bulkCsvCell(value, guard) {
    let text = String(value === undefined || value === null ? '' : value);
    if (guard && /^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }
  function downloadBulkResults() {
    const lines = [['row', 'name', 'phone', 'result', 'assigned_to', 'intro', 'details', 'customer_id'].map((heading) => bulkCsvCell(heading)).join(',')];
    bulk.rows.forEach((row, index) => {
      const result = bulk.results[index] || { status: 'not_sent' };
      const details = [bulkReasonText(result.reason), bulkIntroReason(result)].filter(Boolean).join(' · ');
      lines.push([
        bulkCsvCell(row.number), bulkCsvCell(row.name, true), bulkCsvCell(row.phone || row.rawPhone, false), bulkCsvCell(BULK_STATUS_TEXT[result.status] || result.status),
        bulkCsvCell(result.status === 'created' && row.employeeId && result.assigned ? bulkEmployeeName(row.employeeId) : '', true),
        bulkCsvCell(result.intro ? result.intro.status : ''), bulkCsvCell(details, true), bulkCsvCell(result.customerId || '')
      ].join(','));
    });
    const link = document.createElement('a');
    link.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent('\ufeff' + lines.join('\r\n') + '\r\n');
    link.download = 'linekeep-bulk-add-results.csv';
    document.body.append(link);
    link.click();
    link.remove();
  }
  byId('bulk-download').addEventListener('click', downloadBulkResults);

  // ---- Chat list (left pane) ----
  const chatLayout = byId('chat-layout');
  byId('whatsapp-refresh').append(waIcon('refresh'));
  function renderChat(chat) {
    if (!chat || !chat.customer || typeof chat.customer.id !== 'string' || typeof chat.customer.name !== 'string' || typeof chat.customer.phone !== 'string' ||
        !Array.isArray(chat.employees) || !chat.lastMessage || !['in', 'out'].includes(chat.lastMessage.direction)) {
      throw new Error('A WhatsApp chat could not be read. Please refresh.');
    }
    const last = chat.lastMessage;
    const item = element('button', undefined, 'wa-chat');
    item.type = 'button';
    item.dataset.customerId = chat.customer.id;
    item.dataset.phone = chat.customer.phone;
    item.setAttribute('aria-current', String(Boolean(selectedChat) && selectedChat.id === chat.customer.id));
    const unread = Number.isInteger(chat.unreadCount) && chat.unreadCount > 0 ? chat.unreadCount : 0;
    if (unread) item.classList.add('wa-unread');
    const top = element('span', undefined, 'wa-chat-top');
    top.append(element('strong', chat.customer.name, 'wa-chat-name'), element('span', waListTime(last.sentAt), 'wa-chat-time'));
    const typeLabel = messageTypeLabel(last.messageType);
    const preview = element('span', undefined, 'wa-chat-preview');
    if (last.direction === 'out') {
      const mark = waStatusMark(last.status);
      if (mark) preview.append(mark);
    }
    const mediaLabel = Object.hasOwn(WA_MEDIA_PREVIEW, last.messageType) ? WA_MEDIA_PREVIEW[last.messageType] : '';
    const caption = typeof last.text === 'string' && last.text && !/^\[[^\]]*\]$/.test(last.text) ? last.text : '';
    preview.append(element('span', mediaLabel ? (caption ? mediaLabel + ' · ' + caption : mediaLabel) : last.text || (typeLabel ? '[' + typeLabel + ']' : 'No text'), 'wa-chat-snippet'));
    if (unread) {
      const badge = element('span', unreadLabel(unread), 'wa-unread-badge');
      badge.setAttribute('role', 'img');
      badge.setAttribute('aria-label', unread + ' unread ' + (unread === 1 ? 'message' : 'messages'));
      preview.append(badge);
    }
    const body = element('span', undefined, 'wa-chat-body');
    body.append(top, preview, element('span', chat.employees.length ? handlerNames(chat.employees) : 'Unassigned', 'wa-chat-sub'));
    item.append(waAvatar(chat.customer.name, chat.customer.id), body);
    item.addEventListener('click', () => openChat(chat, item));
    return item;
  }
  const chatList = cursorList({
    listId: 'whatsapp-list', moreId: 'whatsapp-more', statusId: 'whatsapp-status', errorId: 'whatsapp-error', noun: ['chat', 'chats'],
    request: () => {
      const params = new URLSearchParams();
      const q = String(new FormData(whatsappForm).get('q') || '').trim();
      if (q) params.set('q', q);
      if (byId('whatsapp-employee').value) params.set('employeeId', byId('whatsapp-employee').value);
      return { path: '/whatsapp/chats', params };
    },
    render: renderChat,
    nodeKey: (node) => node.dataset.customerId || '',
    onLoaded: refreshUnread,
    empty: (filtered) => emptyState('No chats found', filtered ? 'Try a different search or clear the employee filter. Customers without messages are not listed.' : 'Chats appear here once WhatsApp history has been stored for a customer.')
  });
  const chatConversation = createConversation(byId('chat-conversation'), {
    onBack: () => {
      chatLayout.dataset.view = 'list';
      const current = selectedChat ? byId('whatsapp-list').querySelector('[data-customer-id="' + CSS.escape(selectedChat.id) + '"]') : null;
      (current || byId('whatsapp-heading')).focus();
    },
    onOpenCustomer: (opener) => { if (selectedChat) openDrawer(selectedChat, opener); },
    onSent: () => chatList.load(true),
    onHandlersChanged: () => chatList.load(true),
    isDisplayed: () => activeTab === 'whatsapp' && Boolean(selectedChat) && !byId('chat-conversation').hidden && (!window.matchMedia('(max-width: 720px)').matches || chatLayout.dataset.view === 'thread')
  });
  function loadSendState() {
    return api('/whatsapp/status').then((data) => { waSendState = data && data.canSend === true ? 'yes' : 'no'; }, () => { waSendState = 'no'; }).then(() => { for (const conversation of waConversations) conversation.controls(); });
  }
  function openChat(chat, item) {
    selectedChat = chat.customer;
    for (const node of byId('whatsapp-list').children) node.setAttribute('aria-current', String(node === item));
    chatLayout.dataset.view = 'thread';
    byId('chat-thread-empty').hidden = true;
    byId('chat-conversation').hidden = false;
    chatConversation.open(chat.customer);
    chatConversation.setHandlers(chat.employees);
    if (window.matchMedia('(max-width: 720px)').matches) chatConversation.focusHeading();
  }
  whatsappForm.addEventListener('submit', (event) => { event.preventDefault(); clearTimeout(chatSearchTimer); chatList.load(true); });
  whatsappForm.addEventListener('input', (event) => {
    if (event.target.type !== 'search') return;
    clearTimeout(chatSearchTimer);
    chatSearchTimer = setTimeout(() => chatList.load(true), 350);
  });
  byId('whatsapp-list').addEventListener('scroll', () => {
    const node = byId('whatsapp-list');
    if (node.scrollHeight - node.scrollTop - node.clientHeight < 200) chatList.load(false);
  }, { passive: true });
  byId('whatsapp-employee').addEventListener('change', () => chatList.load(true));
  byId('whatsapp-refresh').addEventListener('click', () => {
    chatList.load(true);
    if (selectedChat) chatConversation.refresh();
  });

  // ---- Customer drawer: one right-hand panel with a customer mini view and a WhatsApp mini chat ----
  // Customer-supplied strings are rendered with textContent only. The drawer is non-modal: Esc, the close button and the backdrop close it.
  const drawerEl = byId('drawer');
  const drawerBackdrop = byId('drawer-backdrop');
  const drawerTitle = byId('drawer-title');
  const drawerState = { open: false, id: null, name: '', customer: null, mode: 'customer', opener: null, version: 0, controller: null, error: '', calls: null, callsError: '', notesOpen: false, chatId: null };
  const drawerConversation = createConversation(byId('drawer-conversation'), {
    embedded: true,
    onSent: () => { if (chatsLoaded) chatList.load(true); refreshDrawerCustomer(); },
    isDisplayed: () => drawerState.open && drawerState.mode === 'chat'
  });
  byId('drawer-back').append(waIcon('back'));
  byId('drawer-close').append(waIcon('close'));

  function renderDrawerHeader() {
    const chat = drawerState.mode === 'chat';
    const name = drawerState.customer ? drawerState.customer.name : drawerState.name || 'Customer';
    drawerTitle.textContent = chat ? name : 'Customer';
    drawerEl.setAttribute('aria-label', (chat ? 'WhatsApp chat with ' : 'Customer ') + name);
    byId('drawer-chat-phone').textContent = drawerState.customer ? drawerState.customer.phone : '';
  }
  function renderDrawerCalls() {
    const list = byId('drawer-calls');
    const retry = byId('drawer-calls-retry');
    list.replaceChildren();
    retry.hidden = !drawerState.callsError;
    if (drawerState.callsError) { message('drawer-calls-status', 'Could not load calls. ' + drawerState.callsError); return; }
    if (drawerState.calls === null) { message('drawer-calls-status', 'Loading calls…'); return; }
    if (!drawerState.calls.length) { message('drawer-calls-status', 'No calls match this phone number yet.'); return; }
    message('drawer-calls-status', '');
    for (const call of drawerState.calls) {
      const isCall = call && call.kind === 'call';
      const item = element('li', undefined, 'drawer-call');
      const seconds = isCall ? call.durationSeconds : call && Array.isArray(call.recordings) && call.recordings[0] ? call.recordings[0].durationSeconds : undefined;
      item.append(
        element('span', dateText(call && (call.startedAt || call.createdAt)), 'drawer-call-time'),
        element('span', isCall && Object.hasOwn(callTypeNames, call.callType) ? callTypeNames[call.callType] : 'Recording', 'badge'),
        element('span', durationText(seconds), 'drawer-call-duration'));
      list.append(item);
    }
  }
  function renderDrawerCustomer() {
    const customer = drawerState.customer;
    message('drawer-customer-status', customer || drawerState.error ? '' : 'Loading customer…');
    message('drawer-customer-error-text', drawerState.error);
    byId('drawer-customer-error').hidden = !drawerState.error;
    byId('drawer-customer-content').hidden = !customer;
    if (!customer) return;
    byId('drawer-customer-name').textContent = customer.name;
    const phone = byId('drawer-phone');
    const dial = customer.phone.replace(/[^0-9+]/g, '');
    phone.textContent = customer.phone;
    if (dial) phone.href = 'tel:' + dial;
    else phone.removeAttribute('href');
    const email = fact('Email', customer.email || 'Not set');
    if (customer.email && /^[^\s@]+@[^\s@]+$/.test(customer.email)) {
      const link = element('a', customer.email);
      link.href = 'mailto:' + customer.email;
      email.querySelector('dd').replaceChildren(link);
    }
    const total = Number.isInteger(customer.messageCount) ? customer.messageCount : 0;
    byId('drawer-facts').replaceChildren(
      email,
      fact('State / district', [customer.state, customer.district].filter(Boolean).join(' / ') || 'Not set'),
      fact('Country', customer.country || 'Not set'),
      fact('Handled by', customer.employees.length ? handlerNames(customer.employees) : 'Unassigned'),
      fact('Source', (customer.source || 'Not set') + (customer.createdBy && customer.createdBy.name ? ' · added by ' + customer.createdBy.name : '')),
      fact('WhatsApp messages', total),
      fact('Last message', customer.lastMessageAt ? dateText(customer.lastMessageAt) : 'None'),
      fact('Last call', customer.lastCallAt ? dateText(customer.lastCallAt) : 'None'));
    const notes = byId('drawer-notes-text');
    const toggle = byId('drawer-notes-toggle');
    notes.textContent = customer.notes || 'None';
    notes.dataset.expanded = String(drawerState.notesOpen);
    toggle.textContent = drawerState.notesOpen ? 'Show less' : 'Show more';
    toggle.setAttribute('aria-expanded', String(drawerState.notesOpen));
    toggle.hidden = !drawerState.notesOpen;
    if (!drawerState.notesOpen && customer.notes) {
      requestAnimationFrame(() => { toggle.hidden = drawerState.notesOpen ? false : notes.scrollHeight <= notes.clientHeight + 1; });
    }
    renderDrawerCalls();
  }
  function startDrawerChat() {
    if (drawerState.chatId === drawerState.id) { drawerConversation.refresh(); return; }
    const customer = drawerState.customer || { id: drawerState.id, name: drawerState.name || 'Customer', phone: '' };
    drawerState.chatId = drawerState.id;
    drawerConversation.open(customer, customer.phone);
  }
  function setDrawerMode(mode) {
    drawerState.mode = mode;
    drawerEl.dataset.mode = mode;
    byId('drawer-customer').hidden = mode !== 'customer';
    byId('drawer-chat').hidden = mode !== 'chat';
    byId('drawer-back').hidden = mode !== 'chat';
    renderDrawerHeader();
    if (mode === 'chat') startDrawerChat();
    else renderDrawerCustomer();
  }
  async function loadDrawerCustomer() {
    const id = drawerState.id;
    const version = ++drawerState.version;
    if (drawerState.controller) drawerState.controller.abort();
    const controller = new AbortController();
    drawerState.controller = controller;
    drawerState.error = '';
    drawerState.callsError = '';
    renderDrawerCustomer();
    const base = '/customers/' + encodeURIComponent(id);
    const [customerResult, callsResult] = await Promise.allSettled([
      api(base, { signal: controller.signal }),
      api(base + '/calls?' + new URLSearchParams({ limit: '3' }), { signal: controller.signal })
    ]);
    if (version !== drawerState.version) return;
    if (customerResult.status === 'fulfilled') {
      try {
        drawerState.customer = readCustomer(customerResult.value && customerResult.value.customer);
        drawerState.chatId = null;
      } catch (error) { drawerState.error = errorMessage(error); }
    } else drawerState.error = errorMessage(customerResult.reason);
    if (callsResult.status === 'fulfilled') {
      try { drawerState.calls = readPage(callsResult.value).items.slice(0, 3); }
      catch (error) { drawerState.callsError = errorMessage(error); }
    } else drawerState.callsError = errorMessage(callsResult.reason);
    renderDrawerHeader();
    renderDrawerCustomer();
  }
  function applyDrawerCustomer(customer) {
    drawerState.customer = customer;
    drawerState.chatId = null;
    renderDrawerHeader();
    renderDrawerCustomer();
  }
  async function refreshDrawerCustomer() {
    if (!drawerState.open) return;
    const id = drawerState.id;
    try {
      const data = await api('/customers/' + encodeURIComponent(id));
      if (drawerState.open && drawerState.id === id) {
        const keepChat = drawerState.chatId;
        applyCustomerUpdate(readCustomer(data && data.customer));
        drawerState.chatId = keepChat;
      }
    } catch { /* The messages were sent; the summary refreshes the next time the drawer opens. */ }
  }
  // target: a customer object or any {id, name}. Opening for another customer replaces the content; reopening refetches.
  function openDrawer(target, opener, mode = 'customer') {
    if (!target || typeof target.id !== 'string') return;
    const wasOpen = drawerState.open;
    if (opener) drawerState.opener = opener;
    else if (!wasOpen) drawerState.opener = null;
    const full = Array.isArray(target.employees) ? target : null;
    if (!(wasOpen && drawerState.id === target.id)) {
      drawerConversation.close();
      drawerState.id = target.id;
      drawerState.name = typeof target.name === 'string' ? target.name : '';
      drawerState.customer = full;
      drawerState.calls = null;
      drawerState.notesOpen = false;
      drawerState.chatId = null;
    } else if (full) {
      drawerState.customer = full;
    }
    drawerState.open = true;
    drawerEl.inert = false;
    drawerEl.dataset.open = 'true';
    drawerBackdrop.hidden = false;
    setDrawerMode(mode);
    loadDrawerCustomer();
    voiceDrawerOpen();
    drawerTitle.focus();
  }
  function closeDrawer(restoreFocus = true) {
    if (!drawerState.open) return;
    const opener = drawerState.opener;
    const id = drawerState.id;
    drawerState.open = false;
    drawerState.opener = null;
    drawerState.version++;
    if (drawerState.controller) drawerState.controller.abort();
    drawerState.controller = null;
    drawerConversation.close();
    drawerAi.cancel();
    drawerState.chatId = null;
    drawerEl.dataset.open = 'false';
    drawerEl.inert = true;
    drawerBackdrop.hidden = true;
    if (!restoreFocus) return;
    if (opener && opener.isConnected && !opener.closest('[hidden]')) { opener.focus(); return; }
    const row = id ? customersListNode.querySelector('[data-customer-id="' + CSS.escape(id) + '"] .customer-open') : null;
    if (row && row.offsetParent) { row.focus(); return; }
    byId('main').focus();
  }
  function drawerOpenDetail() {
    const customer = drawerState.customer;
    const id = drawerState.id;
    closeDrawer(false);
    if (customer) showCustomerDetail(customer);
    else openCustomerById(id);
  }
  byId('drawer-close').addEventListener('click', () => closeDrawer());
  drawerBackdrop.addEventListener('click', () => closeDrawer());
  byId('drawer-back').addEventListener('click', () => {
    setDrawerMode('customer');
    const target = byId('drawer-open-chat');
    (target.offsetParent ? target : drawerTitle).focus();
  });
  byId('drawer-open-chat').addEventListener('click', () => { setDrawerMode('chat'); drawerTitle.focus(); });
  byId('drawer-open-detail').addEventListener('click', drawerOpenDetail);
  byId('drawer-chat-detail').addEventListener('click', drawerOpenDetail);
  byId('drawer-edit').addEventListener('click', (event) => { if (drawerState.customer) openCustomerDialog(drawerState.customer, event.currentTarget); });
  byId('drawer-retry').addEventListener('click', loadDrawerCustomer);
  byId('drawer-calls-retry').addEventListener('click', loadDrawerCustomer);
  byId('drawer-notes-toggle').addEventListener('click', () => {
    drawerState.notesOpen = !drawerState.notesOpen;
    byId('drawer-notes-text').dataset.expanded = String(drawerState.notesOpen);
    byId('drawer-notes-toggle').textContent = drawerState.notesOpen ? 'Show less' : 'Show more';
    byId('drawer-notes-toggle').setAttribute('aria-expanded', String(drawerState.notesOpen));
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !drawerState.open || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    closeDrawer();
  });
  // ---- Call analytics (aggregates only; every server string is rendered as text) ----
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const analyticsTypes = ['incoming', 'outgoing', 'missed', 'rejected', 'blocked', 'voicemail', 'answered_externally', 'unknown'];
  const analyticsSegmentNames = { ...callTypeNames, other: 'Other' };
  const userSegments = ['incoming', 'outgoing', 'missed', 'rejected', 'other'];
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const weekdayShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
  const metricKeys = ['total', 'connected', 'notConnected', 'uniqueContacts', 'talkSeconds', 'avgConnectedSeconds', 'incoming', 'incomingSeconds', 'outgoing', 'outgoingSeconds', 'missed', 'rejected', 'other', 'withRecording'];
  const chartNames = ['users', 'types', 'days', 'talk', 'heat', 'rate', 'length'];
  const timeSteps = [30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600, 43200, 86400, 172800, 432000, 864000, 1728000, 4320000];
  const IST_OFFSET_MS = 330 * 60000;
  const DAY_MS = 86400000;
  let analyticsState = null;
  let analyticsData = null;
  let analyticsVersion = 0;
  let analyticsController;
  let analyticsLoading = false;
  let analyticsWidthKey = '';
  let analyticsResizeTimer;
  let analyticsAnimTimer;
  let analyticsSort = { key: 'total', dir: 'desc' };

  function wholeNumber(value) { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0; }
  function fmtCount(value) { return wholeNumber(value).toLocaleString(); }
  function r1(value) { return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0; }
  function pad2(value) { return String(value).padStart(2, '0'); }
  function talkText(seconds) {
    const total = wholeNumber(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours) return hours + 'h ' + minutes + 'm ' + secs + 's';
    if (minutes) return minutes + 'm ' + secs + 's';
    return secs + 's';
  }
  function axisTime(seconds) {
    const total = wholeNumber(seconds);
    if (!total) return '0';
    if (total < 60) return total + 's';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (hours && minutes) return hours + 'h ' + minutes + 'm';
    return hours ? hours + 'h' : minutes + 'm';
  }
  function percentText(part, whole) { return whole > 0 ? Math.round(part / whole * 1000) / 10 + '%' : '0%'; }
  function rateOf(part, whole) { return whole > 0 ? part / whole * 100 : null; }
  function rateText(rate) { return rate === null ? '–' : r1(rate) + '%'; }

  // Dates are plain YYYY-MM-DD strings; arithmetic happens on UTC midnights so the browser timezone never matters.
  function parseDay(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof value === 'string' ? value : '');
    if (!match) return NaN;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const ms = Date.UTC(year, month - 1, day);
    const check = new Date(ms);
    return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day ? ms : NaN;
  }
  function dayString(ms) { return new Date(ms).toISOString().slice(0, 10); }
  function shiftDay(value, days) { return dayString(parseDay(value) + days * DAY_MS); }
  function daysBetween(from, to) { return Math.round((parseDay(to) - parseDay(from)) / DAY_MS) + 1; }
  function istToday() { return new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10); }
  function dayParts(value) {
    const date = new Date(parseDay(value));
    return { day: date.getUTCDate(), month: monthNames[date.getUTCMonth()], year: date.getUTCFullYear(), weekday: date.getUTCDay() };
  }
  function dayFull(value) {
    const parts = dayParts(value);
    return weekdayShort[parts.weekday] + ' ' + parts.day + ' ' + parts.month + ' ' + parts.year;
  }
  function dayLabel(value, withWeekday) {
    const parts = dayParts(value);
    return withWeekday ? weekdayShort[parts.weekday] + ' ' + parts.day : parts.day + ' ' + parts.month;
  }
  function rangeText(from, to) {
    const a = dayParts(from);
    const b = dayParts(to);
    if (from === to) return b.day + ' ' + b.month + ' ' + b.year;
    if (a.year !== b.year) return a.day + ' ' + a.month + ' ' + a.year + ' to ' + b.day + ' ' + b.month + ' ' + b.year;
    if (a.month !== b.month) return a.day + ' ' + a.month + ' to ' + b.day + ' ' + b.month + ' ' + b.year;
    return a.day + ' to ' + b.day + ' ' + b.month + ' ' + b.year;
  }
  function setAnalyticsTitle(from, to) {
    byId('analytics-title').textContent = rangeText(from, to) + ' · Total days: ' + daysBetween(from, to);
  }

  // Filter state lives in the hash query: #analytics?from=..&to=..&employeeIds=a,b&callTypes=incoming
  function defaultAnalyticsState() {
    const to = istToday();
    return { from: shiftDay(to, -6), to, employeeIds: [], callTypes: [] };
  }
  function parseAnalyticsHash() {
    const state = defaultAnalyticsState();
    const mark = location.hash.indexOf('?');
    const params = new URLSearchParams(mark >= 0 ? location.hash.slice(mark + 1) : '');
    const from = params.get('from');
    const to = params.get('to');
    const fromOk = !Number.isNaN(parseDay(from));
    const toOk = !Number.isNaN(parseDay(to));
    let nextFrom = state.from;
    let nextTo = state.to;
    if (fromOk && toOk) { nextFrom = from; nextTo = to; }
    else if (fromOk) { nextFrom = from; nextTo = shiftDay(from, 6); }
    else if (toOk) { nextTo = to; nextFrom = shiftDay(to, -6); }
    if (nextFrom <= nextTo && daysBetween(nextFrom, nextTo) <= 366) { state.from = nextFrom; state.to = nextTo; }
    const ids = [];
    for (const id of (params.get('employeeIds') || '').split(',')) {
      if (id && id.length <= 256 && !ids.includes(id) && ids.length < 50) ids.push(id);
    }
    state.employeeIds = ids;
    const types = (params.get('callTypes') || '').split(',');
    state.callTypes = analyticsTypes.filter((type) => types.includes(type));
    return state;
  }
  function analyticsParams(state) {
    const params = new URLSearchParams({ from: state.from, to: state.to });
    if (state.employeeIds.length) params.set('employeeIds', state.employeeIds.join(','));
    if (state.callTypes.length) params.set('callTypes', state.callTypes.join(','));
    return params;
  }
  function writeAnalyticsHash() {
    const next = '#analytics?' + analyticsParams(analyticsState).toString().replaceAll('%2C', ',');
    if (location.hash !== next) history.replaceState(null, '', location.pathname + location.search + next);
  }
  function sameAnalyticsState(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

  // Response validation: structure is checked, every number is clamped to a non-negative integer.
  function badAnalytics() { return new Error('The server returned unreadable analytics. Please refresh.'); }
  function readMetrics(raw) {
    if (!raw || typeof raw !== 'object') throw badAnalytics();
    const metrics = {};
    for (const key of metricKeys) metrics[key] = wholeNumber(raw[key]);
    return metrics;
  }
  function readAnalytics(raw) {
    if (!raw || typeof raw !== 'object' || !raw.range || !Array.isArray(raw.employees) || !Array.isArray(raw.byType) || !Array.isArray(raw.byDay) ||
        !Array.isArray(raw.byHourWeekday) || !Array.isArray(raw.durationBuckets)) throw badAnalytics();
    const range = raw.range;
    for (const key of ['from', 'to', 'previousFrom', 'previousTo']) if (Number.isNaN(parseDay(range[key]))) throw badAnalytics();
    const data = {
      range: { from: range.from, to: range.to, previousFrom: range.previousFrom, previousTo: range.previousTo, days: wholeNumber(range.days) || daysBetween(range.from, range.to) },
      totals: readMetrics(raw.totals),
      previous: readMetrics(raw.previous),
      employees: [],
      byType: [],
      byDay: [],
      cells: new Array(168).fill(0),
      buckets: []
    };
    for (const item of raw.employees) {
      if (!item || typeof item.id !== 'string' || typeof item.name !== 'string') throw badAnalytics();
      data.employees.push({ id: item.id, name: item.name, ...readMetrics(item) });
    }
    const typeRows = new Map();
    for (const item of raw.byType) if (item && analyticsTypes.includes(item.type)) typeRows.set(item.type, item);
    data.byType = analyticsTypes.map((type) => ({ type, count: wholeNumber(typeRows.get(type)?.count), seconds: wholeNumber(typeRows.get(type)?.seconds) }));
    for (const item of raw.byDay) {
      if (!item || Number.isNaN(parseDay(item.date)) || !item.types || typeof item.types !== 'object') throw badAnalytics();
      const types = {};
      for (const type of analyticsTypes) types[type] = { count: wholeNumber(item.types[type]?.count), seconds: wholeNumber(item.types[type]?.seconds) };
      data.byDay.push({ date: item.date, total: wholeNumber(item.total), connected: wholeNumber(item.connected), talkSeconds: wholeNumber(item.talkSeconds), types });
    }
    for (const item of raw.byHourWeekday) {
      if (item && Number.isInteger(item.weekday) && item.weekday >= 0 && item.weekday <= 6 && Number.isInteger(item.hour) && item.hour >= 0 && item.hour <= 23) {
        data.cells[item.weekday * 24 + item.hour] = wholeNumber(item.count);
      }
    }
    for (const item of raw.durationBuckets) {
      if (!item || typeof item.label !== 'string') throw badAnalytics();
      data.buckets.push({ key: String(item.key), label: item.label.slice(0, 24), count: wholeNumber(item.count) });
    }
    return data;
  }

  // ---- SVG helpers ----
  function svgEl(tag, attrs, parent) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const key of Object.keys(attrs || {})) node.setAttribute(key, String(attrs[key]));
    if (parent) parent.append(node);
    return node;
  }
  function svgTitle(node, text) {
    const title = document.createElementNS(SVG_NS, 'title');
    title.textContent = text;
    node.prepend(title);
  }
  function svgText(parent, x, y, text, className, anchor, full) {
    const node = svgEl('text', { x: r1(x), y: r1(y), class: 'ch-text' + (className ? ' ' + className : ''), 'text-anchor': anchor || 'start' }, parent);
    node.textContent = text;
    if (full && full !== text) svgTitle(node, full);
    return node;
  }
  function fitText(text, pixels) {
    const max = Math.max(2, Math.floor(pixels / 6.2));
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
  }
  function hostWidth(host) { return Math.max(240, Math.floor(host.clientWidth)); }
  function newChart(host, width, height) {
    host.replaceChildren();
    const svg = svgEl('svg', { class: 'chart-svg', width, height, viewBox: '0 0 ' + width + ' ' + height, role: 'img', focusable: 'false' });
    host.append(svg);
    return svg;
  }
  function finishChart(name, svg, title, summary) {
    if (svg) svg.setAttribute('aria-label', title + '. ' + summary);
    byId('analytics-summary-' + name).textContent = summary;
  }
  function chartMessage(name, text) {
    byId('analytics-chart-' + name).replaceChildren(element('p', text, 'chart-empty'));
    byId('analytics-summary-' + name).textContent = '';
  }
  function swatch(type) {
    const svg = svgEl('svg', { width: 12, height: 12, viewBox: '0 0 12 12', class: 'sw t-' + type, 'aria-hidden': 'true', focusable: 'false' });
    svgEl('rect', { x: 0.5, y: 0.5, width: 11, height: 11, rx: 2, class: 'seg' }, svg);
    if (type !== 'incoming') svgEl('rect', { x: 0.5, y: 0.5, width: 11, height: 11, rx: 2, fill: 'url(#pat-' + type + ')' }, svg);
    return svg;
  }
  function buildLegend(name, items) {
    const host = byId('analytics-legend-' + name);
    host.replaceChildren();
    for (const item of items) {
      const entry = element('span', undefined, 'legend-item');
      if (item.line) {
        const icon = svgEl('svg', { width: 18, height: 12, viewBox: '0 0 18 12', 'aria-hidden': 'true', focusable: 'false' });
        svgEl('path', { d: 'M1 6H17', class: 'rate-line' }, icon);
        svgEl('circle', { cx: 9, cy: 6, r: 3, class: 'rate-dot' }, icon);
        entry.append(icon);
      } else {
        entry.append(swatch(item.type));
      }
      entry.append(item.label);
      host.append(entry);
    }
  }
  function segment(parent, type, x, y, w, h, tip, grow) {
    if (!(w > 0) || !(h > 0)) return null;
    const group = svgEl('g', grow ? { class: grow } : {}, parent);
    svgTitle(group, tip);
    const box = { x: r1(x), y: r1(y), width: r1(w), height: r1(h) };
    svgEl('rect', { ...box, class: 'seg t-' + type }, group);
    if (type !== 'incoming' && w >= 7 && h >= 7) svgEl('rect', { ...box, fill: 'url(#pat-' + type + ')', 'pointer-events': 'none' }, group);
    return group;
  }
  function niceCountScale(max) {
    if (max <= 4) return { step: 1, top: Math.max(1, max) };
    const raw = max / 4;
    const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / magnitude;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * magnitude;
    return { step, top: Math.ceil(max / step) * step };
  }
  function niceTimeScale(max) {
    const raw = max / 4;
    const step = timeSteps.find((candidate) => candidate >= raw) || timeSteps[timeSteps.length - 1];
    return { step, top: Math.max(step, Math.ceil(max / step) * step) };
  }
  function drawYAxis(svg, left, top, plotW, plotH, scale, format) {
    for (let value = 0; value <= scale.top + 1e-9; value += scale.step) {
      const y = top + plotH - (value / scale.top) * plotH;
      svgEl('line', { x1: left, x2: left + plotW, y1: r1(y), y2: r1(y), class: value === 0 ? 'ch-axis' : 'ch-grid' }, svg);
      svgText(svg, left - 6, y + 3.5, format(value), 'ch-muted', 'end');
    }
  }
  function drawDayLabels(svg, days, left, slot, baseY) {
    const short = days.length <= 10;
    const every = Math.max(1, Math.ceil((short ? 42 : 48) / slot));
    days.forEach((day, index) => {
      if (index % every === 0) svgText(svg, left + index * slot + slot / 2, baseY + 15, dayLabel(day.date, short), 'ch-muted', 'middle', dayFull(day.date));
    });
  }
  function busiest(items, value) {
    let best = null;
    for (const item of items) if (!best || value(item) > value(best)) best = item;
    return best;
  }

  // ---- Charts ----
  function renderUsersChart(data) {
    const host = byId('analytics-chart-users');
    const rows = data.employees.slice(0, 15);
    buildLegend('users', userSegments.filter((key) => rows.some((row) => row[key] > 0)).map((key) => ({ type: key, label: analyticsSegmentNames[key] })));
    if (!rows.length) return chartMessage('users', 'No employee activity in this period.');
    const width = hostWidth(host);
    const labelW = Math.round(Math.min(150, Math.max(72, width * 0.3)));
    const rowH = 30;
    const barH = 18;
    const pad = 4;
    const barX = labelW + 8;
    const barMax = Math.max(40, width - barX - 58);
    const sumOf = (row) => userSegments.reduce((sum, key) => sum + row[key], 0);
    const maxTotal = Math.max(1, ...rows.map((row) => Math.max(row.total, sumOf(row))));
    const svg = newChart(host, width, rows.length * rowH + pad * 2);
    rows.forEach((row, index) => {
      const y = pad + index * rowH;
      const mid = y + rowH / 2 + 4;
      const group = svgEl('g', {}, svg);
      svgTitle(group, row.name + ': ' + fmtCount(row.total) + ' calls · ' + userSegments.filter((key) => row[key] > 0).map((key) => analyticsSegmentNames[key] + ' ' + fmtCount(row[key])).join(', '));
      svgText(group, labelW, mid, fitText(row.name, labelW), '', 'end', row.name);
      let x = barX;
      for (const key of userSegments) {
        const w = row[key] / maxTotal * barMax;
        const drawn = segment(group, key, x, y + (rowH - barH) / 2, w, barH, row.name + ' · ' + analyticsSegmentNames[key] + ': ' + fmtCount(row[key]), 'grow-x');
        if (drawn && w >= 24) svgText(group, x + w / 2, mid - 1, fmtCount(row[key]), 'ch-seg-label', 'middle');
        x += w;
      }
      svgText(group, x + 6, mid, fmtCount(row.total), 'ch-strong');
    });
    const top = rows[0];
    finishChart('users', svg, 'Total calls by user', top.name + ' made ' + percentText(top.total, data.totals.total) + ' of calls (' + fmtCount(top.total) + ' of ' + fmtCount(data.totals.total) + ').' +
      (data.employees.length > rows.length ? ' Showing the top ' + rows.length + ' of ' + data.employees.length + ' employees; the leaderboard lists everyone.' : ''));
  }

  function renderTypesChart(data) {
    const host = byId('analytics-chart-types');
    const width = hostWidth(host);
    const labelW = Math.round(Math.min(160, Math.max(110, width * 0.38)));
    const valueW = 100;
    const barX = labelW + 6;
    const barMax = Math.max(30, width - barX - valueW);
    const rowH = 30;
    const pad = 4;
    const total = data.totals.total;
    const maxCount = Math.max(1, ...data.byType.map((row) => row.count));
    const svg = newChart(host, width, data.byType.length * rowH + pad * 2);
    data.byType.forEach((row, index) => {
      const y = pad + index * rowH;
      const mid = y + rowH / 2 + 4;
      const group = svgEl('g', {}, svg);
      svgTitle(group, callTypeNames[row.type] + ': ' + fmtCount(row.count) + ' calls · talk time ' + talkText(row.seconds));
      const icon = svgEl('g', { transform: 'translate(0 ' + r1(y + rowH / 2 - 6) + ')' }, group);
      icon.append(swatch(row.type));
      svgText(group, 18, mid, fitText(callTypeNames[row.type], labelW - 18), row.count ? '' : 'ch-muted', 'start', callTypeNames[row.type]);
      svgEl('rect', { x: barX, y: y + (rowH - 14) / 2, width: barMax, height: 14, rx: 3, class: 'track' }, group);
      segment(group, row.type, barX, y + (rowH - 14) / 2, row.count / maxCount * barMax, 14, callTypeNames[row.type] + ': ' + fmtCount(row.count), 'grow-x');
      svgText(group, width, mid, row.count ? fmtCount(row.count) + ' · ' + percentText(row.count, total) : '0', row.count ? 'ch-strong' : 'ch-muted', 'end');
    });
    const ranked = data.byType.filter((row) => row.count > 0).sort((a, b) => b.count - a.count);
    const lead = ranked[0];
    const second = ranked[1];
    finishChart('types', svg, 'Calls by type', lead
      ? callTypeNames[lead.type] + ' made up ' + percentText(lead.count, total) + ' of calls (' + fmtCount(lead.count) + ' of ' + fmtCount(total) + ').' +
        (second ? ' Next: ' + callTypeNames[second.type] + ' (' + percentText(second.count, total) + ').' : '')
      : 'No calls by type.');
  }

  function renderDaysChart(data) {
    const host = byId('analytics-chart-days');
    const days = data.byDay;
    const used = analyticsTypes.filter((type) => days.some((day) => day.types[type].count > 0));
    buildLegend('days', used.map((type) => ({ type, label: callTypeNames[type] })).concat([{ line: true, label: 'Connect rate (right axis)' }]));
    if (!days.length) return chartMessage('days', 'No days to chart.');
    const width = hostWidth(host);
    const left = 34;
    const right = 40;
    const top = 16;
    const bottom = 28;
    const height = width < 420 ? 220 : 260;
    const plotW = width - left - right;
    const plotH = height - top - bottom;
    const stackSum = (day) => analyticsTypes.reduce((sum, type) => sum + day.types[type].count, 0);
    const scale = niceCountScale(Math.max(1, ...days.map((day) => Math.max(day.total, stackSum(day)))));
    const svg = newChart(host, width, height);
    drawYAxis(svg, left, top, plotW, plotH, scale, fmtCount);
    const slot = plotW / days.length;
    const barW = Math.max(1, Math.min(44, slot * 0.72));
    const points = [];
    days.forEach((day, index) => {
      const x = left + index * slot + (slot - barW) / 2;
      const centre = left + index * slot + slot / 2;
      let y = top + plotH;
      for (const type of analyticsTypes) {
        const count = day.types[type].count;
        if (!count) continue;
        const h = count / scale.top * plotH;
        y -= h;
        segment(svg, type, x, y, barW, h, dayFull(day.date) + ' · ' + callTypeNames[type] + ': ' + fmtCount(count) + ' ' + plural(count, 'call', 'calls'), 'grow-y');
      }
      if (!stackSum(day)) {
        const hit = svgEl('rect', { x: r1(left + index * slot), y: top, width: r1(slot), height: plotH, fill: 'transparent' }, svg);
        svgTitle(hit, dayFull(day.date) + ' · no calls');
      } else if (slot >= 26 && days.length <= 16) {
        svgText(svg, centre, y - 3, fmtCount(day.total), 'ch-strong', 'middle');
      }
      points.push(day.total > 0 ? { x: centre, rate: day.connected / day.total, day } : null);
    });
    for (const ratio of [0, 50, 100]) svgText(svg, left + plotW + 6, top + plotH - ratio / 100 * plotH + 3.5, ratio + '%', 'ch-muted');
    let path = '';
    points.forEach((point, index) => {
      if (!point) return;
      path += (points[index - 1] ? 'L' : 'M') + r1(point.x) + ' ' + r1(top + plotH - Math.min(1, point.rate) * plotH) + ' ';
    });
    if (path) svgEl('path', { d: path.trim(), class: 'rate-line' }, svg);
    points.forEach((point, index) => {
      if (!point) return;
      const isolated = !points[index - 1] && !points[index + 1];
      if (days.length > 45 && !isolated) return;
      const dot = svgEl('circle', { cx: r1(point.x), cy: r1(top + plotH - Math.min(1, point.rate) * plotH), r: 3.5, class: 'rate-dot' }, svg);
      svgTitle(dot, dayFull(point.day.date) + ' · connect rate ' + rateText(point.rate * 100) + ' (' + fmtCount(point.day.connected) + ' of ' + fmtCount(point.day.total) + ' connected)');
    });
    drawDayLabels(svg, days, left, slot, top + plotH);
    const peak = busiest(days, (day) => day.total);
    const average = r1(data.totals.total / Math.max(1, days.length));
    finishChart('days', svg, 'Calls by day', 'Busiest day: ' + dayFull(peak.date) + ' with ' + fmtCount(peak.total) + ' ' + plural(peak.total, 'call', 'calls') + '. Average ' + average.toLocaleString() + ' calls a day; ' +
      rateText(rateOf(data.totals.connected, data.totals.total)) + ' of calls connected over the period.');
  }

  function renderTalkChart(data) {
    const host = byId('analytics-chart-talk');
    const days = data.byDay.map((day) => {
      const incoming = day.types.incoming.seconds;
      const outgoing = day.types.outgoing.seconds;
      return { date: day.date, incoming, outgoing, other: Math.max(0, day.talkSeconds - incoming - outgoing), total: Math.max(day.talkSeconds, incoming + outgoing) };
    });
    const keys = ['incoming', 'outgoing', 'other'];
    const sums = { incoming: 0, outgoing: 0, other: 0 };
    for (const day of days) for (const key of keys) sums[key] += day[key];
    buildLegend('talk', keys.filter((key) => sums[key] > 0).map((key) => ({ type: key, label: analyticsSegmentNames[key] === 'Other' ? 'Other types' : analyticsSegmentNames[key] })));
    const grand = sums.incoming + sums.outgoing + sums.other;
    if (!days.length || !grand) return chartMessage('talk', 'No talk time in this period: no connected calls.');
    const width = hostWidth(host);
    const left = 52;
    const right = 8;
    const top = 16;
    const bottom = 28;
    const height = width < 420 ? 220 : 260;
    const plotW = width - left - right;
    const plotH = height - top - bottom;
    const scale = niceTimeScale(Math.max(1, ...days.map((day) => day.total)));
    const svg = newChart(host, width, height);
    drawYAxis(svg, left, top, plotW, plotH, scale, axisTime);
    const slot = plotW / days.length;
    const barW = Math.max(1, Math.min(44, slot * 0.72));
    days.forEach((day, index) => {
      const x = left + index * slot + (slot - barW) / 2;
      let y = top + plotH;
      for (const key of keys) {
        if (!day[key]) continue;
        const h = day[key] / scale.top * plotH;
        y -= h;
        segment(svg, key, x, y, barW, h, dayFull(day.date) + ' · ' + (key === 'other' ? 'Other types' : analyticsSegmentNames[key]) + ': ' + talkText(day[key]), 'grow-y');
      }
      if (!day.total) {
        const hit = svgEl('rect', { x: r1(left + index * slot), y: top, width: r1(slot), height: plotH, fill: 'transparent' }, svg);
        svgTitle(hit, dayFull(day.date) + ' · no talk time');
      } else if (slot >= 40 && days.length <= 12) {
        svgText(svg, left + index * slot + slot / 2, y - 3, axisTime(day.total), 'ch-strong', 'middle', talkText(day.total));
      }
    });
    drawDayLabels(svg, days, left, slot, top + plotH);
    const peak = busiest(days, (day) => day.total);
    finishChart('talk', svg, 'Talk time by day', 'Total talk time ' + talkText(grand) + ': outgoing ' + percentText(sums.outgoing, grand) + ', incoming ' + percentText(sums.incoming, grand) +
      (sums.other ? ', other types ' + percentText(sums.other, grand) : '') + '. Longest day: ' + dayFull(peak.date) + ' with ' + talkText(peak.total) + '.');
  }

  function heatColor(count, max) {
    if (!count) return '#f3f5f1';
    const s = 0.18 + 0.82 * Math.sqrt(Math.min(1, count / max));
    const from = [232, 241, 234];
    const to = [14, 70, 62];
    return '#' + from.map((channel, i) => Math.round(channel + (to[i] - channel) * s).toString(16).padStart(2, '0')).join('');
  }
  function hourRange(hour) { return pad2(hour) + ':00–' + pad2((hour + 1) % 24) + ':00'; }
  function renderHeatChart(data) {
    const host = byId('analytics-chart-heat');
    const counts = data.cells;
    const max = Math.max(...counts);
    if (max <= 0) return chartMessage('heat', 'No calls to chart.');
    const width = hostWidth(host);
    const leftW = 38;
    const top = 20;
    const cw = (width - leftW - 2) / 24;
    const ch = Math.round(Math.min(28, Math.max(16, cw * 0.9)));
    const legendY = top + 7 * ch + 16;
    const stacked = width < 520;
    const svg = newChart(host, width, legendY + (stacked ? 44 : 24));
    svgText(svg, 0, top - 7, 'IST', 'ch-muted');
    const every = cw >= 22 ? 1 : cw >= 14 ? 2 : 3;
    for (let hour = 0; hour < 24; hour += every) svgText(svg, leftW + hour * cw + cw / 2, top - 7, pad2(hour), 'ch-muted', 'middle');
    const hourTotals = new Array(24).fill(0);
    const dayTotals = new Array(7).fill(0);
    let peak = { weekday: 1, hour: 0, count: -1 };
    weekdayOrder.forEach((weekday, row) => {
      const y = top + row * ch;
      svgText(svg, leftW - 6, y + ch / 2 + 3.5, weekdayShort[weekday], 'ch-muted', 'end', weekdayNames[weekday]);
      for (let hour = 0; hour < 24; hour++) {
        const count = counts[weekday * 24 + hour];
        hourTotals[hour] += count;
        dayTotals[weekday] += count;
        if (count > peak.count) peak = { weekday, hour, count, row };
        const x = leftW + hour * cw;
        const cell = svgEl('g', {}, svg);
        svgTitle(cell, weekdayNames[weekday] + ' ' + hourRange(hour) + ' IST · ' + fmtCount(count) + ' ' + plural(count, 'call', 'calls'));
        svgEl('rect', { x: r1(x), y, width: r1(Math.max(1, cw - 1)), height: ch - 1, rx: 2, fill: heatColor(count, max) }, cell);
        if (cw >= 24 && count > 0) svgText(cell, x + cw / 2, y + ch / 2 + 3.5, fmtCount(count), 'ch-seg-label' + (count / max > 0.45 ? ' ch-light' : ''), 'middle');
      }
    });
    svgEl('rect', { x: r1(leftW + peak.hour * cw - 1), y: top + peak.row * ch - 1, width: r1(Math.max(2, cw + 1)), height: ch + 1, rx: 3, class: 'heat-peak' }, svg);
    const steps = [0, 0.1, 0.3, 0.55, 0.8, 1];
    svgText(svg, leftW, legendY + 10, '0', 'ch-muted', 'end');
    steps.forEach((ratio, index) => svgEl('rect', { x: leftW + 6 + index * 22, y: legendY, width: 21, height: 13, rx: 2, fill: heatColor(ratio ? ratio * max : 0, max) }, svg));
    const afterScale = leftW + 6 + steps.length * 22 + 6;
    svgText(svg, afterScale, legendY + 10, fmtCount(max) + ' ' + plural(max, 'call', 'calls') + ' in a slot', 'ch-muted');
    const keyX = stacked ? leftW + 6 : afterScale + 118;
    const keyY = stacked ? legendY + 24 : legendY;
    svgEl('rect', { x: keyX, y: keyY, width: 21, height: 13, rx: 3, class: 'heat-peak' }, svg);
    svgText(svg, keyX + 28, keyY + 10, 'Outlined = busiest slot', 'ch-muted');
    const bestHour = hourTotals.indexOf(Math.max(...hourTotals));
    const bestDay = dayTotals.indexOf(Math.max(...dayTotals));
    finishChart('heat', svg, 'When calls happen', 'Busiest slot: ' + weekdayNames[peak.weekday] + ' ' + hourRange(peak.hour) + ' IST with ' + fmtCount(peak.count) + ' ' + plural(peak.count, 'call', 'calls') +
      '. Busiest weekday: ' + weekdayNames[bestDay] + ' (' + fmtCount(dayTotals[bestDay]) + '). Busiest hour: ' + hourRange(bestHour) + ' (' + fmtCount(hourTotals[bestHour]) + ').');
  }

  function renderRateChart(data) {
    const host = byId('analytics-chart-rate');
    const rows = data.employees.filter((row) => row.total > 0)
      .sort((a, b) => b.connected / b.total - a.connected / a.total || b.total - a.total || a.name.localeCompare(b.name)).slice(0, 12);
    if (!rows.length) return chartMessage('rate', 'No employee activity in this period.');
    const width = hostWidth(host);
    const rowH = 52;
    const svg = newChart(host, width, rows.length * rowH + 4);
    rows.forEach((row, index) => {
      const y = 4 + index * rowH;
      const rate = row.connected / row.total;
      const group = svgEl('g', {}, svg);
      svgTitle(group, row.name + ': ' + rateText(rate * 100) + ' connect rate · ' + fmtCount(row.connected) + ' of ' + fmtCount(row.total) + ' calls connected · average length ' + (row.avgConnectedSeconds ? talkText(row.avgConnectedSeconds) : 'not available'));
      svgText(group, 0, y + 12, fitText(row.name, width - 64), '', 'start', row.name);
      svgText(group, width, y + 12, rateText(rate * 100), 'ch-strong', 'end');
      svgEl('rect', { x: 0, y: y + 19, width, height: 10, rx: 5, class: 'track' }, group);
      svgEl('rect', { x: 0, y: y + 19, width: r1(Math.max(rate > 0 ? 3 : 0, rate * width)), height: 10, rx: 5, class: 'bar-rate grow-x' }, group);
      svgText(group, 0, y + 44, fmtCount(row.connected) + ' of ' + fmtCount(row.total) + ' connected · avg ' + (row.avgConnectedSeconds ? talkText(row.avgConnectedSeconds) : 'n/a'), 'ch-muted');
    });
    const best = rows[0];
    finishChart('rate', svg, 'Connect rate by employee', 'Highest: ' + best.name + ' at ' + rateText(best.connected / best.total * 100) + ' (' + fmtCount(best.connected) + ' of ' + fmtCount(best.total) + '). Team average ' +
      rateText(rateOf(data.totals.connected, data.totals.total)) + '. Rates on few calls swing widely, so check the counts.');
  }

  function renderLengthChart(data) {
    const host = byId('analytics-chart-length');
    const buckets = data.buckets;
    const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
    if (!buckets.length || !total) return chartMessage('length', 'No connected calls in this period.');
    const width = hostWidth(host);
    const left = 32;
    const right = 6;
    const top = 22;
    const bottom = 42;
    const height = 230;
    const plotW = width - left - right;
    const plotH = height - top - bottom;
    const scale = niceCountScale(Math.max(1, ...buckets.map((bucket) => bucket.count)));
    const svg = newChart(host, width, height);
    drawYAxis(svg, left, top, plotW, plotH, scale, fmtCount);
    const slot = plotW / buckets.length;
    const barW = Math.max(8, Math.min(56, slot * 0.62));
    buckets.forEach((bucket, index) => {
      const centre = left + index * slot + slot / 2;
      const h = bucket.count / scale.top * plotH;
      const y = top + plotH - h;
      const group = svgEl('g', {}, svg);
      svgTitle(group, bucket.label + ': ' + fmtCount(bucket.count) + ' connected ' + plural(bucket.count, 'call', 'calls') + ' (' + percentText(bucket.count, total) + ')');
      if (h > 0) svgEl('rect', { x: r1(centre - barW / 2), y: r1(y), width: r1(barW), height: r1(h), rx: 2, class: 'bar-blue grow-y' }, group);
      svgText(group, centre, y - 5, fmtCount(bucket.count), 'ch-strong', 'middle');
      svgText(group, centre, top + plotH + 15, bucket.label, '', 'middle');
      svgText(group, centre, top + plotH + 29, percentText(bucket.count, total), 'ch-muted', 'middle');
    });
    const lead = busiest(buckets, (bucket) => bucket.count);
    finishChart('length', svg, 'Call length distribution', 'Most connected calls (' + percentText(lead.count, total) + ', ' + fmtCount(lead.count) + ' of ' + fmtCount(total) + ') lasted ' + lead.label + '.');
  }

  const leaderColumns = [
    { key: 'name', label: 'Employee', value: (row) => row.name, text: (row) => row.name },
    { key: 'total', label: 'Total', value: (row) => row.total, text: (row) => fmtCount(row.total) },
    { key: 'connected', label: 'Connected', value: (row) => row.connected, text: (row) => fmtCount(row.connected) },
    { key: 'rate', label: 'Connect %', value: (row) => rateOf(row.connected, row.total) || 0, text: (row) => rateText(rateOf(row.connected, row.total)) },
    { key: 'talk', label: 'Talk time', value: (row) => row.talkSeconds, text: (row) => talkText(row.talkSeconds) },
    { key: 'avg', label: 'Avg length', value: (row) => row.avgConnectedSeconds, text: (row) => talkText(row.avgConnectedSeconds) },
    { key: 'unique', label: 'Unique contacts', value: (row) => row.uniqueContacts, text: (row) => fmtCount(row.uniqueContacts) },
    { key: 'missed', label: 'Missed', value: (row) => row.missed, text: (row) => fmtCount(row.missed) },
    { key: 'recorded', label: 'Recorded', value: (row) => row.withRecording, text: (row) => fmtCount(row.withRecording) + ' (' + percentText(row.withRecording, row.connected) + ')' }
  ];
  function renderLeaderboard() {
    const host = byId('analytics-leaderboard');
    const data = analyticsData;
    if (!data.employees.length) {
      host.replaceChildren(element('p', 'No employee activity in this period.', 'chart-empty'));
      byId('analytics-leaderboard-note').textContent = '';
      return;
    }
    const column = leaderColumns.find((candidate) => candidate.key === analyticsSort.key) || leaderColumns[1];
    const factor = analyticsSort.dir === 'asc' ? 1 : -1;
    const rows = data.employees.slice().sort((a, b) => {
      const left = column.value(a);
      const right = column.value(b);
      const order = typeof left === 'string' ? left.localeCompare(right) : left - right;
      return order * factor || a.name.localeCompare(b.name);
    });
    const table = element('table', undefined, 'leaderboard');
    table.append(element('caption', 'Employee call statistics for the selected period', 'sr-only'));
    const headRow = element('tr');
    for (const candidate of leaderColumns) {
      const cell = element('th');
      cell.scope = 'col';
      const active = candidate.key === column.key;
      if (active) cell.setAttribute('aria-sort', analyticsSort.dir === 'asc' ? 'ascending' : 'descending');
      const sortButton = element('button', undefined, 'sort');
      sortButton.type = 'button';
      sortButton.dataset.sort = candidate.key;
      const mark = element('span', active ? (analyticsSort.dir === 'asc' ? '▲' : '▼') : '', 'sort-mark');
      mark.setAttribute('aria-hidden', 'true');
      sortButton.append(candidate.label, mark);
      sortButton.addEventListener('click', () => {
        analyticsSort = analyticsSort.key === candidate.key
          ? { key: candidate.key, dir: analyticsSort.dir === 'asc' ? 'desc' : 'asc' }
          : { key: candidate.key, dir: candidate.key === 'name' ? 'asc' : 'desc' };
        renderLeaderboard();
        const focusTarget = host.querySelector('button[data-sort="' + candidate.key + '"]');
        if (focusTarget) focusTarget.focus();
      });
      cell.append(sortButton);
      headRow.append(cell);
    }
    const head = element('thead');
    head.append(headRow);
    const body = element('tbody');
    for (const row of rows) {
      const tr = element('tr');
      leaderColumns.forEach((candidate, index) => {
        const cell = element(index === 0 ? 'th' : 'td', candidate.text(row));
        if (index === 0) { cell.scope = 'row'; cell.title = row.name; }
        tr.append(cell);
      });
      body.append(tr);
    }
    const foot = element('tfoot');
    const totalRow = element('tr');
    const everyone = { name: 'All employees', ...data.totals };
    leaderColumns.forEach((candidate) => totalRow.append(element('td', candidate.text(everyone))));
    foot.append(totalRow);
    table.append(head, body, foot);
    host.replaceChildren(table);
    byId('analytics-leaderboard-note').textContent = data.employees.length + ' ' + plural(data.employees.length, 'employee', 'employees') + ' with calls · sorted by ' + column.label +
      ', ' + (column.key === 'name' ? (analyticsSort.dir === 'asc' ? 'A to Z' : 'Z to A') : (analyticsSort.dir === 'asc' ? 'low to high' : 'high to low')) + '. The bottom row covers everyone; unique contacts are counted once across employees.';
  }

  function renderCharts() {
    if (!analyticsData || byId('analytics-charts').hidden) return;
    const widths = chartNames.map((name) => byId('analytics-chart-' + name).clientWidth);
    if (widths.some((width) => width < 1)) return;
    analyticsWidthKey = widths.join(',');
    renderUsersChart(analyticsData);
    renderTypesChart(analyticsData);
    renderDaysChart(analyticsData);
    renderTalkChart(analyticsData);
    renderHeatChart(analyticsData);
    renderRateChart(analyticsData);
    renderLengthChart(analyticsData);
  }

  // ---- KPI cards ----
  const kpiDefs = [
    { label: 'Total calls', value: (m) => m.total, format: fmtCount, delta: 'percent', tone: 'neutral' },
    { label: 'Connected', value: (m) => m.connected, format: fmtCount, sub: (m) => 'Talk time ' + talkText(m.talkSeconds), delta: 'percent', tone: 'up-good' },
    { label: 'Not connected', value: (m) => m.notConnected, format: fmtCount, sub: () => 'No talk time', delta: 'percent', tone: 'up-bad' },
    { label: 'Unique contacts', value: (m) => m.uniqueContacts, format: fmtCount, delta: 'percent', tone: 'neutral' },
    { label: 'Incoming', type: 'incoming', value: (m) => m.incoming, format: fmtCount, sub: (m) => 'Talk time ' + talkText(m.incomingSeconds), delta: 'percent', tone: 'neutral' },
    { label: 'Outgoing', type: 'outgoing', value: (m) => m.outgoing, format: fmtCount, sub: (m) => 'Talk time ' + talkText(m.outgoingSeconds), delta: 'percent', tone: 'neutral' },
    { label: 'Missed', type: 'missed', value: (m) => m.missed, format: fmtCount, delta: 'percent', tone: 'up-bad' },
    { label: 'Rejected', type: 'rejected', value: (m) => m.rejected, format: fmtCount, delta: 'percent', tone: 'neutral' },
    { label: 'Connect rate', value: (m) => rateOf(m.connected, m.total), format: rateText, sub: (m) => fmtCount(m.connected) + ' of ' + fmtCount(m.total) + ' calls', delta: 'points', tone: 'up-good' },
    { label: 'Avg call length', value: (m) => m.avgConnectedSeconds, format: talkText, sub: () => 'Connected calls only', delta: 'percent', tone: 'neutral' },
    { label: 'Recorded', value: (m) => rateOf(m.withRecording, m.connected), format: rateText, sub: (m) => fmtCount(m.withRecording) + ' of ' + fmtCount(m.connected) + ' connected calls', delta: 'points', tone: 'neutral' }
  ];
  function computeDelta(current, previous, mode) {
    if (current === null) return null;
    if (previous === null || (previous === 0 && current > 0)) return { dir: 'up', text: 'new' };
    const diff = current - previous;
    if (diff === 0) return { dir: 'flat', text: 'No change' };
    if (mode === 'points') {
      const points = r1(Math.abs(diff));
      return points === 0 ? { dir: 'flat', text: 'No change' } : { dir: diff > 0 ? 'up' : 'down', text: points + ' pts' };
    }
    const pct = Math.abs(diff) / previous * 100;
    return { dir: diff > 0 ? 'up' : 'down', text: pct < 1 ? '<1%' : Math.round(pct).toLocaleString() + '%' };
  }
  function kpiCard(def, totals, previous) {
    const card = element('article', undefined, 'kpi');
    const label = element('h3', undefined, 'kpi-label');
    if (def.type) label.append(swatch(def.type));
    label.append(def.label);
    const current = def.value(totals);
    const prior = def.value(previous);
    card.append(label, element('p', def.format(current), 'kpi-value'));
    if (def.sub) card.append(element('p', def.sub(totals), 'kpi-sub'));
    const row = element('p', undefined, 'kpi-delta');
    const delta = computeDelta(current, prior, def.delta);
    if (delta) {
      let tone = 'flat';
      if (delta.dir !== 'flat' && def.tone !== 'neutral') tone = (delta.dir === 'up') === (def.tone === 'up-good') ? 'good' : 'bad';
      const badge = element('span', undefined, 'delta ' + tone);
      const arrow = element('span', delta.dir === 'up' ? '▲' : delta.dir === 'down' ? '▼' : '–');
      arrow.setAttribute('aria-hidden', 'true');
      badge.append(arrow);
      if (delta.dir !== 'flat') badge.append(element('span', delta.dir === 'up' ? 'Up ' : 'Down ', 'sr-only'));
      badge.append(delta.text);
      row.append(badge, element('span', 'previous ' + def.format(prior)));
      row.title = 'Compared with the previous period of equal length';
    } else {
      row.append(element('span', 'No calls to compare'));
    }
    card.append(row);
    return card;
  }
  function renderKpis(data) {
    const fragment = document.createDocumentFragment();
    for (const def of kpiDefs) fragment.append(kpiCard(def, data.totals, data.previous));
    const peak = data.totals.total ? busiest(data.byDay, (day) => day.total) : null;
    const card = element('article', undefined, 'kpi');
    card.append(element('h3', 'Busiest day', 'kpi-label'), element('p', peak ? dayLabel(peak.date, true) + ' ' + dayParts(peak.date).month : '–', 'kpi-value'),
      element('p', peak ? fmtCount(peak.total) + ' ' + plural(peak.total, 'call', 'calls') + ' · ' + fmtCount(peak.connected) + ' connected' : 'No calls', 'kpi-sub'),
      element('p', peak ? dayFull(peak.date) : '', 'kpi-delta'));
    fragment.append(card);
    byId('analytics-kpis').replaceChildren(fragment);
  }

  function renderAnalytics(animate) {
    const data = analyticsData;
    setAnalyticsTitle(data.range.from, data.range.to);
    byId('analytics-subtitle').textContent = 'Compared with ' + rangeText(data.range.previousFrom, data.range.previousTo) + ', the ' + data.range.days + ' ' + plural(data.range.days, 'day', 'days') + ' before. Days run midnight to midnight IST.';
    renderKpis(data);
    const empty = data.totals.total === 0;
    byId('analytics-empty').hidden = !empty;
    byId('analytics-charts').hidden = empty;
    if (empty) return;
    const content = byId('analytics-content');
    clearTimeout(analyticsAnimTimer);
    content.classList.toggle('anim', animate);
    if (animate) analyticsAnimTimer = setTimeout(() => content.classList.remove('anim'), 900);
    renderCharts();
    renderLeaderboard();
  }

  // ---- Loading ----
  function cancelAnalytics() {
    analyticsVersion++;
    if (analyticsController) analyticsController.abort();
    if (!analyticsLoading) return;
    analyticsLoading = false;
    byId('analytics-results').setAttribute('aria-busy', 'false');
    byId('analytics-refresh').disabled = false;
    byId('analytics-skeleton').hidden = true;
    byId('analytics-content').classList.remove('is-loading');
    message('analytics-status', 'Loading cancelled. Return to Call analytics or use Refresh to retry.');
  }
  async function loadAnalytics() {
    const version = ++analyticsVersion;
    if (analyticsController) analyticsController.abort();
    analyticsController = new AbortController();
    const requested = analyticsState;
    analyticsLoading = true;
    byId('analytics-results').setAttribute('aria-busy', 'true');
    byId('analytics-refresh').disabled = true;
    message('analytics-error', '');
    setAnalyticsTitle(requested.from, requested.to);
    message('analytics-status', 'Loading call analytics…');
    byId('analytics-skeleton').hidden = Boolean(analyticsData);
    byId('analytics-content').classList.toggle('is-loading', Boolean(analyticsData));
    try {
      const raw = await api('/analytics/calls?' + analyticsParams(requested), { signal: analyticsController.signal });
      if (version !== analyticsVersion) return;
      analyticsData = readAnalytics(raw);
      byId('analytics-skeleton').hidden = true;
      byId('analytics-content').hidden = false;
      byId('analytics-content').classList.remove('is-loading');
      renderAnalytics(true);
      message('analytics-status', fmtCount(analyticsData.totals.total) + ' ' + plural(analyticsData.totals.total, 'call', 'calls') + ' · ' + rangeText(analyticsData.range.from, analyticsData.range.to) + ' · IST');
    } catch (error) {
      if (version !== analyticsVersion || error.name === 'AbortError') return;
      analyticsData = null;
      byId('analytics-skeleton').hidden = true;
      byId('analytics-content').hidden = true;
      message('analytics-status', 'Call analytics could not be loaded.');
      message('analytics-error', errorMessage(error) + ' Use Refresh to try again.');
    } finally {
      if (version === analyticsVersion) {
        analyticsLoading = false;
        byId('analytics-results').setAttribute('aria-busy', 'false');
        byId('analytics-refresh').disabled = false;
      }
    }
  }

  // ---- Filters ----
  function checkedValues(box) { return Array.from(box.querySelectorAll('input:checked'), (input) => input.value); }
  function choiceItem(value, text, checked, icon) {
    const label = element('label', undefined, 'checkbox-filter');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = value;
    box.checked = checked;
    label.append(box);
    if (icon) label.append(icon);
    label.append(element('span', text));
    return label;
  }
  function updateMultiLabels() {
    const ids = checkedValues(byId('analytics-employee-choices'));
    byId('analytics-employees-label').textContent = !ids.length ? 'All employees' : ids.length === 1 ? (employees.get(ids[0])?.name || ids[0]) : ids.length + ' employees';
    const types = checkedValues(byId('analytics-type-choices'));
    byId('analytics-types-label').textContent = !types.length ? 'All types' : types.length === 1 ? callTypeNames[types[0]] || types[0] : types.length + ' types';
  }
  function renderAnalyticsEmployeeChoices(selectedIds) {
    const box = byId('analytics-employee-choices');
    const selected = new Set(selectedIds || checkedValues(box));
    const fragment = document.createDocumentFragment();
    for (const employee of employees.values()) fragment.append(choiceItem(employee.id, employee.name + (employee.active === false ? ' (inactive)' : ''), selected.has(employee.id)));
    for (const id of selected) if (!employees.has(id)) fragment.append(choiceItem(id, id + ' (not in directory)', true));
    if (!fragment.childNodes.length) fragment.append(element('p', 'Employee choices are still loading.', 'hint'));
    box.replaceChildren(fragment);
    updateMultiLabels();
  }
  function renderAnalyticsTypeChoices(selectedTypes) {
    const fragment = document.createDocumentFragment();
    for (const type of analyticsTypes) fragment.append(choiceItem(type, callTypeNames[type], selectedTypes.includes(type), swatch(type)));
    byId('analytics-type-choices').replaceChildren(fragment);
    updateMultiLabels();
  }
  function updatePresetState() {
    const from = byId('analytics-from').value;
    const to = byId('analytics-to').value;
    for (const chip of byId('analytics-presets').querySelectorAll('button[data-preset]')) {
      const range = presetRange(chip.dataset.preset);
      chip.setAttribute('aria-pressed', String(range.from === from && range.to === to));
    }
  }
  function presetRange(name) {
    const today = istToday();
    if (name === 'today') return { from: today, to: today };
    if (name === 'yesterday') { const day = shiftDay(today, -1); return { from: day, to: day }; }
    if (name === 'month') return { from: today.slice(0, 8) + '01', to: today };
    return { from: shiftDay(today, name === '30' ? -29 : -6), to: today };
  }
  function syncAnalyticsControls() {
    byId('analytics-from').value = analyticsState.from;
    byId('analytics-to').value = analyticsState.to;
    renderAnalyticsEmployeeChoices(analyticsState.employeeIds);
    renderAnalyticsTypeChoices(analyticsState.callTypes);
    updatePresetState();
    setAnalyticsTitle(analyticsState.from, analyticsState.to);
  }
  function applyAnalyticsFilters(range) {
    message('analytics-filter-error', '');
    const from = range ? range.from : byId('analytics-from').value;
    const to = range ? range.to : byId('analytics-to').value;
    if (range) { byId('analytics-from').value = from; byId('analytics-to').value = to; }
    const employeeIds = checkedValues(byId('analytics-employee-choices'));
    const checkedTypes = checkedValues(byId('analytics-type-choices'));
    let problem = '';
    let focus = byId('analytics-from');
    if (Number.isNaN(parseDay(from))) problem = 'Choose a valid start date.';
    else if (Number.isNaN(parseDay(to))) { problem = 'Choose a valid end date.'; focus = byId('analytics-to'); }
    else if (from > to) problem = 'The start date must be on or before the end date.';
    else if (daysBetween(from, to) > 366) problem = 'Choose a range of 366 days or fewer.';
    else if (employeeIds.length > 50) { problem = 'Choose at most 50 employees, or use Show all employees.'; focus = byId('analytics-employees').querySelector('summary'); }
    if (problem) {
      message('analytics-filter-error', problem);
      focus.focus();
      return;
    }
    analyticsState = { from, to, employeeIds, callTypes: analyticsTypes.filter((type) => checkedTypes.includes(type)) };
    for (const menu of document.querySelectorAll('details.multi')) menu.open = false;
    writeAnalyticsHash();
    syncAnalyticsControls();
    loadAnalytics();
  }
  function openAnalytics(entering) {
    const parsed = location.hash.indexOf('?') >= 0 ? parseAnalyticsHash() : null;
    const first = !analyticsState;
    let changed = false;
    if (first) analyticsState = parsed || defaultAnalyticsState();
    else if (parsed && !sameAnalyticsState(parsed, analyticsState)) { analyticsState = parsed; changed = true; }
    writeAnalyticsHash();
    if (first || changed || entering) {
      syncAnalyticsControls();
      loadAnalytics();
    }
  }
  byId('analytics-form').addEventListener('submit', (event) => { event.preventDefault(); applyAnalyticsFilters(); });
  byId('analytics-refresh').addEventListener('click', () => { if (analyticsState) loadAnalytics(); });
  for (const chip of byId('analytics-presets').querySelectorAll('button[data-preset]')) {
    chip.addEventListener('click', () => applyAnalyticsFilters(presetRange(chip.dataset.preset)));
  }
  byId('analytics-from').addEventListener('input', updatePresetState);
  byId('analytics-to').addEventListener('input', updatePresetState);
  byId('analytics-employee-choices').addEventListener('change', updateMultiLabels);
  byId('analytics-type-choices').addEventListener('change', updateMultiLabels);
  byId('analytics-employees-clear').addEventListener('click', () => {
    for (const box of byId('analytics-employee-choices').querySelectorAll('input')) box.checked = false;
    updateMultiLabels();
  });
  byId('analytics-types-clear').addEventListener('click', () => {
    for (const box of byId('analytics-type-choices').querySelectorAll('input')) box.checked = false;
    updateMultiLabels();
  });
  for (const menu of document.querySelectorAll('details.multi')) {
    menu.addEventListener('toggle', () => {
      if (!menu.open) return;
      for (const other of document.querySelectorAll('details.multi[open]')) if (other !== menu) other.open = false;
    });
    menu.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !menu.open) return;
      event.preventDefault();
      menu.open = false;
      menu.querySelector('summary').focus();
    });
  }
  document.addEventListener('click', (event) => {
    for (const menu of document.querySelectorAll('details.multi[open]')) if (!menu.contains(event.target)) menu.open = false;
  });
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      if (!analyticsData || byId('analytics-panel').hidden || byId('analytics-charts').hidden) return;
      if (chartNames.map((name) => byId('analytics-chart-' + name).clientWidth).join(',') === analyticsWidthKey) return;
      clearTimeout(analyticsResizeTimer);
      analyticsResizeTimer = setTimeout(renderCharts, 100);
    }).observe(byId('analytics-charts'));
  }
  window.addEventListener('pagehide', () => { clearInvitation(); closePlayer(); cancelCallHistory(); cancelAnalytics(); });

  // ---- Config tab: WhatsApp auto replies and quick messages ----
  // Everything shown comes from the server through textContent; the lists are rebuilt from state after each change.
  const MATCH_LABELS = { contains: 'Contains', exact: 'Exactly matches', starts_with: 'Starts with' };
  const AUTO_SOURCES = TEMPLATE_SOURCES.map(([value, text]) => [value.replace('-', '_'), text]);
  const AUTO_BASE = '/whatsapp/auto-replies';
  const QUICK_BASE = '/whatsapp/quick-messages';
  let autoReplies = null;
  let autoReplyBusy = false;
  let autoReplyVersion = 0;
  let autoReplyController;
  let activityVersion = 0;
  let activityController;
  let quickLoadingShown = false;

  function singleLine(text, limit) {
    const flat = String(text).replace(/\s+/g, ' ').trim();
    return flat.length > limit ? flat.slice(0, limit).trimEnd() + '…' : flat;
  }
  function cooldownText(minutes) {
    if (minutes >= 1440 && minutes % 1440 === 0) return minutes / 1440 + ' ' + plural(minutes / 1440, 'day', 'days');
    if (minutes >= 60 && minutes % 60 === 0) return minutes / 60 + ' ' + plural(minutes / 60, 'hour', 'hours');
    if (minutes > 60) return Math.floor(minutes / 60) + ' h ' + (minutes % 60) + ' min';
    return minutes + ' ' + plural(minutes, 'minute', 'minutes');
  }
  // Focuses the first enabled control with one of the actions in a list row, else the fallback element.
  function focusRow(listId, attribute, id, actions, fallbackId) {
    const row = id ? byId(listId).querySelector('[' + attribute + '="' + CSS.escape(id) + '"]') : null;
    let target = null;
    if (row) for (const action of actions) { target = row.querySelector('[data-action="' + action + '"]:not(:disabled)'); if (target) break; }
    (target || byId(fallbackId)).focus();
  }
  async function fetchTemplateList() {
    if (templateState.templates && Date.now() - templateState.loadedAt < 300000) return templateState.templates;
    const data = await api('/whatsapp/templates');
    if (!data || !Array.isArray(data.items)) throw new Error('The server returned unreadable templates. Please try again.');
    templateState.templates = data.items.map(readTemplate).filter(Boolean);
    templateState.loadedAt = Date.now();
    return templateState.templates;
  }

  // Sidebar: a list of sections, each with a content block id config-section-NAME.
  const configNavItems = Array.from(byId('config-nav').querySelectorAll('button[data-section]'));
  for (const item of configNavItems) {
    item.addEventListener('click', () => selectConfigSection(item.dataset.section, true));
  }

  // Shared confirmation dialog for the Config tab.
  const configDeleteDialog = byId('config-delete-dialog');
  const configDelete = { run: null, after: null, opener: null, busy: false, done: false };
  function openConfigDelete(options) {
    if (configDelete.busy) return;
    configDelete.run = options.run;
    configDelete.after = options.after;
    configDelete.opener = options.opener || null;
    configDelete.done = false;
    byId('config-delete-title').textContent = options.title;
    byId('config-delete-description').textContent = options.description;
    byId('config-delete-name').textContent = options.name;
    byId('confirm-config-delete').textContent = options.confirmLabel;
    byId('cancel-config-delete').textContent = options.cancelLabel;
    message('config-delete-error', '');
    configDeleteDialog.showModal();
    byId('cancel-config-delete').focus();
  }
  byId('cancel-config-delete').addEventListener('click', () => { if (!configDelete.busy) configDeleteDialog.close(); });
  configDeleteDialog.addEventListener('cancel', (event) => { if (configDelete.busy) event.preventDefault(); });
  configDeleteDialog.addEventListener('close', () => {
    const { opener, after, done } = configDelete;
    configDelete.run = configDelete.after = configDelete.opener = null;
    if (done && after) after();
    else if (opener && opener.isConnected) opener.focus();
  });
  byId('config-delete-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (configDelete.busy || !configDelete.run) return;
    configDelete.busy = true;
    const label = byId('confirm-config-delete').textContent;
    byId('confirm-config-delete').disabled = byId('cancel-config-delete').disabled = true;
    byId('confirm-config-delete').textContent = 'Deleting…';
    message('config-delete-error', '');
    try {
      await configDelete.run();
      configDelete.done = true;
      configDeleteDialog.close();
    } catch (error) {
      message('config-delete-error', errorMessage(error));
    } finally {
      configDelete.busy = false;
      byId('confirm-config-delete').disabled = byId('cancel-config-delete').disabled = false;
      byId('confirm-config-delete').textContent = label;
      if (configDeleteDialog.open) byId('cancel-config-delete').focus();
    }
  });

  // -- Auto reply rules --
  function readAutoReply(item) {
    const bad = () => new Error('An auto-reply rule could not be read. Please refresh.');
    if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || !Object.hasOwn(MATCH_LABELS, item.matchType) || !Array.isArray(item.keywords) || !item.reply || typeof item.reply !== 'object') throw bad();
    let reply;
    if (item.reply.type === 'text' && typeof item.reply.text === 'string') {
      reply = { type: 'text', text: item.reply.text };
    } else if (item.reply.type === 'template' && typeof item.reply.name === 'string' && typeof item.reply.language === 'string') {
      const sources = AUTO_SOURCES.map((pair) => pair[0]);
      const params = Array.isArray(item.reply.params) ? item.reply.params : [];
      reply = {
        type: 'template',
        name: item.reply.name,
        language: item.reply.language,
        params: params.map((param) => ({ source: param && sources.includes(param.source) ? param.source : 'custom', value: param && typeof param.value === 'string' ? param.value : '' }))
      };
    } else {
      throw bad();
    }
    return {
      id: item.id,
      name: item.name,
      enabled: item.enabled === true,
      matchType: item.matchType,
      keywords: item.keywords.filter((word) => typeof word === 'string'),
      reply,
      cooldownMinutes: Number.isInteger(item.cooldownMinutes) ? item.cooldownMinutes : 1440,
      triggerCount: Number.isInteger(item.triggerCount) ? item.triggerCount : 0,
      lastTriggeredAt: typeof item.lastTriggeredAt === 'string' ? item.lastTriggeredAt : ''
    };
  }
  function readAutoReplyList(data) {
    if (!data || !Array.isArray(data.items)) throw new Error('The server returned unreadable auto-reply rules. Please try again.');
    return data.items.map(readAutoReply);
  }
  function keywordSummary(rule) {
    const shown = rule.keywords.slice(0, 3).join(', ');
    const more = rule.keywords.length - 3;
    return MATCH_LABELS[rule.matchType] + ': ' + shown + (more > 0 ? ' +' + more + ' more' : '');
  }
  function replySummary(rule) {
    return rule.reply.type === 'template' ? 'Template: ' + rule.reply.name : singleLine(rule.reply.text, 80);
  }
  function renderAutoReply(rule, index, total) {
    const card = element('article', undefined, 'management-card cfg-rule');
    card.dataset.ruleId = rule.id;
    card.dataset.enabled = String(rule.enabled);
    const title = element('div', undefined, 'cfg-rule-title');
    title.append(element('span', '#' + (index + 1), 'cfg-rule-pos'), element('h4', rule.name, 'cfg-rule-name'));
    const toggle = element('label', undefined, 'cfg-switch');
    const box = element('input');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.setAttribute('aria-label', 'Enabled: ' + rule.name);
    box.checked = rule.enabled;
    box.dataset.action = 'toggle';
    box.addEventListener('change', () => setAutoReplyEnabled(rule, box.checked));
    toggle.append(box, element('span', 'Enabled'));
    const head = element('div', undefined, 'cfg-rule-head');
    head.append(title, toggle);
    const facts = element('dl', undefined, 'cfg-facts');
    facts.append(
      fact('Matches', keywordSummary(rule)),
      fact('Reply', replySummary(rule)),
      fact('Cooldown', cooldownText(rule.cooldownMinutes) + ' per customer'),
      fact('Triggered', rule.triggerCount === 0 ? 'Not yet' : rule.triggerCount.toLocaleString() + ' ' + plural(rule.triggerCount, 'time', 'times') + (rule.lastTriggeredAt ? ' · last ' + dateText(rule.lastTriggeredAt) : ''))
    );
    const actions = element('div', undefined, 'actions');
    const up = button('Move up', () => moveAutoReply(rule, -1));
    up.dataset.action = 'up';
    up.disabled = index === 0;
    up.setAttribute('aria-label', 'Move up: ' + rule.name);
    const down = button('Move down', () => moveAutoReply(rule, 1));
    down.dataset.action = 'down';
    down.disabled = index === total - 1;
    down.setAttribute('aria-label', 'Move down: ' + rule.name);
    const edit = button('Edit', () => openAutoReplyDialog(rule, edit));
    edit.dataset.action = 'edit';
    edit.setAttribute('aria-label', 'Edit ' + rule.name);
    const remove = button('Delete', () => deleteAutoReply(rule, remove), 'secondary delete-button');
    remove.dataset.action = 'delete';
    remove.setAttribute('aria-label', 'Delete ' + rule.name);
    actions.append(up, down, edit, remove);
    card.append(head, facts, actions);
    return card;
  }
  function renderAutoReplies(focus) {
    const list = byId('autoreply-list');
    if (!autoReplies) {
      list.replaceChildren();
    } else if (!autoReplies.length) {
      list.replaceChildren(emptyState('No auto-reply rules yet', 'Add a rule to reply automatically when a customer’s message contains certain words.'));
    } else {
      list.replaceChildren(...autoReplies.map((rule, index) => renderAutoReply(rule, index, autoReplies.length)));
    }
    if (focus) focusRow('autoreply-list', 'data-rule-id', focus.id, focus.actions, 'autoreply-heading');
  }
  function cancelAutoReplyLoad() {
    autoReplyVersion++;
    if (autoReplyController) autoReplyController.abort();
    byId('autoreply-list').setAttribute('aria-busy', 'false');
    message('autoreply-status', '');
  }
  async function loadAutoReplies() {
    const version = ++autoReplyVersion;
    if (autoReplyController) autoReplyController.abort();
    autoReplyController = new AbortController();
    byId('autoreply-list').setAttribute('aria-busy', 'true');
    message('autoreply-error', '');
    byId('autoreply-retry').hidden = true;
    message('autoreply-status', autoReplies ? '' : 'Loading auto-reply rules…');
    try {
      const rules = readAutoReplyList(await api(AUTO_BASE, { signal: autoReplyController.signal }));
      if (version !== autoReplyVersion) return;
      autoReplies = rules;
      message('autoreply-status', '');
      renderAutoReplies();
    } catch (error) {
      if (version !== autoReplyVersion || error.name === 'AbortError') return;
      message('autoreply-status', '');
      message('autoreply-error', 'Could not load auto-reply rules. ' + errorMessage(error));
      byId('autoreply-retry').hidden = false;
    } finally {
      if (version === autoReplyVersion) byId('autoreply-list').setAttribute('aria-busy', 'false');
    }
  }
  // Runs one change on the list at a time; the list is rebuilt from state afterwards, which also reverts a failed switch.
  async function runAutoReplyAction(focus, work) {
    if (autoReplyBusy || !autoReplies) return;
    autoReplyBusy = true;
    cancelAutoReplyLoad();
    for (const control of byId('autoreply-list').querySelectorAll('button, input')) control.disabled = true;
    message('autoreply-error', '');
    byId('autoreply-retry').hidden = true;
    try {
      await work();
    } catch (error) {
      message('autoreply-error', errorMessage(error));
    } finally {
      autoReplyBusy = false;
      renderAutoReplies(focus);
    }
  }
  function setAutoReplyEnabled(rule, enabled) {
    runAutoReplyAction({ id: rule.id, actions: ['toggle'] }, async () => {
      const data = await api(AUTO_BASE + '/' + encodeURIComponent(rule.id), { method: 'PATCH', body: JSON.stringify({ enabled }) });
      autoReplies = autoReplies.map((item) => (item.id === rule.id ? readAutoReply(data && data.rule) : item));
      message('autoreply-status', (enabled ? 'Turned on ' : 'Turned off ') + rule.name + '.');
    });
  }
  function moveAutoReply(rule, offset) {
    const from = autoReplies ? autoReplies.findIndex((item) => item.id === rule.id) : -1;
    const to = from + offset;
    if (from < 0 || to < 0 || to >= autoReplies.length) return;
    runAutoReplyAction({ id: rule.id, actions: offset < 0 ? ['up', 'down'] : ['down', 'up'] }, async () => {
      const ids = autoReplies.map((item) => item.id);
      ids.splice(to, 0, ids.splice(from, 1)[0]);
      const data = await api(AUTO_BASE + '/reorder', { method: 'POST', body: JSON.stringify({ ids }) });
      autoReplies = readAutoReplyList(data);
      message('autoreply-status', 'Moved ' + rule.name + ' to position ' + (autoReplies.findIndex((item) => item.id === rule.id) + 1) + ' of ' + autoReplies.length + '.');
    });
  }
  function deleteAutoReply(rule, opener) {
    if (autoReplyBusy) return;
    openConfigDelete({
      title: 'Delete this auto-reply rule?',
      description: 'Customers will no longer receive this automatic reply. Messages already sent stay in their chats. This cannot be undone.',
      name: rule.name + ' · ' + keywordSummary(rule),
      confirmLabel: 'Delete rule',
      cancelLabel: 'Keep rule',
      opener,
      run: async () => {
        cancelAutoReplyLoad();
        await api(AUTO_BASE + '/' + encodeURIComponent(rule.id), { method: 'DELETE', body: '{}' });
        if (autoReplies) autoReplies = autoReplies.filter((item) => item.id !== rule.id);
        renderAutoReplies();
        message('autoreply-status', 'Deleted ' + rule.name + '.');
      },
      after: () => byId('autoreply-heading').focus()
    });
  }
  byId('autoreply-add').addEventListener('click', (event) => openAutoReplyDialog(null, event.currentTarget));
  byId('autoreply-retry').addEventListener('click', loadAutoReplies);

  // -- Recent auto-replies --
  function readActivity(item) {
    if (!item || typeof item.id !== 'string' || typeof item.ruleName !== 'string' || typeof item.customerName !== 'string' || !['sent', 'failed'].includes(item.status) || typeof item.at !== 'string') {
      throw new Error('An auto-reply entry could not be read. Please refresh.');
    }
    return item;
  }
  function renderActivity(item) {
    const row = element('div', undefined, 'cfg-activity-row');
    const time = element('time', dateText(item.at), 'cfg-activity-time');
    time.dateTime = item.at;
    row.append(time, element('span', item.ruleName), element('span', item.customerName), element('span', item.status === 'sent' ? 'Sent' : 'Failed', 'badge ' + (item.status === 'sent' ? 'complete' : 'failed')));
    return row;
  }
  async function loadActivity() {
    const version = ++activityVersion;
    if (activityController) activityController.abort();
    activityController = new AbortController();
    const list = byId('autoreply-activity-list');
    list.setAttribute('aria-busy', 'true');
    byId('autoreply-activity-refresh').disabled = true;
    message('autoreply-activity-error', '');
    message('autoreply-activity-status', 'Loading recent auto-replies…');
    try {
      const data = await api(AUTO_BASE + '/activity?limit=20', { signal: activityController.signal });
      if (version !== activityVersion) return;
      if (!data || !Array.isArray(data.items)) throw new Error('The server returned unreadable auto-reply activity. Please try again.');
      const items = data.items.map(readActivity);
      list.replaceChildren(...items.map(renderActivity));
      message('autoreply-activity-status', items.length ? '' : 'No automatic replies have been sent yet.');
    } catch (error) {
      if (version !== activityVersion || error.name === 'AbortError') return;
      message('autoreply-activity-status', '');
      message('autoreply-activity-error', 'Could not load recent auto-replies. ' + errorMessage(error));
    } finally {
      if (version === activityVersion) {
        list.setAttribute('aria-busy', 'false');
        byId('autoreply-activity-refresh').disabled = false;
      }
    }
  }
  byId('autoreply-activity-refresh').addEventListener('click', loadActivity);

  // -- Auto reply dialog --
  const autoReplyDialog = byId('autoreply-dialog');
  const arDialog = { rule: null, opener: null, saving: false, version: 0, options: [], current: null, refs: [], savedId: '', templatesRequested: false };
  function applyReplyType() {
    const template = byId('autoreply-type-template').checked;
    byId('autoreply-text-group').hidden = template;
    byId('autoreply-template-group').hidden = !template;
    byId('autoreply-text').required = !template;
    byId('autoreply-template').required = template;
    if (template && !arDialog.templatesRequested) loadAutoReplyTemplates();
  }
  function updateCooldownText() {
    const raw = byId('autoreply-cooldown').value.trim();
    const value = Number(raw);
    byId('autoreply-cooldown-text').textContent = raw && Number.isInteger(value) && value >= 1 && value <= 10080 ? 'That is ' + cooldownText(value) + '.' : '';
  }
  function renderAutoReplyParams(template, prefill) {
    arDialog.current = template;
    arDialog.refs = [];
    const body = byId('autoreply-template-body');
    body.textContent = template ? template.body : '';
    body.hidden = !template || !template.body;
    if (!template) { byId('autoreply-template-fields').replaceChildren(); return; }
    const usable = prefill && prefill.length === template.variables.length ? prefill : null;
    const fields = template.variables.map((variable, index) => {
      const saved = usable ? usable[index] : null;
      const group = element('div', undefined, 'cfg-param');
      group.append(element('span', '{{' + variable.key + '}}', 'cfg-param-label'));
      const row = element('div', undefined, 'cfg-param-row');
      const select = element('select');
      select.setAttribute('aria-label', 'Fill {{' + variable.key + '}} with');
      for (const [value, text] of AUTO_SOURCES) {
        const option = element('option', text);
        option.value = value;
        select.append(option);
      }
      select.value = saved ? saved.source : defaultTemplateSource(variable, index).replace('-', '_');
      const field = element('input');
      field.type = 'text';
      field.maxLength = 1024;
      field.autocomplete = 'off';
      field.placeholder = variable.example || 'Text to send';
      field.setAttribute('aria-label', 'Custom text for {{' + variable.key + '}}');
      field.value = saved && saved.source === 'custom' ? saved.value : '';
      const sync = () => { field.hidden = select.value !== 'custom'; field.required = select.value === 'custom'; };
      select.addEventListener('change', () => { sync(); if (select.value === 'custom') field.focus(); });
      sync();
      row.append(select, field);
      group.append(row);
      arDialog.refs.push({ select, input: field, key: variable.key });
      return group;
    });
    if (!fields.length) fields.push(element('p', 'This template has no variables.', 'hint'));
    byId('autoreply-template-fields').replaceChildren(...fields);
  }
  function fillAutoReplyTemplates(list) {
    const existing = arDialog.rule && arDialog.rule.reply.type === 'template' ? arDialog.rule.reply : null;
    const options = list.slice();
    let wanted = existing ? options.findIndex((item) => sameTemplate(item, existing)) : -1;
    if (existing && wanted < 0) {
      options.push({ name: existing.name, language: existing.language, category: '', body: '', variables: existing.params.map((param, index) => ({ key: String(index + 1), example: '' })), unavailable: true });
      wanted = options.length - 1;
    }
    arDialog.options = options;
    const select = byId('autoreply-template');
    const placeholder = element('option', 'Select a template');
    placeholder.value = '';
    select.replaceChildren(placeholder, ...options.map((item, index) => {
      const option = element('option', item.name + ' · ' + item.language + (item.unavailable ? ' (not available for sending)' : ''));
      option.value = String(index);
      return option;
    }));
    if (wanted >= 0) {
      select.value = String(wanted);
      renderAutoReplyParams(options[wanted], existing.params);
    } else {
      select.value = '';
      renderAutoReplyParams(null, null);
    }
  }
  async function loadAutoReplyTemplates() {
    const version = arDialog.version;
    arDialog.templatesRequested = true;
    const select = byId('autoreply-template');
    select.disabled = true;
    message('autoreply-template-error', '');
    byId('autoreply-template-retry').hidden = true;
    message('autoreply-template-status', 'Loading templates…');
    let list = [];
    let failed = false;
    try {
      list = (await fetchTemplateList()).filter((item) => item.sendable);
    } catch (error) {
      failed = true;
      if (version === arDialog.version) message('autoreply-template-error', error.status === 503 && error.code === 'WHATSAPP_NOT_CONFIGURED' ? 'WhatsApp templates are unavailable because WhatsApp is not configured.' : 'Could not load templates. ' + errorMessage(error));
    }
    if (version !== arDialog.version) return;
    message('autoreply-template-status', '');
    byId('autoreply-template-retry').hidden = !failed;
    fillAutoReplyTemplates(list);
    select.disabled = false;
  }
  function parseKeywords(text) {
    const seen = new Set();
    const words = [];
    for (const raw of text.split(/[\r\n,]+/)) {
      const word = raw.replace(/\s+/g, ' ').trim();
      const key = word.toLowerCase();
      if (!word || seen.has(key)) continue;
      seen.add(key);
      words.push(word);
    }
    return words;
  }
  function collectAutoReply() {
    if (!byId('autoreply-type-template').checked) {
      const text = byId('autoreply-text').value.trim();
      if (!text) return { error: 'Enter the reply text.', focus: byId('autoreply-text') };
      if (text.length > 4096) return { error: 'The reply text can be at most 4096 characters.', focus: byId('autoreply-text') };
      return { reply: { type: 'text', text } };
    }
    const template = arDialog.current;
    if (!template) return { error: 'Choose a template.', focus: byId('autoreply-template') };
    const params = [];
    for (const ref of arDialog.refs) {
      const param = { source: ref.select.value };
      if (param.source === 'custom') {
        param.value = ref.input.value.replace(/[\t\r\n]+/g, ' ').trim();
        if (!param.value) return { error: 'Enter the custom text for {{' + ref.key + '}}.', focus: ref.input };
      }
      params.push(param);
    }
    return { reply: { type: 'template', name: template.name, language: template.language, params } };
  }
  function openAutoReplyDialog(rule, opener) {
    arDialog.version++;
    arDialog.rule = rule;
    arDialog.opener = opener || null;
    arDialog.saving = false;
    arDialog.savedId = '';
    arDialog.options = [];
    arDialog.refs = [];
    arDialog.current = null;
    arDialog.templatesRequested = false;
    byId('autoreply-form').reset();
    byId('autoreply-dialog-title').textContent = rule ? 'Edit auto-reply rule' : 'Add auto-reply rule';
    byId('confirm-autoreply').textContent = rule ? 'Save changes' : 'Add rule';
    if (rule) {
      byId('autoreply-name').value = rule.name;
      byId('autoreply-match').value = rule.matchType;
      byId('autoreply-keywords').value = rule.keywords.join('\n');
      byId('autoreply-cooldown').value = String(rule.cooldownMinutes);
      byId('autoreply-enabled').checked = rule.enabled;
      byId(rule.reply.type === 'template' ? 'autoreply-type-template' : 'autoreply-type-text').checked = true;
      if (rule.reply.type === 'text') byId('autoreply-text').value = rule.reply.text;
    }
    const placeholder = element('option', 'Select a template');
    placeholder.value = '';
    byId('autoreply-template').replaceChildren(placeholder);
    byId('autoreply-template').disabled = false;
    renderAutoReplyParams(null, null);
    message('autoreply-template-status', '');
    message('autoreply-template-error', '');
    byId('autoreply-template-retry').hidden = true;
    message('autoreply-dialog-status', '');
    message('autoreply-dialog-error', '');
    byId('autoreply-fields').disabled = false;
    updateCooldownText();
    applyReplyType();
    autoReplyDialog.showModal();
    byId('autoreply-name').focus();
  }
  for (const id of ['autoreply-type-text', 'autoreply-type-template']) byId(id).addEventListener('change', applyReplyType);
  byId('autoreply-cooldown').addEventListener('input', updateCooldownText);
  byId('autoreply-template').addEventListener('change', () => {
    const value = byId('autoreply-template').value;
    renderAutoReplyParams(value === '' ? null : arDialog.options[Number(value)], null);
  });
  byId('autoreply-template-retry').addEventListener('click', loadAutoReplyTemplates);
  byId('cancel-autoreply').addEventListener('click', () => { if (!arDialog.saving) autoReplyDialog.close(); });
  autoReplyDialog.addEventListener('cancel', (event) => { if (arDialog.saving) event.preventDefault(); });
  autoReplyDialog.addEventListener('close', () => {
    arDialog.version++;
    const { opener, savedId } = arDialog;
    arDialog.opener = null;
    arDialog.rule = null;
    if (savedId) focusRow('autoreply-list', 'data-rule-id', savedId, ['edit'], 'autoreply-heading');
    else (opener && opener.isConnected ? opener : byId('autoreply-add')).focus();
  });
  byId('autoreply-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (arDialog.saving) return;
    message('autoreply-dialog-error', '');
    message('autoreply-dialog-status', '');
    const fail = (text, target) => { message('autoreply-dialog-error', text); if (target) target.focus(); };
    const name = byId('autoreply-name').value.trim();
    if (!name) return fail('Enter a name for this rule.', byId('autoreply-name'));
    const keywordBox = byId('autoreply-keywords');
    const keywords = parseKeywords(keywordBox.value);
    if (!keywords.length) return fail('Enter at least one keyword.', keywordBox);
    if (keywords.length > 20) return fail('Use at most 20 keywords; you entered ' + keywords.length + '.', keywordBox);
    const tooLong = keywords.find((word) => word.length > 100);
    if (tooLong) return fail('Each keyword can be at most 100 characters. “' + singleLine(tooLong, 30) + '” is too long.', keywordBox);
    const collected = collectAutoReply();
    if (collected.error) return fail(collected.error, collected.focus);
    const cooldownRaw = byId('autoreply-cooldown').value.trim();
    const cooldown = Number(cooldownRaw);
    if (!cooldownRaw || !Number.isInteger(cooldown) || cooldown < 1 || cooldown > 10080) return fail('The cooldown must be a whole number of minutes from 1 to 10080.', byId('autoreply-cooldown'));
    const body = { name, enabled: byId('autoreply-enabled').checked, matchType: byId('autoreply-match').value, keywords, reply: collected.reply, cooldownMinutes: cooldown };
    const target = arDialog.rule;
    arDialog.saving = true;
    byId('autoreply-fields').disabled = true;
    message('autoreply-dialog-status', 'Saving rule…');
    cancelAutoReplyLoad();
    try {
      const data = target
        ? await api(AUTO_BASE + '/' + encodeURIComponent(target.id), { method: 'PATCH', body: JSON.stringify(body) })
        : await api(AUTO_BASE, { method: 'POST', body: JSON.stringify(body) });
      const saved = readAutoReply(data && data.rule);
      arDialog.savedId = saved.id;
      if (autoReplies && target) {
        autoReplies = autoReplies.map((item) => (item.id === saved.id ? saved : item));
        renderAutoReplies();
      } else {
        if (autoReplies) { autoReplies = autoReplies.concat(saved); renderAutoReplies(); }
        loadAutoReplies();
      }
      autoReplyDialog.close();
      message('autoreply-status', (target ? 'Saved ' : 'Added ') + saved.name + '.');
    } catch (failure) {
      message('autoreply-dialog-status', '');
      message('autoreply-dialog-error', errorMessage(failure));
    } finally {
      arDialog.saving = false;
      byId('autoreply-fields').disabled = false;
      if (autoReplyDialog.open) byId('confirm-autoreply').focus();
    }
  });

  // -- Quick messages --
  function renderQuickMessage(item) {
    const card = element('article', undefined, 'management-card');
    card.dataset.quickId = item.id;
    const text = element('div');
    text.append(element('h4', item.title, 'cfg-rule-name'), element('p', singleLine(item.text, 300), 'cfg-quick-text'));
    const actions = element('div', undefined, 'actions');
    const edit = button('Edit', () => openQuickDialog(item, edit));
    edit.dataset.action = 'edit';
    edit.setAttribute('aria-label', 'Edit ' + item.title);
    const remove = button('Delete', () => deleteQuick(item, remove), 'secondary delete-button');
    remove.dataset.action = 'delete';
    remove.setAttribute('aria-label', 'Delete ' + item.title);
    actions.append(edit, remove);
    const top = element('div', undefined, 'management-top');
    top.append(text, actions);
    card.append(top);
    return card;
  }
  function renderQuickConfig() {
    const list = byId('quick-list');
    const items = quickState.items;
    const loading = Boolean(quickState.promise) && !items;
    const active = document.activeElement;
    const row = active && list.contains(active) ? active.closest('[data-quick-id]') : null;
    const keep = row ? { id: row.dataset.quickId, action: active.dataset.action || 'edit' } : null;
    if (loading) message('quick-status', 'Loading quick messages…');
    else if (quickLoadingShown) message('quick-status', '');
    quickLoadingShown = loading;
    message('quick-error', quickState.error ? 'Could not load quick messages. ' + quickState.error : '');
    byId('quick-retry').hidden = !quickState.error;
    list.setAttribute('aria-busy', String(loading));
    if (!items) list.replaceChildren();
    else if (!items.length) list.replaceChildren(emptyState('No quick messages yet', 'Add ready-made texts that employees can insert into a chat.'));
    else list.replaceChildren(...items.map(renderQuickMessage));
    if (keep) focusRow('quick-list', 'data-quick-id', keep.id, [keep.action, 'edit'], 'quick-add');
  }
  quickSubscribers.add(renderQuickConfig);
  renderQuickConfig();
  byId('quick-retry').addEventListener('click', () => loadQuickMessages(true));
  byId('quick-add').addEventListener('click', (event) => openQuickDialog(null, event.currentTarget));
  function deleteQuick(item, opener) {
    openConfigDelete({
      title: 'Delete this quick message?',
      description: 'Employees will no longer be able to insert it into chats. Messages already sent are not affected. This cannot be undone.',
      name: item.title + ' · ' + singleLine(item.text, 120),
      confirmLabel: 'Delete quick message',
      cancelLabel: 'Keep quick message',
      opener,
      run: async () => {
        await api(QUICK_BASE + '/' + encodeURIComponent(item.id), { method: 'DELETE', body: '{}' });
        if (quickState.items) setQuickItems(quickState.items.filter((other) => other.id !== item.id));
        else loadQuickMessages(true);
        message('quick-status', 'Deleted ' + item.title + '.');
      },
      after: () => byId('quick-heading').focus()
    });
  }

  // -- Template images: default header file for templates with an image, video or document header --
  const tplImg = { templates: null, images: null, loading: false, token: 0, busy: false, target: null };
  function readTemplateImage(item) {
    if (!item || typeof item.templateName !== 'string' || typeof item.attachmentId !== 'string') return null;
    return {
      templateName: item.templateName,
      attachmentId: item.attachmentId,
      kind: ['image', 'video', 'document'].includes(item.kind) ? item.kind : 'image',
      fileName: typeof item.fileName === 'string' ? item.fileName : '',
      size: Number.isFinite(item.size) ? item.size : 0
    };
  }
  // Reads templates and defaults together. The list is drawn from the templates; defaults whose template is gone are still shown so they can be removed.
  function renderTemplateCache(data) {
    const count = data && Number.isFinite(data.count) ? data.count : 0;
    if (!data || !data.fetchedAt) {
      message('tplcache-info', 'No templates cached yet. They are loaded from WhatsApp the first time they are needed, or when you refresh.');
      return;
    }
    message('tplcache-info', count + ' ' + plural(count, 'template', 'templates') + ' cached, last refreshed ' + dateText(data.fetchedAt) + ' (cached for up to 7 days)' + (data.stale ? '. This copy is out of date.' : '.'));
  }
  async function loadTemplateCache() {
    if (!whatsappAvailable()) return;
    try {
      renderTemplateCache(await api('/whatsapp/templates/cache'));
    } catch (error) {
      message('tplcache-info', 'Could not read the template cache. ' + errorMessage(error));
    }
  }
  let tplCacheBusy = false;
  byId('tplcache-refresh').addEventListener('click', async () => {
    if (tplCacheBusy) return;
    tplCacheBusy = true;
    const button = byId('tplcache-refresh');
    button.disabled = true;
    message('tplcache-error', '');
    message('tplcache-status', 'Refreshing templates…');
    try {
      const data = await api('/whatsapp/templates/refresh', { method: 'POST' });
      const count = data && Number.isFinite(data.count) ? data.count : 0;
      renderTemplateCache({ count, fetchedAt: data && data.fetchedAt, stale: false });
      message('tplcache-status', 'Refreshed: ' + count + ' ' + plural(count, 'template', 'templates') + ' found.');
      templateState.loadedAt = 0;
      loadTemplateImages();
    } catch (error) {
      message('tplcache-status', '');
      message('tplcache-error', error.status === 429 ? 'Templates were refreshed a moment ago. Try again in a few seconds.'
        : error.status === 503 ? 'WhatsApp is not configured, so templates cannot be refreshed.'
        : 'Templates could not be refreshed from WhatsApp. Try again in a moment.');
    } finally {
      tplCacheBusy = false;
      button.disabled = false;
    }
  });
  async function loadTemplateImages() {
    if (tplImg.loading || !whatsappAvailable()) return;
    const token = ++tplImg.token;
    tplImg.loading = true;
    message('tplimg-error', '');
    message('tplimg-status', 'Loading templates…');
    byId('tplimg-retry').hidden = true;
    byId('tplimg-list').setAttribute('aria-busy', 'true');
    const [templates, images] = await Promise.allSettled([api('/whatsapp/templates'), api('/whatsapp/template-images')]);
    if (token !== tplImg.token) return;
    tplImg.loading = false;
    byId('tplimg-list').setAttribute('aria-busy', 'false');
    message('tplimg-status', '');
    const problems = [];
    tplImg.templates = null;
    tplImg.images = null;
    if (templates.status === 'fulfilled') {
      const data = templates.value;
      if (data && Array.isArray(data.items)) tplImg.templates = data.items.map(readTemplate).filter(Boolean).filter(templateNeedsHeader);
      else problems.push('The server returned unreadable templates. Please try again.');
    } else {
      const reason = templates.reason;
      problems.push(reason && reason.status === 503 && reason.code === 'WHATSAPP_NOT_CONFIGURED' ? 'WhatsApp templates are unavailable because WhatsApp is not configured.' : 'Could not load templates. ' + errorMessage(reason));
    }
    if (images.status === 'fulfilled' && images.value && Array.isArray(images.value.items)) tplImg.images = images.value.items.map(readTemplateImage).filter(Boolean);
    else problems.push('Could not load the default images. ' + (images.status === 'rejected' ? errorMessage(images.reason) : 'The server returned an unreadable list.'));
    message('tplimg-error', problems.join(' '));
    byId('tplimg-retry').hidden = !problems.length;
    renderTemplateImages();
  }
  function tplImgRows() {
    if (!tplImg.images) return [];
    const rows = (tplImg.templates || []).map((template) => ({ templateName: template.name, language: template.language, format: template.headerFormat, image: tplImg.images.find((item) => item.templateName === template.name) || null }));
    for (const image of tplImg.images) {
      if (!rows.some((row) => row.templateName === image.templateName)) rows.push({ templateName: image.templateName, language: '', format: image.kind.toUpperCase(), image });
    }
    return rows;
  }
  function renderTemplateImages() {
    const list = byId('tplimg-list');
    const active = document.activeElement;
    const keep = active && list.contains(active) && active.closest('[data-template-name]') ? { name: active.closest('[data-template-name]').dataset.templateName, action: active.dataset.action || 'choose' } : null;
    const rows = tplImgRows();
    if (!tplImg.images) list.replaceChildren();
    else if (!rows.length) list.replaceChildren(emptyState('No templates with a media header', tplImg.templates ? 'Templates with an image, video or document header will appear here once Meta approves them.' : 'Templates could not be loaded, so none can be listed.'));
    else list.replaceChildren(...rows.map(renderTemplateImageRow));
    if (keep) focusRow('tplimg-list', 'data-template-name', keep.name, [keep.action, 'choose'], 'tplimg-refresh');
  }
  function renderTemplateImageRow(row) {
    const card = element('article', undefined, 'management-card');
    card.dataset.templateName = row.templateName;
    const kind = row.format.toLowerCase();
    const noun = kind === 'image' ? 'image' : kind === 'video' ? 'video' : 'file';
    const thumb = element('span', undefined, 'tplimg-thumb');
    if (row.image && kind === 'image') {
      const preview = document.createElement('img');
      preview.alt = 'Default image for ' + row.templateName;
      preview.loading = 'lazy';
      preview.src = '/v1/admin/whatsapp/templates/' + encodeURIComponent(row.templateName) + '/header-image?v=' + encodeURIComponent(row.image.attachmentId);
      thumb.append(preview);
    } else if (row.image) {
      thumb.append(attachmentThumb({ kind, attachmentId: '' }, 'tplimg-icon'));
    } else {
      thumb.append(element('span', 'Not set', 'tplimg-none'));
    }
    const text = element('div');
    text.append(element('h4', row.templateName + (row.language ? ' · ' + row.language : ''), 'cfg-rule-name'), element('p', row.image ? (row.image.fileName || 'Default ' + noun) + (row.image.size ? ' · ' + waFileSize(row.image.size) : '') : 'No default ' + noun + ' yet. Senders must choose one every time.', 'cfg-quick-text'));
    const actions = element('div', undefined, 'actions');
    const choose = button((row.image ? 'Replace ' : 'Choose ') + noun + '…', () => {
      tplImg.target = row;
      const input = byId('tplimg-file');
      input.accept = attachAccept([kind]);
      input.click();
    }, row.image ? 'secondary' : '');
    choose.dataset.action = 'choose';
    choose.disabled = tplImg.busy;
    choose.setAttribute('aria-label', (row.image ? 'Replace default ' : 'Choose default ') + noun + ' for ' + row.templateName);
    actions.append(choose);
    if (row.image) {
      const remove = button('Remove', () => removeTemplateImage(row, remove), 'secondary delete-button');
      remove.dataset.action = 'remove';
      remove.disabled = tplImg.busy;
      remove.setAttribute('aria-label', 'Remove default ' + noun + ' for ' + row.templateName);
      actions.append(remove);
    }
    const top = element('div', undefined, 'management-top');
    top.append(thumb, text, actions);
    card.append(top);
    return card;
  }
  function removeTemplateImage(row, opener) {
    openConfigDelete({
      title: 'Remove the default image?',
      description: 'Senders will have to choose a file every time they send this template. Messages already sent are not affected.',
      name: row.templateName + (row.language ? ' · ' + row.language : ''),
      confirmLabel: 'Remove default',
      cancelLabel: 'Keep default',
      opener,
      run: async () => {
        await api('/whatsapp/template-images/' + encodeURIComponent(row.templateName), { method: 'DELETE', body: '{}' });
        if (tplImg.images) tplImg.images = tplImg.images.filter((item) => item.templateName !== row.templateName);
        templateState.templates = null;
        renderTemplateImages();
        message('tplimg-status', 'Removed the default for ' + row.templateName + '.');
      },
      after: () => focusRow('tplimg-list', 'data-template-name', row.templateName, ['choose'], 'tplimg-refresh')
    });
  }
  byId('tplimg-file').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    const row = tplImg.target;
    tplImg.target = null;
    if (!file || !row || tplImg.busy) return;
    const kind = row.format.toLowerCase();
    message('tplimg-status', '');
    const problem = attachProblem(file, [kind]);
    if (problem) { message('tplimg-error', problem); return; }
    message('tplimg-error', '');
    tplImg.busy = true;
    renderTemplateImages();
    message('tplimg-status', 'Uploading…');
    try {
      const uploaded = await uploadAttachment(file);
      if (uploaded.kind !== kind) throw new Error('The uploaded file is not a ' + kind + '.');
      const data = await api('/whatsapp/template-images/' + encodeURIComponent(row.templateName), { method: 'PUT', body: JSON.stringify({ attachmentId: uploaded.attachmentId }) });
      const saved = readTemplateImage(data && data.item);
      if (!saved) throw new Error('The server returned an unreadable result. Refresh to see the current default.');
      tplImg.images = (tplImg.images || []).filter((item) => item.templateName !== saved.templateName).concat(saved);
      templateState.templates = null;
      message('tplimg-status', 'Saved the default for ' + row.templateName + '.');
    } catch (error) {
      message('tplimg-status', '');
      message('tplimg-error', 'Could not save the default. ' + errorMessage(error));
    } finally {
      tplImg.busy = false;
      renderTemplateImages();
    }
  });
  byId('tplimg-retry').addEventListener('click', loadTemplateImages);
  byId('tplimg-refresh').addEventListener('click', loadTemplateImages);

  const quickDialog = byId('quick-dialog');
  const quickEdit = { item: null, opener: null, saving: false, savedId: '' };
  function openQuickDialog(item, opener) {
    quickEdit.item = item;
    quickEdit.opener = opener || null;
    quickEdit.saving = false;
    quickEdit.savedId = '';
    byId('quick-form').reset();
    byId('quick-dialog-title').textContent = item ? 'Edit quick message' : 'Add quick message';
    byId('confirm-quick').textContent = item ? 'Save changes' : 'Add quick message';
    if (item) {
      byId('quick-title').value = item.title;
      byId('quick-text').value = item.text;
    }
    message('quick-dialog-status', '');
    message('quick-dialog-error', '');
    byId('quick-fields').disabled = false;
    quickDialog.showModal();
    byId('quick-title').focus();
  }
  byId('cancel-quick').addEventListener('click', () => { if (!quickEdit.saving) quickDialog.close(); });
  quickDialog.addEventListener('cancel', (event) => { if (quickEdit.saving) event.preventDefault(); });
  quickDialog.addEventListener('close', () => {
    const { opener, savedId } = quickEdit;
    quickEdit.opener = null;
    quickEdit.item = null;
    if (savedId) focusRow('quick-list', 'data-quick-id', savedId, ['edit'], 'quick-add');
    else (opener && opener.isConnected ? opener : byId('quick-add')).focus();
  });
  byId('quick-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (quickEdit.saving) return;
    message('quick-dialog-error', '');
    message('quick-dialog-status', '');
    const title = byId('quick-title').value.trim();
    const text = byId('quick-text').value.trim();
    if (!title || title.length > 80) { message('quick-dialog-error', 'Enter a title between 1 and 80 characters.'); byId('quick-title').focus(); return; }
    if (!text || text.length > 4096) { message('quick-dialog-error', 'Enter a message between 1 and 4096 characters.'); byId('quick-text').focus(); return; }
    const target = quickEdit.item;
    quickEdit.saving = true;
    byId('quick-fields').disabled = true;
    message('quick-dialog-status', 'Saving quick message…');
    try {
      const data = target
        ? await api(QUICK_BASE + '/' + encodeURIComponent(target.id), { method: 'PATCH', body: JSON.stringify({ title, text }) })
        : await api(QUICK_BASE, { method: 'POST', body: JSON.stringify({ title, text }) });
      const saved = readQuickMessage(data && data.message);
      if (!saved) throw new Error('The server returned an unreadable quick message. Please refresh.');
      quickEdit.savedId = saved.id;
      if (quickState.items) setQuickItems(quickState.items.filter((other) => other.id !== saved.id).concat(saved));
      else loadQuickMessages(true);
      quickDialog.close();
      message('quick-status', (target ? 'Saved ' : 'Added ') + saved.title + '.');
    } catch (failure) {
      message('quick-dialog-status', '');
      message('quick-dialog-error', errorMessage(failure));
    } finally {
      quickEdit.saving = false;
      byId('quick-fields').disabled = false;
      if (quickDialog.open) byId('confirm-quick').focus();
    }
  });

  // ---- Config: features, integrations and import (values come from /v1/admin/settings; secrets are write-only) ----
  const features = { customers: true, whatsapp: true, webMethods: [] };
  let featuresLoaded = false;
  const settingsState = { data: null, generatedToken: '', importedNote: '' };
  const SAVED_TEXT = { database: 'Saved (database)', deployment: 'Saved (deployment)' };
  const PUSH_PACKAGE = 'com.microorganics.calltracker';
  function whatsappAvailable() { return features.customers && features.whatsapp; }
  function tabAvailable(name) {
    if (name === 'customers' || name === 'ai-calls' || name === 'scheduler') return features.customers;
    if (name === 'whatsapp') return whatsappAvailable();
    return true;
  }
  function selectConfigSection(name, focus) {
    for (const item of configNavItems) {
      const active = item.dataset.section === name;
      if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
      byId('config-section-' + item.dataset.section).hidden = !active;
    }
    if (focus) byId('config-' + name + '-heading').focus();
    if (name === 'voice') voiceLoad();
    if (name === 'automation' && !automationRules) loadAutomationRules();
  }
  function applyFeatures() {
    for (const name of ['customers', 'ai-calls', 'scheduler', 'whatsapp']) byId(name + '-tab').hidden = !tabAvailable(name);
    document.body.dataset.customers = features.customers ? 'on' : 'off';
    byId('config-nav-whatsapp').hidden = !whatsappAvailable();
    byId('config-nav-voice').hidden = !features.customers;
    byId('config-nav-automation').hidden = !features.customers;
    if (!features.customers && !byId('config-section-voice').hidden) selectConfigSection('features', false);
    if (!features.customers && !byId('config-section-automation').hidden) selectConfigSection('features', false);
    byId('tplimg-panel').hidden = !whatsappAvailable();
    byId('tplcache-panel').hidden = !whatsappAvailable();
    byId('dhandler-panel').hidden = !whatsappAvailable();
    if (!whatsappAvailable() && !byId('config-section-whatsapp').hidden) selectConfigSection('features', false);
    if (activeTab && !tabAvailable(activeTab)) { location.hash = 'call-history'; showTab(); }
    if (activityOpened && activityLinks !== features.customers) activityLog.load(true);
  }
  async function loadFeatures() {
    try {
      const data = await api('/features');
      features.customers = data.customers === true;
      features.whatsapp = data.whatsapp === true;
      const webMethods = Array.isArray(data.employeeWebMethods) ? data.employeeWebMethods : [];
      const webChanged = webMethods.join() !== features.webMethods.join();
      features.webMethods = webMethods;
      if (webChanged && employeesLoaded) employeeList.load(true);
    } catch { return; }
    featuresLoaded = true;
    applyFeatures();
    if (whatsappAvailable()) { loadSendState(); refreshUnread(); if (!liveTimer) pollLive(); }
  }

  function note(node, text) {
    if (!node) return;
    node.textContent = text;
    node.hidden = !text;
  }
  function extLink(text, href) {
    const link = element('a', text);
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }
  function stepsBlock(title, items) {
    const box = element('section', undefined, 'panel cfg-block cfg-steps');
    box.setAttribute('aria-label', title);
    box.append(element('h3', title));
    const list = element('ol');
    for (const item of items) {
      const li = element('li');
      li.append(...(Array.isArray(item) ? item : [item]));
      list.append(li);
    }
    box.append(list);
    return box;
  }
  function formPanel(title, intro) {
    const box = element('section', undefined, 'panel cfg-block');
    box.append(element('h3', title));
    if (intro) box.append(element('p', intro, 'muted'));
    return box;
  }
  function settingsPage(name, bodyId) {
    const body = byId(bodyId);
    body.replaceChildren();
    const ui = { name, body, busy: false, buttons: [] };
    ui.status = element('p', undefined, 'cfg-status');
    ui.status.id = 'settings-' + name + '-status';
    ui.status.setAttribute('role', 'status');
    ui.status.setAttribute('aria-live', 'polite');
    ui.error = element('p', undefined, 'error-text');
    ui.error.id = 'settings-' + name + '-error';
    ui.error.setAttribute('role', 'alert');
    ui.error.hidden = true;
    return ui;
  }
  function settingsButton(ui, text, onClick, secondary) {
    const b = element('button', text, secondary ? 'secondary' : undefined);
    b.type = 'button';
    if (onClick) b.addEventListener('click', onClick);
    ui.buttons.push(b);
    return b;
  }
  async function runSetting(ui, button, pending, work) {
    if (ui.busy) return;
    ui.busy = true;
    const label = button.textContent;
    for (const b of ui.buttons) b.disabled = true;
    button.textContent = pending;
    note(ui.error, '');
    note(ui.status, '');
    try { await work(); }
    catch (error) { note(byId(ui.error.id) || ui.error, errorMessage(error)); }
    finally {
      ui.busy = false;
      for (const b of ui.buttons) b.disabled = false;
      button.textContent = label;
    }
  }
  function textField(ui, key, labelText, value, options = {}) {
    const label = element('label', labelText);
    const input = element(options.multiline ? 'textarea' : 'input');
    input.id = 'set-' + ui.name + '-' + key;
    input.name = key;
    if (!options.multiline) input.type = options.type || 'text';
    input.value = value || '';
    input.autocomplete = 'off';
    input.spellcheck = false;
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.inputMode) input.inputMode = options.inputMode;
    if (options.pattern) { input.pattern = options.pattern; input.title = options.title || ''; }
    if (options.step) input.step = options.step;
    if (options.rows) input.rows = options.rows;
    label.append(input);
    if (options.hint) {
      const hint = element('span', options.hint, 'hint');
      hint.id = input.id + '-hint';
      input.setAttribute('aria-describedby', hint.id);
      label.append(hint);
    }
    return { node: label, input, value: () => input.value.trim() };
  }
  function selectField(ui, key, labelText, value, choices) {
    const label = element('label', labelText);
    const select = element('select');
    select.id = 'set-' + ui.name + '-' + key;
    for (const [v, text] of choices) {
      const option = element('option', text);
      option.value = v;
      select.append(option);
    }
    select.value = value;
    label.append(select);
    return { node: label, input: select, value: () => select.value };
  }
  function switchField(ui, key, labelText, checked) {
    const label = element('label', undefined, 'cfg-switch');
    const input = element('input');
    input.type = 'checkbox';
    input.id = 'set-' + ui.name + '-' + key;
    input.checked = checked === true;
    label.append(input, element('span', labelText));
    return { node: label, input, value: () => input.checked };
  }
  // Write-only secret: never shows or prefills a stored value. value() is undefined (unchanged), a string (replace) or null (clear).
  function secretField(ui, key, labelText, info, options = {}) {
    const id = 'set-' + ui.name + '-' + key;
    const wrap = element('div', undefined, 'cfg-secret');
    const labelNode = element('label', labelText);
    labelNode.htmlFor = id;
    const stateNode = element('span', undefined, 'cfg-secret-state');
    stateNode.setAttribute('role', 'status');
    stateNode.setAttribute('aria-live', 'polite');
    const input = element(options.multiline ? 'textarea' : 'input');
    input.id = id;
    input.name = key;
    if (!options.multiline) input.type = 'password';
    else input.rows = 5;
    input.autocomplete = options.multiline ? 'off' : 'new-password';
    input.spellcheck = false;
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.hint) {
      const hint = element('span', options.hint, 'hint');
      hint.id = id + '-hint';
      input.setAttribute('aria-describedby', hint.id);
      wrap.hintNode = hint;
    }
    const row = element('div', undefined, 'actions');
    const field = { mode: info.set ? 'keep' : 'replace' };
    function make(text, mode) {
      const b = element('button', text, 'secondary');
      b.type = 'button';
      b.addEventListener('click', () => {
        field.mode = mode;
        if (mode !== 'replace') input.value = '';
        render();
        if (mode === 'replace') input.focus();
      });
      ui.buttons.push(b);
      return b;
    }
    function render() {
      row.replaceChildren();
      const isSet = info.set === true;
      input.hidden = field.mode !== 'replace';
      if (field.mode === 'keep') {
        stateNode.textContent = (SAVED_TEXT[info.source] || 'Saved') + (typeof info.hint === 'string' && info.hint ? ': ' + info.hint : '');
        const replace = make('Replace', 'replace');
        replace.setAttribute('aria-label', 'Replace ' + labelText);
        row.append(replace);
        if (info.source !== 'deployment') {
          const clear = make('Clear', 'clear');
          clear.setAttribute('aria-label', 'Clear ' + labelText);
          row.append(clear);
        }
      } else if (field.mode === 'clear') {
        stateNode.textContent = 'Will be cleared when you save';
        row.append(make('Undo', 'keep'));
      } else {
        stateNode.textContent = isSet ? 'Enter the new value' : 'Not set';
        if (isSet) row.append(make('Cancel', 'keep'));
      }
      for (const extra of options.extra || []) row.append(extra);
    }
    wrap.append(labelNode, stateNode, input);
    if (wrap.hintNode) wrap.append(wrap.hintNode);
    if (options.file) {
      const pick = element('input');
      pick.type = 'file';
      pick.accept = options.file.accept;
      pick.setAttribute('aria-label', options.file.label);
      pick.addEventListener('change', async () => {
        const file = pick.files && pick.files[0];
        pick.value = '';
        if (!file) return;
        try {
          if (file.size > 100000) throw new Error('That file is too large.');
          input.value = await file.text();
          field.mode = 'replace';
          render();
          input.dispatchEvent(new Event('input'));
        } catch (error) { note(ui.error, errorMessage(error)); }
      });
      const fileRow = element('label', options.file.label, 'cfg-file');
      fileRow.append(pick);
      wrap.append(fileRow);
    }
    wrap.append(row);
    render();
    return {
      node: wrap,
      input,
      value: () => {
        if (field.mode === 'clear') return null;
        if (field.mode === 'replace' && input.value.trim()) return input.value.trim();
        return undefined;
      }
    };
  }
  function copyField(ui, key, labelText, value, hint) {
    const label = element('label', labelText);
    const input = element('input');
    input.id = 'set-' + ui.name + '-' + key;
    input.readOnly = true;
    input.value = value;
    label.append(input);
    const state = element('span', undefined, 'cfg-copy-state');
    state.setAttribute('role', 'status');
    state.setAttribute('aria-live', 'polite');
    const button = element('button', 'Copy', 'secondary');
    button.type = 'button';
    button.setAttribute('aria-label', 'Copy ' + labelText);
    button.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(value); state.textContent = 'Copied.'; }
      catch { input.focus(); input.select(); state.textContent = 'Press Ctrl+C or Cmd+C to copy the selected text.'; }
    });
    const row = element('div', undefined, 'cfg-copy');
    row.append(label, button, state);
    if (hint) row.append(element('span', hint, 'hint'));
    return row;
  }
  // A value fixed by the deployment: shown as text to paste elsewhere, never as a field to edit.
  function fixedValue(ui, key, labelText, value, note) {
    const wrap = element('div', undefined, 'cfg-fixed');
    wrap.append(element('p', labelText, 'cfg-fixed-label'));
    const code = element('code', value);
    code.id = 'set-' + ui.name + '-' + key;
    const state = element('span', undefined, 'cfg-copy-state');
    state.setAttribute('role', 'status');
    state.setAttribute('aria-live', 'polite');
    const button = element('button', 'Copy', 'secondary');
    button.type = 'button';
    button.setAttribute('aria-label', 'Copy ' + labelText);
    button.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(value); state.textContent = 'Copied.'; }
      catch { const range = document.createRange(); range.selectNodeContents(code); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); state.textContent = 'Press Ctrl+C or Cmd+C to copy the selected text.'; }
    });
    const row = element('div', undefined, 'cfg-copy');
    row.append(code, button, state);
    wrap.append(row);
    if (note) wrap.append(element('p', note, 'hint'));
    return wrap;
  }
  function fieldGrid(...nodes) {
    const grid = element('div', undefined, 'filter-grid cfg-grid');
    grid.append(...nodes.map((n) => n.node || n));
    return grid;
  }
  function actionRow(ui, ...buttons) {
    const row = element('div', undefined, 'actions cfg-save');
    row.append(...buttons);
    return row;
  }
  function settingsForm(ui, onSubmit) {
    const form = element('form');
    form.id = 'settings-' + ui.name + '-form';
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const submit = form.querySelector('button[type=submit]');
      runSetting(ui, submit, 'Saving…', async () => { await onSubmit(); });
    });
    return form;
  }
  function saveButton(ui) {
    const b = element('button', 'Save');
    b.type = 'submit';
    ui.buttons.push(b);
    return b;
  }
  function blankToNull(value) { return value === '' ? null : value; }

  async function putSettings(name, payload, reloadAll) {
    const res = await api('/settings/' + name, { method: 'PUT', body: JSON.stringify(payload) });
    await loadSettings(reloadAll ? undefined : name);
    return res;
  }
  async function loadSettings(only) {
    let data;
    try { data = await api('/settings'); }
    catch (error) {
      message('config-settings-error', 'Could not load settings. ' + errorMessage(error));
      return;
    }
    message('config-settings-error', '');
    settingsState.data = data;
    renderSettings(only);
  }
  function settingsSection(name) {
    return settingsState.data && settingsState.data.settings ? settingsState.data.settings[name] || {} : {};
  }
  // Default handler card: the select lists active employees (managers marked); an inactive saved one stays visible with a warning.
  const dhandler = { saved: '' };
  function renderDefaultHandler() {
    const select = byId('dhandler-select');
    const saved = settingsSection('whatsapp').defaultHandler;
    const savedId = saved && typeof saved.id === 'string' ? saved.id : '';
    const keep = select.dataset.touched === 'yes' ? select.value : savedId;
    dhandler.saved = savedId;
    const none = element('option', 'No default (leave unassigned)');
    none.value = '';
    const options = [none];
    const people = Array.from(employees.values()).filter((employee) => employee.active || employee.id === savedId)
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const employee of people) {
      const option = element('option', employee.name + (employee.role === 'manager' ? ' (manager)' : '') + (employee.active ? '' : ' (inactive)'));
      option.value = employee.id;
      options.push(option);
    }
    if (savedId && !people.some((employee) => employee.id === savedId)) {
      const option = element('option', (saved && typeof saved.name === 'string' ? saved.name : 'Unknown employee') + (saved && saved.active === false ? ' (inactive)' : ''));
      option.value = savedId;
      options.push(option);
    }
    select.replaceChildren(...options);
    select.value = Array.from(select.options).some((option) => option.value === keep) ? keep : savedId;
    byId('dhandler-warning').hidden = !(saved && saved.active === false);
  }
  byId('dhandler-select').addEventListener('change', () => { byId('dhandler-select').dataset.touched = 'yes'; });
  byId('dhandler-save').addEventListener('click', async () => {
    const button = byId('dhandler-save');
    const select = byId('dhandler-select');
    button.disabled = true;
    message('dhandler-error', '');
    message('dhandler-status', 'Saving…');
    try {
      await putSettings('whatsapp', { defaultHandlerId: select.value || null });
      delete select.dataset.touched;
      renderDefaultHandler();
      message('dhandler-status', 'Saved.');
    } catch (error) {
      message('dhandler-status', '');
      message('dhandler-error', error.code === 'invalid_employee' ? 'Choose an active employee.' : 'Could not save the default handler. ' + errorMessage(error));
    } finally {
      button.disabled = false;
    }
  });
  function renderSettings(only) {
    renderImportBanner();
    if (!only || only === 'whatsapp') { defaultHandlerShown = true; renderDefaultHandler(); }
    const pages = { features: renderFeaturesPage, whatsapp: renderWhatsappPage, email: renderEmailPage, push: renderPushPage, employeeWeb: renderWebPage, activity: renderActivityLogPage };
    for (const [name, render] of Object.entries(pages)) if (!only || only === name) render();
  }

  function renderImportBanner() {
    const deployment = settingsState.data && settingsState.data.deployment;
    const list = deployment && Array.isArray(deployment.importable) ? deployment.importable : [];
    const banner = byId('config-import-banner');
    banner.hidden = !list.length && !settingsState.importedNote;
    byId('config-import-fields').textContent = list.length ? 'Found: ' + list.join(', ') : '';
    byId('config-import-fields').hidden = !list.length;
    byId('config-import-button').hidden = !list.length;
    note(byId('config-import-status'), settingsState.importedNote);
  }
  byId('config-import-button').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true;
    message('config-import-error', '');
    try {
      const result = await api('/settings/import-deployment', { method: 'POST' });
      const count = Array.isArray(result.imported) ? result.imported.length : 0;
      settingsState.importedNote = 'Imported ' + count + (count === 1 ? ' setting' : ' settings') + '. The old Worker secrets can now be deleted; they are no longer needed.';
      await loadSettings();
      loadFeatures();
    } catch (error) {
      message('config-import-error', errorMessage(error));
    } finally { button.disabled = false; }
  });

  function renderFeaturesPage() {
    const ui = settingsPage('features', 'settings-features-body');
    const current = settingsSection('features');
    ui.body.append(stepsBlock('How to turn features on', [
      'Turn on Customers to keep a customer directory and link calls to customers.',
      'Turn on WhatsApp Business to chat with customers. It needs Customers, so it is switched off whenever Customers is off.',
      'Click Save. Then open WhatsApp Business in the left menu to connect your number.'
    ]));
    const customers = switchField(ui, 'customers', 'Customers', current.customers);
    const whatsapp = switchField(ui, 'whatsapp', 'WhatsApp Business', current.whatsapp);
    function sync() {
      if (!customers.input.checked) whatsapp.input.checked = false;
      whatsapp.input.disabled = !customers.input.checked;
    }
    customers.input.addEventListener('change', sync);
    sync();
    const form = settingsForm(ui, async () => {
      await putSettings('features', { customers: customers.value(), whatsapp: customers.value() && whatsapp.value() }, true);
      await loadFeatures();
      note(byId(ui.status.id), 'Saved.');
    });
    const panel = formPanel('Features');
    panel.append(customers.node, whatsapp.node, element('p', 'WhatsApp Business requires Customers.', 'hint'));
    form.append(panel, actionRow(ui, saveButton(ui)), ui.status, ui.error);
    ui.body.append(form);
  }

  function renderWhatsappPage() {
    const ui = settingsPage('whatsapp', 'settings-whatsapp-body');
    const current = settingsSection('whatsapp');
    const callback = location.origin + '/v1/webhooks/whatsapp';
    if (!whatsappAvailable()) ui.body.append(element('p', 'WhatsApp Business is turned off. Turn it on under Features to use these settings.', 'notice'));
    ui.body.append(stepsBlock('Set up WhatsApp Business', [
      ['Open ', extLink('developers.facebook.com', 'https://developers.facebook.com/apps'), ', create an app of type Business and add the WhatsApp product.'],
      'In WhatsApp > API Setup, add your phone number to a WhatsApp Business Account and verify it with the code Meta sends.',
      'In Meta Business Settings > Users > System users, add a system user, assign it your app and WhatsApp account, then click Generate token. Set expiry to Never and tick whatsapp_business_management and whatsapp_business_messaging. Paste the token below.',
      'Copy the Phone number ID and WhatsApp Business Account ID from WhatsApp > API Setup, and the App ID and App secret from App settings > Basic. Paste them below.',
      'Click Generate verify token below. In WhatsApp > Configuration, click Edit under Webhook, paste the callback URL and the verify token, then click Verify and save.',
      'Under Webhook fields, subscribe to messages.',
      'Click Save, then Test connection. Before real customers can message you, add a privacy policy URL, app icon and category in App settings > Basic and switch the app to Live.'
    ]));
    const phone = textField(ui, 'phoneNumberId', 'Phone number ID', current.phoneNumberId, { inputMode: 'numeric', pattern: '[0-9]+', title: 'Digits only' });
    const waba = textField(ui, 'wabaId', 'WhatsApp Business Account ID', current.wabaId, { inputMode: 'numeric', pattern: '[0-9]+', title: 'Digits only' });
    const app = textField(ui, 'appId', 'App ID', current.appId, { inputMode: 'numeric', pattern: '[0-9]+', title: 'Digits only' });
    const version = textField(ui, 'graphVersion', 'Graph API version', current.graphVersion, { placeholder: 'v23.0', pattern: 'v[0-9]+\\.[0-9]+', title: 'For example v23.0' });
    const token = secretField(ui, 'token', 'Access token', current.token || {}, { hint: 'System user token. Stored encrypted and never shown again.' });
    const appSecret = secretField(ui, 'appSecret', 'App secret', current.appSecret || {}, { hint: 'Used to verify that webhooks come from Meta.' });
    const generate = settingsButton(ui, 'Generate verify token', null, true);
    generate.id = 'settings-whatsapp-generate';
    const verify = secretField(ui, 'verifyToken', 'Verify token', current.verifyToken || {}, { hint: 'Any secret string. Generate one, or paste your own.', extra: [generate] });
    function payload() {
      const body = {
        phoneNumberId: blankToNull(phone.value()),
        wabaId: blankToNull(waba.value()),
        appId: blankToNull(app.value()),
        graphVersion: blankToNull(version.value())
      };
      for (const [key, field] of [['token', token], ['appSecret', appSecret], ['verifyToken', verify]]) {
        const value = field.value();
        if (value !== undefined) body[key] = value;
      }
      return body;
    }
    const form = settingsForm(ui, async () => {
      await putSettings('whatsapp', payload());
      note(byId(ui.status.id), 'Saved.');
    });
    generate.addEventListener('click', () => runSetting(ui, generate, 'Generating…', async () => {
      const body = payload();
      body.verifyToken = { generate: true };
      const res = await putSettings('whatsapp', body);
      const generated = res.generatedVerifyToken || (res.settings && res.settings.whatsapp && res.settings.whatsapp.generatedVerifyToken) || '';
      settingsState.generatedToken = typeof generated === 'string' ? generated : '';
      renderWhatsappPage();
      note(byId('settings-whatsapp-status'), 'Saved with a new verify token. Copy it now; it is shown only once.');
    }));
    const test = settingsButton(ui, 'Test connection', () => runSetting(ui, test, 'Testing…', async () => {
      const result = await api('/settings/whatsapp/test', { method: 'POST' });
      if (result.ok) {
        const parts = [result.verifiedName, result.displayPhoneNumber].filter((v) => typeof v === 'string' && v);
        note(byId(ui.status.id), 'Connected' + (parts.length ? ': ' + parts.join(' · ') : '.'));
      } else {
        note(byId(ui.error.id), 'Connection failed. ' + (typeof result.error === 'string' && result.error ? result.error : 'Check the token and Phone number ID.'));
      }
    }), true);
    test.id = 'settings-whatsapp-test';
    const credentials = formPanel('Meta app and phone number');
    credentials.append(fieldGrid(phone, waba, app, version), token.node, appSecret.node);
    const webhook = formPanel('Webhook', 'Meta calls this address when a customer sends you a message.');
    webhook.append(fixedValue(ui, 'callback', 'Callback URL', callback, 'This address is set by your deployment and cannot be changed here. Paste it into Meta as the webhook callback URL.'));
    webhook.append(verify.node);
    if (settingsState.generatedToken) {
      const box = element('div', undefined, 'notice cfg-generated');
      box.append(element('p', 'New verify token. Copy it into Meta now; it will not be shown again.'));
      box.append(copyField(ui, 'generated', 'Generated verify token', settingsState.generatedToken));
      webhook.append(box);
    }
    form.append(credentials, webhook, actionRow(ui, saveButton(ui), test), ui.status, ui.error);
    ui.body.append(form);
  }

  function parseRecipients(text) { return text.split(/[\s,;]+/).filter(Boolean); }
  function renderEmailPage() {
    const ui = settingsPage('email', 'settings-email-body');
    const current = settingsSection('email');
    ui.body.append(stepsBlock('Set up the daily email report', [
      ['Only Mailgun is supported. Create an account at ', extLink('mailgun.com', 'https://www.mailgun.com/'), ' and go to Sending > Domains > Add new domain. A subdomain such as mg.example.com works well.'],
      'Add the DNS records Mailgun shows to your domain and wait until the domain is Verified.',
      'Go to Settings > API security > Add new key and choose a Sending key. Copy it straight away because Mailgun shows it once. Paste it below.',
      'Enter the domain, a From address on that domain, and the region (US or EU) where you created the domain.',
      'Add the recipients and the send time, switch on Enabled, click Save, then Send test email.'
    ]));
    const enabled = switchField(ui, 'enabled', 'Send the daily report', current.enabled);
    const domain = textField(ui, 'domain', 'Mailgun domain', current.domain, { placeholder: 'mg.example.com' });
    const from = textField(ui, 'fromEmail', 'From email', current.fromEmail, { type: 'email', placeholder: 'reports@mg.example.com' });
    const region = selectField(ui, 'region', 'Mailgun region', current.region === 'eu' ? 'eu' : 'us', [['us', 'US'], ['eu', 'EU']]);
    const apiKey = secretField(ui, 'apiKey', 'Mailgun sending API key', current.apiKey || {}, { hint: 'Stored encrypted and never shown again.' });
    const recipients = textField(ui, 'recipients', 'Recipients', Array.isArray(current.recipients) ? current.recipients.join('\n') : '', { multiline: true, rows: 3, hint: 'Separate addresses with commas or new lines.' });
    const time = textField(ui, 'sendTime', 'Send time (India time, IST)', current.sendTime, { type: 'time', step: '1800', hint: 'The report covers calls from midnight to the send time, in 30-minute steps.' });
    const form = settingsForm(ui, async () => {
      const list = parseRecipients(recipients.input.value);
      const body = {
        enabled: enabled.value(),
        domain: blankToNull(domain.value()),
        fromEmail: blankToNull(from.value()),
        region: region.value(),
        recipients: list,
        sendTime: blankToNull(time.value())
      };
      const key = apiKey.value();
      if (key !== undefined) body.apiKey = key;
      await putSettings('email', body);
      note(byId(ui.status.id), 'Saved.');
    });
    const test = settingsButton(ui, 'Send test email', () => runSetting(ui, test, 'Sending…', async () => {
      const result = await api('/settings/email/test', { method: 'POST' });
      if (result.ok) note(byId(ui.status.id), 'Test email sent.');
      else note(byId(ui.error.id), 'Test email failed. ' + (typeof result.error === 'string' && result.error ? result.error : 'Check the settings and try again.'));
    }), true);
    test.id = 'settings-email-test';
    const panel = formPanel('Mailgun');
    panel.append(enabled.node, fieldGrid(domain, from, region), apiKey.node);
    const schedule = formPanel('Report');
    schedule.append(recipients.node, fieldGrid(time));
    const last = current.lastSent;
    const lastText = last && typeof last === 'object' ? 'Last report: ' + String(last.date) + ' · ' + String(last.status) : 'No report has been sent yet.';
    schedule.append(element('p', lastText, 'hint'));
    form.append(panel, schedule, actionRow(ui, saveButton(ui), test), ui.status, ui.error);
    ui.body.append(form);
  }

  // ---- Config: employee web access (sign in at /app with an emailed or WhatsApp one-time code) ----
  const webTemplates = { loaded: false, items: [], error: '' };
  async function loadWebTemplates() {
    try {
      const data = await api('/whatsapp/templates');
      webTemplates.items = Array.isArray(data.items) ? data.items.filter((item) => item && item.otpCapable === true) : [];
      webTemplates.error = '';
    } catch (error) {
      webTemplates.items = [];
      webTemplates.error = errorMessage(error);
    }
    webTemplates.loaded = true;
  }
  const WEB_SENTENCE_DEFAULT = 'Your Linekeep sign-in code is {{code}}. It is valid for 10 minutes. Do not share it with anyone.';
  const WEB_SAMPLE_CODE = '123456';
  function webSentenceProblem(sentence) {
    const text = sentence.trim();
    if (!text) return 'Write a sentence that contains {{code}} where the 6-digit code goes.';
    if (text.length > 200) return 'The sentence has ' + text.length + ' characters; keep it to 200 or fewer.';
    if (/ {4,}/.test(text)) return 'WhatsApp does not allow four or more spaces in a row inside a template variable.';
    if (!text.includes('{{code}}')) return 'The sentence must contain {{code}} where the 6-digit code goes.';
    return '';
  }
  // The text the code's variable gets, with the sample code in place of the real one.
  function webOtpText(choice) {
    return choice.sentenceEnabled && choice.sentence.trim() ? choice.sentence.trim().split('{{code}}').join(WEB_SAMPLE_CODE) : WEB_SAMPLE_CODE;
  }
  function webFill(text, template, choice) {
    const values = new Map();
    template.variables.forEach((variable, index) => {
      if (index + 1 === choice.otpParam) { values.set(variable.key, webOtpText(choice)); return; }
      const other = choice.others[index + 1] || {};
      values.set(variable.key, other.source === 'custom' ? (other.value || '…') : 'Employee name');
    });
    return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (all, key) => values.has(key) ? values.get(key) : all);
  }
  function webPreview(template, choice) {
    return webFill([template.header, template.body, template.footer].filter(Boolean).join('\n'), template, choice);
  }
  function checklist(items) {
    const list = element('ul', undefined, 'cfg-checklist');
    for (const item of items) list.append(element('li', (item.ok ? '✓ ' : '✗ ') + item.text + (item.ok ? ' — ready' : ' — needs setup'), item.ok ? 'cfg-check ok' : 'cfg-check bad'));
    return list;
  }
  function signInPageText(emailOn, whatsappOn) {
    if (emailOn && whatsappOn) return 'Employees choose Email or WhatsApp with two tabs. Email: an email address field and “We will send a code to your email.” WhatsApp: “Phone number registered with your manager” and “We will send a code on WhatsApp.”';
    if (emailOn) return 'Employees see an email address field and “We will send a code to your email.”';
    if (whatsappOn) return 'Employees see “Phone number registered with your manager” and “We will send a code on WhatsApp.”';
    return 'Employees cannot sign in on the web until a method is on.';
  }
  function renderWebPage() {
    const ui = settingsPage('web', 'settings-web-body');
    const current = settingsSection('employeeWeb');
    const needs = current.prerequisites || {};
    const emailMissing = needs.email && Array.isArray(needs.email.missing) ? needs.email.missing : [];
    const emailReady = needs.email && needs.email.configured === true;
    const whatsappMissing = needs.whatsapp && Array.isArray(needs.whatsapp.missing) ? needs.whatsapp.missing : [];
    const whatsappSending = needs.whatsapp && needs.whatsapp.sending === true;
    ui.body.append(stepsBlock('Let employees use Linekeep on a computer', [
      'Turn on the way employees will receive their sign-in code: Email code, WhatsApp code, or both. Each shows what it still needs.',
      'Email code: add each employee’s work email under Employees. Email needs the Mailgun domain, sending key and From address under Daily email report (no recipients needed).',
      'WhatsApp code: each employee signs in with the phone number you stored for them under Employees (the same contact number used in WhatsApp templates), and the code is sent only to that number. Choose an approved template below and the variable that receives the code. Two active employees cannot share a number.',
      'Allow employees to sign in on the web, click Save and share the link below. The master switch stays off until at least one method is ready.',
      'In Cloudflare Access, keep the protected destinations as /admin* and /v1/admin* only. The employee app at /app has its own sign-in and must not be behind Access.'
    ]));
    const enabled = switchField(ui, 'enabled', 'Allow employees to sign in on the web', current.enabled);
    const emailOtp = switchField(ui, 'emailOtp', 'Email code', current.emailOtp !== false);
    const whatsappOtp = switchField(ui, 'whatsappOtp', 'WhatsApp code', current.whatsappOtp);
    const masterHint = element('p', 'Turn on at least one sign-in method first', 'hint');
    const masterNote = element('p', undefined, 'notice');
    masterNote.setAttribute('role', 'status');
    masterNote.hidden = true;
    const pageText = element('p', undefined, 'hint');
    pageText.id = 'set-web-page-text';

    const emailPanel = formPanel('Email code', 'The code is emailed to the address you set on the employee, through the Mailgun account under Daily email report.');
    emailPanel.append(emailOtp.node, checklist([
      { ok: !emailMissing.includes('domain'), text: 'Mailgun domain' },
      { ok: !emailMissing.includes('API key'), text: 'Mailgun sending API key' },
      { ok: !emailMissing.includes('from address'), text: 'From address' },
      ...(emailMissing.includes('region') ? [{ ok: false, text: 'Mailgun region (us or eu)' }] : [])
    ]));

    const saved = current.whatsappTemplate;
    const choice = { name: saved ? saved.name : '', language: saved ? saved.language : '', otpParam: saved ? saved.otpParam : 1, buttonParam: saved ? saved.buttonParam === true : false, sentenceEnabled: saved ? saved.sentenceEnabled === true : false, sentence: saved && typeof saved.sentence === 'string' ? saved.sentence : '', others: {} };
    if (saved) for (const item of saved.otherParams || []) choice.others[item.index] = { source: item.source, value: item.value || '' };
    const templateBox = element('div');
    const whatsappChecks = element('div');
    const whatsappPanel = formPanel('WhatsApp code', 'The code is sent on WhatsApp to the phone number stored on the employee, from your WhatsApp Business number with an approved template. Templates are allowed outside the 24-hour window.');
    whatsappPanel.append(whatsappOtp.node, whatsappChecks, templateBox);
    function drawChecks() {
      whatsappChecks.replaceChildren(checklist([
        { ok: !whatsappMissing.includes('access token'), text: 'WhatsApp access token' },
        { ok: !whatsappMissing.includes('phone number ID'), text: 'Phone number ID' },
        { ok: !whatsappMissing.includes('business account ID'), text: 'WhatsApp Business Account ID' },
        { ok: choice.name !== '', text: 'Approved template chosen (checked with WhatsApp when you save)' }
      ]));
    }
    function updateMaster() {
      const usable = (emailOtp.input.checked && emailReady) || (whatsappOtp.input.checked && whatsappSending && choice.name !== '');
      if (!usable && enabled.input.checked) {
        enabled.input.checked = false;
        note(masterNote, 'No sign-in method is on any more, so web sign-in will be switched off together with it when you save.');
      } else if (usable) note(masterNote, '');
      enabled.input.disabled = !usable;
      masterHint.hidden = usable;
      pageText.textContent = 'Sign-in page: ' + signInPageText(emailOtp.input.checked && emailReady, whatsappOtp.input.checked && whatsappSending && choice.name !== '');
      drawChecks();
    }
    function drawTemplate() {
      templateBox.replaceChildren();
      updateMaster();
      if (!whatsappOtp.input.checked) return;
      if (!whatsappSending) { templateBox.append(element('p', 'WhatsApp is not set up yet. Add the access token, Phone number ID and WhatsApp Business Account ID under WhatsApp Business first.', 'notice')); return; }
      if (!webTemplates.loaded) { templateBox.append(element('p', 'Loading templates…', 'hint')); loadWebTemplates().then(drawTemplate); return; }
      if (webTemplates.error) { templateBox.append(element('p', 'Templates could not be loaded. ' + webTemplates.error + ' Turn on WhatsApp Business under Features to choose a template.', 'error-text')); return; }
      const options = webTemplates.items;
      if (!options.length) { templateBox.append(element('p', 'No approved template can carry a code. In Meta, create an Authentication template, or a utility template with no media header and a variable such as {{1}} for the code.', 'notice')); return; }
      const key = (item) => item.name + ' · ' + item.language;
      const picker = selectField(ui, 'template', 'Template', choice.name ? choice.name + ' · ' + choice.language : '', [['', 'Choose a template…'], ...options.map((item) => [key(item), key(item) + ' (' + String(item.category || '').toLowerCase() + ')'])]);
      picker.input.addEventListener('change', () => {
        const chosen = options.find((item) => key(item) === picker.input.value);
        Object.assign(choice, chosen ? { name: chosen.name, language: chosen.language, otpParam: 1, buttonParam: false, others: {} } : { name: '', language: '', otpParam: 1, buttonParam: false, others: {} });
        drawTemplate();
      });
      templateBox.append(picker.node);
      const template = options.find((item) => item.name === choice.name && item.language === choice.language);
      if (!template) return;
      const names = template.variables.map((variable, index) => [String(index + 1), '{{' + variable.key + '}}' + (variable.example ? ' (e.g. ' + variable.example + ')' : '')]);
      const codeVar = selectField(ui, 'otpParam', 'Variable that receives the code', String(choice.otpParam), names);
      codeVar.input.addEventListener('change', () => { choice.otpParam = Number(codeVar.input.value); delete choice.others[choice.otpParam]; drawTemplate(); });
      templateBox.append(codeVar.node);
      const sentenceSwitch = switchField(ui, 'sentenceEnabled', 'Send a full sentence instead of just the code', choice.sentenceEnabled);
      const sentenceField = textField(ui, 'sentence', 'Sentence for {{' + template.variables[choice.otpParam - 1].key + '}}', choice.sentence, { hint: '{{code}} is replaced by the 6-digit code. Line breaks are not allowed in a template variable. Without a sentence the variable gets only the code.' });
      sentenceField.input.maxLength = 200;
      const sentenceError = element('p', undefined, 'error-text');
      sentenceError.hidden = true;
      function syncSentence() {
        sentenceField.node.hidden = !choice.sentenceEnabled;
        note(sentenceError, choice.sentenceEnabled ? webSentenceProblem(choice.sentence) : '');
      }
      sentenceSwitch.input.addEventListener('change', () => {
        choice.sentenceEnabled = sentenceSwitch.input.checked;
        if (choice.sentenceEnabled && !choice.sentence.trim()) { choice.sentence = WEB_SENTENCE_DEFAULT; sentenceField.input.value = WEB_SENTENCE_DEFAULT; }
        syncSentence();
        refreshPreview();
      });
      sentenceField.input.addEventListener('input', () => { choice.sentence = sentenceField.input.value; syncSentence(); refreshPreview(); });
      templateBox.append(sentenceSwitch.node, sentenceField.node, sentenceError);
      template.variables.forEach((variable, index) => {
        const position = index + 1;
        if (position === choice.otpParam) return;
        const other = choice.others[position] || (choice.others[position] = { source: 'employee_name', value: '' });
        const row = element('div', undefined, 'filter-grid cfg-grid');
        const source = selectField(ui, 'source-' + position, 'Value for {{' + variable.key + '}}', other.source, [['employee_name', 'The employee’s name'], ['custom', 'Fixed text']]);
        const custom = textField(ui, 'value-' + position, 'Fixed text', other.value, { hint: 'Used as-is for every employee.' });
        custom.node.hidden = other.source !== 'custom';
        source.input.addEventListener('change', () => { other.source = source.input.value; custom.node.hidden = other.source !== 'custom'; refreshPreview(); });
        custom.input.addEventListener('input', () => { other.value = custom.input.value; refreshPreview(); });
        row.append(source.node, custom.node);
        templateBox.append(row);
      });
      const authentication = (template.buttons || []).some((item) => item.type === 'OTP');
      choice.buttonParam = authentication;
      if (authentication) templateBox.append(element('p', 'This is an authentication template: the code is also sent to its copy-code button.', 'hint'));
      const preview = element('pre', undefined, 'cfg-preview');
      preview.setAttribute('aria-label', 'Preview with a sample code');
      const lengthWarning = element('p', undefined, 'notice');
      lengthWarning.hidden = true;
      function refreshPreview() {
        preview.textContent = webPreview(template, choice);
        const bodyLength = webFill(template.body, template, choice).length;
        note(lengthWarning, bodyLength > 1024 ? 'The message body would be ' + bodyLength + ' characters, but WhatsApp allows at most 1024. Shorten the sentence.' : '');
      }
      syncSentence();
      refreshPreview();
      templateBox.append(element('p', 'Preview of the WhatsApp message (sample code ' + WEB_SAMPLE_CODE + ')', 'cfg-fixed-label'), preview, lengthWarning);
    }
    emailOtp.input.addEventListener('change', updateMaster);
    whatsappOtp.input.addEventListener('change', drawTemplate);
    drawTemplate();

    const link = formPanel('Link for employees', 'Share this address. Employees sign in with their own email or registered phone number; nothing else is public.');
    link.append(fixedValue(ui, 'url', 'Employee web app link', location.origin + '/app'));
    const form = settingsForm(ui, async () => {
      const wasEnabled = enabled.value();
      const body = { enabled: wasEnabled, emailOtp: emailOtp.value(), whatsappOtp: whatsappOtp.value() };
      if (whatsappOtp.value()) {
        if (!choice.name) throw new Error('Choose a WhatsApp template first, or switch WhatsApp code off.');
        const others = Object.entries(choice.others).map(([index, item]) => ({ index: Number(index), source: item.source, ...(item.source === 'custom' ? { value: item.value } : {}) }))
          .filter((item) => item.index !== choice.otpParam);
        if (choice.sentenceEnabled) {
          const problem = webSentenceProblem(choice.sentence);
          if (problem) throw new Error(problem);
        }
        body.whatsappTemplate = { name: choice.name, language: choice.language, otpParam: choice.otpParam, otherParams: others, buttonParam: choice.buttonParam === true, sentenceEnabled: choice.sentenceEnabled === true, ...(choice.sentenceEnabled ? { sentence: choice.sentence.trim() } : {}) };
      }
      await putSettings('employeeWeb', body);
      loadFeatures();
      note(byId(ui.status.id), wasEnabled ? 'Saved.' : 'Saved. Web sign-in is off.');
    });
    const panel = formPanel('Web sign-in');
    panel.append(enabled.node, masterHint, masterNote);
    const signIn = formPanel('What employees see on the sign-in page');
    signIn.append(pageText);
    form.append(panel, emailPanel, whatsappPanel, signIn, link, actionRow(ui, saveButton(ui)), ui.status, ui.error);
    ui.body.append(form);
  }

  function parseGoogleServices(text) {
    let json;
    try { json = JSON.parse(text); } catch { throw new Error('That file is not valid JSON.'); }
    const info = json && json.project_info;
    const clients = Array.isArray(json && json.client) ? json.client : [];
    const match = clients.find((c) => c && c.client_info && c.client_info.android_client_info && c.client_info.android_client_info.package_name === PUSH_PACKAGE);
    if (!match) throw new Error('This file has no Android app for ' + PUSH_PACKAGE + '. Add that app in Firebase and download google-services.json again.');
    const key = Array.isArray(match.api_key) && match.api_key[0] ? match.api_key[0].current_key : undefined;
    const values = { apiKey: key, appId: match.client_info.mobilesdk_app_id, projectId: info && info.project_id, senderId: info && info.project_number };
    for (const value of Object.values(values)) if (typeof value !== 'string' || !value) throw new Error('google-services.json is missing some values. Download it again from Firebase.');
    return values;
  }
  function serviceAccountProject(text) {
    try {
      const json = JSON.parse(text);
      return json && json.type === 'service_account' && typeof json.project_id === 'string' ? json.project_id : null;
    } catch { return null; }
  }
  function renderPushPage() {
    const ui = settingsPage('push', 'settings-push-body');
    const current = settingsSection('push');
    const client = current.clientConfig || {};
    const account = current.serviceAccount || {};
    ui.body.append(stepsBlock('Set up push notifications', [
      ['In the ', extLink('Firebase console', 'https://console.firebase.google.com/'), ', click Add project and finish the wizard.'],
      ['In Project overview click Add app > Android and enter the package name ', element('code', PUSH_PACKAGE), '. Register the app and skip the remaining steps.'],
      'Download google-services.json. Choose that file below (it is read in your browser and never uploaded) or paste the four values yourself.',
      'In Project settings > Service accounts click Generate new private key. Choose the downloaded JSON file below or paste its text.',
      'Click Save. The project ID found in the key must match the Project ID above.'
    ]));
    const apiKey = textField(ui, 'apiKey', 'API key', client.apiKey);
    const appId = textField(ui, 'appId', 'App ID', client.appId, { placeholder: '1:1234567890:android:abc123' });
    const projectId = textField(ui, 'projectId', 'Project ID', client.projectId);
    const senderId = textField(ui, 'senderId', 'Sender ID (project number)', client.senderId, { inputMode: 'numeric' });
    const pickLabel = element('label', 'Fill from google-services.json', 'cfg-file');
    const pick = element('input');
    pick.type = 'file';
    pick.id = 'settings-push-google-services';
    pick.accept = '.json,application/json';
    pickLabel.append(pick);
    const found = element('p', undefined, 'cfg-status');
    found.id = 'settings-push-project';
    found.setAttribute('role', 'status');
    found.setAttribute('aria-live', 'polite');
    const serviceAccount = secretField(ui, 'serviceAccount', 'Service account key (JSON)', account, {
      multiline: true,
      hint: 'Stored encrypted and never shown again.',
      file: { accept: '.json,application/json', label: 'Choose service account JSON file' }
    });
    function updateFound() {
      const text = serviceAccount.input.value;
      const project = text.trim() ? serviceAccountProject(text) : null;
      let line = '';
      if (text.trim()) line = project ? 'Project ID found in the key: ' + project : 'This does not look like a service account key.';
      else if (account.set && typeof account.projectId === 'string') line = 'Project ID of the saved key: ' + account.projectId;
      const known = project || (text.trim() ? null : account.projectId);
      if (known && projectId.value() && known !== projectId.value()) line += ' It does not match the Project ID above (' + projectId.value() + ').';
      found.textContent = line;
      found.hidden = !line;
    }
    serviceAccount.input.addEventListener('input', updateFound);
    projectId.input.addEventListener('input', updateFound);
    pick.addEventListener('change', async () => {
      const file = pick.files && pick.files[0];
      pick.value = '';
      if (!file) return;
      note(ui.error, '');
      try {
        if (file.size > 100000) throw new Error('That file is too large.');
        const values = parseGoogleServices(await file.text());
        apiKey.input.value = values.apiKey;
        appId.input.value = values.appId;
        projectId.input.value = values.projectId;
        senderId.input.value = values.senderId;
        updateFound();
        note(byId(ui.status.id), 'Filled from google-services.json. Click Save to keep these values.');
      } catch (error) { note(byId(ui.error.id), errorMessage(error)); }
    });
    const form = settingsForm(ui, async () => {
      const values = { apiKey: apiKey.value(), appId: appId.value(), projectId: projectId.value(), senderId: senderId.value() };
      const body = { clientConfig: Object.values(values).every((v) => !v) ? null : values };
      const secret = serviceAccount.value();
      if (secret !== undefined) body.serviceAccount = secret;
      await putSettings('push', body);
      note(byId(ui.status.id), 'Saved.');
    });
    const clientPanel = formPanel('Android app', 'These identifiers are not secret. They are sent to the app so it can connect to your Firebase project.');
    clientPanel.append(pickLabel, fieldGrid(apiKey, appId, projectId, senderId));
    const accountPanel = formPanel('Service account');
    accountPanel.append(serviceAccount.node, found);
    form.append(clientPanel, accountPanel, actionRow(ui, saveButton(ui)), ui.status, ui.error);
    ui.body.append(form);
    updateFound();
  }

  // ---- Config: Android app (the Community Android build is published on GitHub; this page shares the link) ----
  const COMMUNITY_RELEASES_URL = ${JSON.stringify(communityReleasesUrl)};
  function renderAppPage() {
    const ui = settingsPage('app', 'settings-app-body');
    const pageUrl = location.origin + '/download';
    ui.body.append(stepsBlock('Share the Android app with your team', [
      'Send employees the link below, or show them the QR code.',
      ['They open it on their Android phone and install the Community Android build, which is downloaded from the ', extLink('GitHub releases', COMMUNITY_RELEASES_URL), '. It is a generic release build with no server address built in.'],
      'They then scan the enrollment QR code (or enter the code) that you create under Employees.'
    ]));
    const link = formPanel('Link and QR code', 'Anyone with the link or the QR code can open the download page. It needs no sign-in and shows no company data.');
    link.append(fixedValue(ui, 'link', 'Download page link', pageUrl));
    const qr = element('img', undefined, 'cfg-qr');
    qr.src = '/v1/admin/app/qr.svg';
    qr.alt = 'QR code for the download page link';
    qr.width = 220;
    qr.height = 220;
    const save = element('a', 'Download QR as SVG', 'button secondary');
    save.href = '/v1/admin/app/qr.svg';
    save.download = 'linekeep-download-qr.svg';
    const row = element('div', undefined, 'actions cfg-app-actions');
    row.append(save, extLink('Open the GitHub releases page', COMMUNITY_RELEASES_URL));
    link.append(qr, row);
    ui.body.append(link);
  }

  // ---- Activity log (read-only trail of who did what; every server string is rendered as text) ----
  const ACT_CHANNELS = { app: 'App', web: 'Web', admin: 'Admin', system: 'System' };
  const ACT_ACTORS = { employee: 'Employee', admin: 'Administrator', system: 'System', customer: 'Customer' };
  const ACT_CATEGORY_NAMES = { signin: 'Sign-in', device: 'Devices', customer: 'Customers', whatsapp: 'WhatsApp', call: 'Calls', voice: 'AI calls', admin: 'Admin changes' };
  const ACT_TARGET_FALLBACK = { customer: 'a customer', employee: 'an employee', device: 'a phone', call: 'a call', template: 'a template', agent: 'a voice agent' };
  const ACT_SOURCES = { employee_app: 'from the app', employee_web: 'on the web', admin: 'from the admin', bulk_import: 'bulk import', whatsapp_inbound: 'from an inbound WhatsApp message', ai_call_inbound: 'from an inbound AI call', default_handler: 'default handler' };
  const ACT_MEDIA = { image: 'a photo', video: 'a video', audio: 'an audio message', document: 'a file', sticker: 'a sticker' };
  const ACT_KINDS = { image: 'photo', video: 'video', audio: 'audio', document: 'file' };
  const ACT_SECTIONS = { features: 'features', whatsapp: 'WhatsApp Business', email: 'daily email report', push: 'push notification', employeeWeb: 'employee web access', activity: 'activity log', app: 'Android app' };
  const ACT_CHANGES = { created: 'created', updated: 'updated', deleted: 'deleted', reordered: 'reordered' };
  const ACT_LABELS = { bytes: 'Size', ip: 'IP address', toEmployee: 'Moved to', callId: 'Call ID', androidVersion: 'Android version', appVersion: 'App version', templateName: 'Template' };
  const ACT_VALUES = { email: 'Email', whatsapp: 'WhatsApp', wrong_code: 'Wrong code', employee_app: 'Employee app', employee_web: 'Employee web app', admin: 'Admin', bulk_import: 'Bulk import', whatsapp_inbound: 'Inbound WhatsApp message', default_handler: 'Default handler' };
  const ACT_ENUM_KEYS = ['method', 'reason', 'source', 'type', 'kind', 'mediaKind', 'change', 'section'];
  const ACT_CATEGORIES = Object.keys(ACT_CATEGORY_NAMES);
  const ACT_DEFAULT_RETENTION = 90;
  let activityOpened = false;
  let activityLinks = true;
  let activityApplied = new URLSearchParams();
  let activitySearchTimer;
  let activityRowCount = 0;

  function actLookup(map, key) { return typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : ''; }
  function actHuman(key) {
    const text = String(key).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
  function actNum(value) { return typeof value === 'number' && Number.isFinite(value) ? value : 0; }
  function actText(value) { return typeof value === 'string' ? value : ''; }
  function actNames(value) { return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry) : []; }
  function actUnit(count, one, many) { return count + ' ' + plural(count, one, many); }

  // India time (IST) helpers. Values are ISO UTC strings from the server.
  function istDate(value) {
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? null : new Date(ms + IST_OFFSET_MS);
  }
  function istClock(date) { return pad2(date.getUTCHours()) + ':' + pad2(date.getUTCMinutes()); }
  function istFull(value) {
    const date = istDate(value);
    if (!date) return 'Not available';
    return weekdayShort[date.getUTCDay()] + ' ' + date.getUTCDate() + ' ' + monthNames[date.getUTCMonth()] + ' ' + date.getUTCFullYear() + ', ' + istClock(date) + ':' + pad2(date.getUTCSeconds()) + ' IST';
  }
  function istWhen(value) {
    const date = istDate(value);
    if (!date) return 'Not available';
    const ago = Date.now() - new Date(value).getTime();
    if (ago >= 0 && ago < 60000) return 'Just now';
    if (ago >= 0 && ago < 3600000) return Math.floor(ago / 60000) + ' min ago';
    const today = istToday();
    const day = date.toISOString().slice(0, 10);
    if (day === today) return 'Today ' + istClock(date);
    return date.getUTCDate() + ' ' + monthNames[date.getUTCMonth()] + (day.slice(0, 4) === today.slice(0, 4) ? '' : ' ' + date.getUTCFullYear()) + ', ' + istClock(date);
  }
  function actBrowser(agent) {
    const ua = actText(agent);
    if (!ua) return '';
    const pick = (pattern) => { const match = pattern.exec(ua); return match ? match[1] : ''; };
    let browser = '';
    if (/Edg\//.test(ua)) browser = 'Edge ' + pick(/Edg\/(\d+)/);
    else if (/OPR\//.test(ua)) browser = 'Opera ' + pick(/OPR\/(\d+)/);
    else if (/Firefox\//.test(ua)) browser = 'Firefox ' + pick(/Firefox\/(\d+)/);
    else if (/Chrome\//.test(ua)) browser = 'Chrome ' + pick(/Chrome\/(\d+)/);
    else if (/Safari\//.test(ua)) browser = 'Safari ' + pick(/Version\/(\d+)/);
    let system = '';
    if (/Android/.test(ua)) system = 'Android';
    else if (/iPhone|iPad|iPod/.test(ua)) system = 'iOS';
    else if (/Windows/.test(ua)) system = 'Windows';
    else if (/Mac OS X|Macintosh/.test(ua)) system = 'macOS';
    else if (/Linux|X11/.test(ua)) system = 'Linux';
    const short = (browser.trim() + (system ? ' on ' + system : '')).trim();
    return short || (ua.length > 80 ? ua.slice(0, 80) + '…' : ua);
  }

  // Customer names open the existing customer drawer, but only while the Customers feature is on.
  function actCustomerNode(id, label, className) {
    if (typeof id === 'string' && id && features.customers) {
      const opener = button(label, () => openDrawer({ id, name: label }, opener), 'link-button act-link ' + className);
      opener.title = 'View customer';
      return opener;
    }
    return element('span', label, className);
  }
  function actTarget(item) {
    const label = actText(item.targetLabel) || actLookup(ACT_TARGET_FALLBACK, item.targetType) || 'something';
    return actCustomerNode(item.targetType === 'customer' ? item.targetId : null, label, 'act-target');
  }
  function actActorName(item) {
    if (actText(item.actorName)) return item.actorName;
    if (item.actorType === 'customer' && actText(item.targetLabel)) return item.targetLabel;
    return item.actorType === 'system' ? 'System' : 'Someone';
  }
  function actActorNode(item) {
    const strong = element('strong', undefined, 'act-actor');
    if (item.actorType === 'customer') strong.append(actCustomerNode(item.actorId, actActorName(item), 'act-actor-link'));
    else strong.textContent = actActorName(item);
    return strong;
  }
  function actSendKind(d) {
    if (d.type === 'template') return 'a template' + (actText(d.templateName) ? ' (' + d.templateName + ')' : '');
    if (d.type === 'media') return actLookup(ACT_MEDIA, d.mediaKind) || 'a photo or file';
    return 'a text message';
  }
  // Returns the parts that follow the bold actor name: strings and nodes. Unknown actions fall back to the action text.
  function actSentence(item) {
    const d = item.details && typeof item.details === 'object' && !Array.isArray(item.details) ? item.details : {};
    const target = () => actTarget(item);
    const method = d.method === 'whatsapp' ? 'WhatsApp' : d.method === 'email' ? 'email' : '';
    const fields = actNames(d.fields).map((entry) => entry.replace(/_/g, ' '));
    const fieldNote = fields.length ? ' (' + fields.join(', ') + ')' : '';
    const names = actNames(d.employees);
    const withCustomer = item.targetType === 'customer' ? [' with ', target()] : [];
    switch (item.category + '/' + item.action) {
      case 'signin/code_requested': return ['asked for a web sign-in code' + (method ? ' (' + method + ')' : '')];
      case 'signin/signed_in': return ['signed in on the web'];
      case 'signin/sign_in_failed': return ['entered a wrong sign-in code'];
      case 'signin/signed_out': return ['signed out of the web app'];
      case 'signin/rate_limited': return ['was blocked by the sign-in rate limit'];
      case 'signin/session_revoked': return ['signed ', target(), typeof d.count === 'number' ? ' out of ' + actUnit(d.count, 'web session', 'web sessions') : ' out of the web app'];
      case 'device/enrolled': { const model = actText(d.model) || actText(item.targetLabel); return ['enrolled a phone' + (model ? ' (' + model + ')' : '')]; }
      case 'device/revoked': return ['revoked a phone' + (actText(item.targetLabel) ? ' (' + item.targetLabel + ')' : '')];
      case 'device/recovery_invited': return ['created a recovery code for a phone'];
      case 'device/reassigned': return ['moved a phone to ' + (actText(d.toEmployee) || 'another employee')];
      case 'device/invitation_created': return ['created an enrollment code for ', target()];
      case 'device/invitation_revoked': return ['revoked an enrollment code'];
      case 'device/call_sync': return ['synced ' + actUnit(actNum(d.calls), 'call', 'calls') + ' from the phone'];
      case 'device/recording_uploaded': { const size = typeof d.bytes === 'number' ? waFileSize(d.bytes) : ''; return ['uploaded ' + actUnit(actNum(d.count), 'recording', 'recordings') + (size ? ' (' + size + ')' : '')]; }
      case 'device/app_version_changed': return ['updated the app' + (actText(d.from) && actText(d.to) ? ' from ' + d.from + ' to ' + d.to : '')];
      case 'customer/created': { const how = actLookup(ACT_SOURCES, d.source); return ['added customer ', target(), how ? ' (' + how + ')' : '']; }
      case 'customer/updated': return ['edited details of ', target(), fieldNote];
      case 'customer/assigned': return ['assigned ', target(), ' to ' + (names.length ? names.join(', ') : 'an employee') + (d.auto === true ? ' automatically (' + (d.source === 'ai_call' ? 'AI call' : 'default handler') + ')' : '')];
      case 'customer/unassigned': return ['unassigned ', target(), ' from ' + (names.length ? names.join(', ') : 'an employee')];
      case 'customer/archived': return ['archived customer ', target()];
      case 'customer/customers_handed_over': {
        const added = actNames(d.to);
        const removed = actNames(d.from);
        const parts = [];
        if (added.length || actNum(d.added)) parts.push('added ' + (added.length ? added.join(', ') : actUnit(actNum(d.added), 'employee', 'employees')));
        if (removed.length || actNum(d.removed)) parts.push('removed ' + (removed.length ? removed.join(', ') : actUnit(actNum(d.removed), 'employee', 'employees')));
        return ['handed over ', target(), parts.length ? ' (' + parts.join('; ') + ')' : ''];
      }
      case 'whatsapp/message_sent': return ['sent ' + actSendKind(d) + ' to ', target()];
      case 'whatsapp/message_failed': return ['tried to send ' + actSendKind(d) + ' to ', target(), ' but WhatsApp rejected it'];
      case 'whatsapp/attachment_uploaded': {
        const kind = actLookup(ACT_KINDS, d.kind) || actText(d.kind);
        const size = typeof d.bytes === 'number' ? waFileSize(d.bytes) : '';
        return ['uploaded ' + (kind ? (/^[aeiou]/.test(kind) ? 'an ' : 'a ') + kind + ' ' : 'an ') + 'attachment' + (size ? ' (' + size + ')' : '')];
      }
      case 'whatsapp/message_received': return ['sent ' + (actText(d.type) ? 'a ' + d.type + ' message' : 'a message')];
      case 'whatsapp/auto_reply_sent': return ['sent an automatic reply to ', target()];
      case 'whatsapp/bulk_intro_sent': return ['sent intro messages: ' + actNum(d.sent) + ' sent, ' + actNum(d.failed) + ' failed' + (actNum(d.skipped) ? ', ' + d.skipped + ' skipped' : '')];
      case 'call/recording_played': return ['played a call recording'].concat(withCustomer);
      case 'call/call_log_deleted': return ['deleted a call log'].concat(withCustomer);
      case 'call/recording_deleted': return ['deleted a call recording'].concat(withCustomer);
      case 'admin/employee_created': return ['added employee ', target()];
      case 'admin/employee_updated': return ['edited employee ', target(), fieldNote];
      case 'admin/role_changed': return actText(d.to) === 'manager' ? ['made ', target(), ' a manager'] : actText(d.to) === 'employee' ? ['made ', target(), ' an employee instead of a manager'] : ['changed the role of ', target()];
      case 'admin/manager_changed': {
        const from = actText(d.from);
        const to = actText(d.to);
        if (from && to) return ['moved ', target(), ' from the team of ' + from + ' to the team of ' + to];
        if (to) return ['made ', target(), ' report to ' + to];
        if (from) return ['removed ', target(), ' from the team of ' + from];
        return ['changed the manager of ', target()];
      }
      case 'admin/team_detached': {
        const why = actText(d.reason) ? ' (' + actHuman(d.reason).toLowerCase() + ')' : '';
        return ['removed ' + actUnit(actNum(d.count), 'employee', 'employees') + (names.length ? ' (' + names.join(', ') + ')' : '') + ' from the team of ', target(), why];
      }
      case 'admin/settings_saved': {
        const section = actLookup(ACT_SECTIONS, d.section) || (actText(d.section) ? actHuman(d.section).toLowerCase() : '');
        const keys = actNames(d.keys);
        return ['saved ' + (section ? section + ' ' : '') + 'settings' + (keys.length ? ' (' + keys.join(', ') + ')' : '')];
      }
      case 'admin/settings_imported': return ['imported settings from the deployment'];
      case 'admin/template_cache_refreshed': return ['refreshed the WhatsApp template list'];
      case 'admin/auto_replies_changed': return [(actLookup(ACT_CHANGES, d.change) || 'changed') + ' an auto-reply rule'];
      case 'admin/quick_messages_changed': return [(actLookup(ACT_CHANGES, d.change) || 'changed') + ' a quick message'];
      case 'admin/template_images_changed': {
        const verb = d.change === 'set' ? 'set' : d.change === 'removed' ? 'removed' : 'changed';
        return actText(d.template) ? [verb + ' the default image of template ', element('span', d.template, 'act-target')] : [verb + ' the default image of a template'];
      }
      case 'voice/agent_created': return ['added voice agent ', target()];
      case 'voice/agent_updated': return ['edited voice agent ', target(), fieldNote];
      case 'voice/agent_deleted': return ['deleted voice agent ', target()];
      case 'voice/token_rotated': return ['generated a new result token for voice agent ', target()];
      case 'voice/call_requested': {
        const count = actNum(d.requested);
        const agent = actText(d.agent) || 'a voice agent';
        if (d.test === true) return [(actNum(d.failed) ? 'tried to send' : 'sent') + ' a test call with ' + agent];
        return ['asked ' + agent + ' to call ' + actUnit(count, 'customer', 'customers') + ' (' + actNum(d.queued) + ' sent' + (actNum(d.skipped) ? ', ' + d.skipped + ' skipped' : '') + (actNum(d.failed) ? ', ' + d.failed + ' failed' : '') + ')'];
      }
      case 'voice/call_completed': return ['AI call ' + (actLookup(VOICE_STATUS, d.status) || 'ended').toLowerCase() + (actText(d.agent) ? ' (' + d.agent + ')' : '')].concat(withCustomer);
      case 'voice/followup': return ['AI call follow-up' + (actText(d.agent) ? ' (' + d.agent + ')' : '') + ': ' + (d.assigned === true ? 'assigned an employee' + (d.template === true ? ' and sent the intro message' : ', intro message not sent') : 'nobody assigned (' + actHuman(actText(d.reason) || 'skipped').toLowerCase() + ')')].concat(withCustomer);
      case 'voice/transcript_viewed': return ['opened the transcript of an AI call' + (actText(d.agent) ? ' (' + d.agent + ')' : '')].concat(withCustomer);
      case 'voice/recording_played': return ['played the recording of an AI call' + (actText(d.agent) ? ' (' + d.agent + ')' : '')].concat(withCustomer);
      default: return [actText(item.action).replace(/_/g, ' ')];
    }
  }
  function actValue(key, value) {
    if (Array.isArray(value)) return value.filter((entry) => ['string', 'number', 'boolean'].includes(typeof entry)).join(', ');
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (typeof value === 'number') return key === 'bytes' ? waFileSize(value) : value.toLocaleString();
    if (typeof value === 'string') {
      if (!ACT_ENUM_KEYS.includes(key)) return value;
      return actLookup(ACT_VALUES, value) || (/^[a-z]+(_[a-z]+)*$/.test(value) ? actHuman(value) : value);
    }
    return '';
  }
  function actFacts(item) {
    const list = element('dl', undefined, 'device-facts act-facts');
    const add = (label, value) => { if (value) list.append(fact(label, value)); };
    add('Time (IST)', istFull(item.occurredAt));
    add('Who', actActorName(item) + ' · ' + (actLookup(ACT_ACTORS, item.actorType) || 'Unknown'));
    add('Where', actLookup(ACT_CHANNELS, item.channel));
    add('Type', actLookup(ACT_CATEGORY_NAMES, item.category) || actHuman(item.category));
    add('Action', actHuman(item.action));
    const targetName = actText(item.targetLabel) || actText(item.targetId);
    if (item.targetType && targetName) add(actHuman(item.targetType), targetName);
    const details = item.details && typeof item.details === 'object' && !Array.isArray(item.details) ? item.details : {};
    for (const key of Object.keys(details)) {
      if (key === 'since') {
        // Merged rows (syncs, uploads) say when the burst started; the row's own time is the latest one.
        if (typeof details.since === 'string' && !Number.isNaN(Date.parse(details.since))) add('First at (IST)', istFull(details.since));
        continue;
      }
      const text = actValue(key, details[key]);
      add(actLookup(ACT_LABELS, key) || actHuman(key), text);
    }
    add('IP address', actText(item.ip));
    if (actText(item.userAgent)) {
      const browser = fact('Browser', actBrowser(item.userAgent));
      browser.querySelector('dd').title = item.userAgent;
      list.append(browser);
    }
    return list;
  }
  function renderActivityRow(item) {
    if (!item || (typeof item.id !== 'string' && typeof item.id !== 'number') || typeof item.occurredAt !== 'string' || typeof item.category !== 'string' || typeof item.action !== 'string') {
      throw new Error('An activity entry could not be read. Please refresh.');
    }
    const row = element('article', undefined, 'act-row');
    row.dataset.activityId = String(item.id);
    row.dataset.category = item.category;
    const time = element('time', istWhen(item.occurredAt), 'act-time');
    time.dateTime = item.occurredAt;
    time.title = istFull(item.occurredAt);
    const sentence = element('p', undefined, 'act-sentence');
    sentence.append(actActorNode(item), ' ');
    for (const part of actSentence(item)) sentence.append(part);
    const main = element('div', undefined, 'act-main');
    main.append(sentence);
    const channel = actLookup(ACT_CHANNELS, item.channel);
    const badge = element('span', channel || 'Unknown', 'badge act-channel' + (channel ? ' act-channel-' + item.channel : ''));
    badge.title = 'Where it happened: ' + (channel || 'unknown');
    const detailsId = 'act-details-' + (++activityRowCount);
    const toggle = element('button', 'Details', 'secondary act-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', detailsId);
    toggle.setAttribute('aria-label', 'Details: ' + sentence.textContent);
    const panel = element('div', undefined, 'act-details');
    panel.id = detailsId;
    panel.hidden = true;
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      if (open && !panel.firstChild) panel.append(actFacts(item));
      toggle.setAttribute('aria-expanded', String(open));
      panel.hidden = !open;
    });
    const meta = element('div', undefined, 'act-meta');
    meta.append(badge, toggle);
    row.append(time, main, meta, panel);
    return row;
  }

  function activityParams() {
    const params = new URLSearchParams();
    const set = (key, value) => { if (value) params.set(key, value); };
    set('employeeId', byId('activity-employee').value);
    set('category', byId('activity-category').value);
    set('channel', byId('activity-channel').value);
    set('from', byId('activity-from').value);
    set('to', byId('activity-to').value);
    set('q', byId('activity-q').value.trim());
    if (byId('activity-customer-messages').getAttribute('aria-pressed') === 'true') params.set('includeCustomerMessages', 'true');
    return params;
  }
  function activityProblem() {
    const from = byId('activity-from').value;
    const to = byId('activity-to').value;
    if (from && Number.isNaN(parseDay(from))) return 'Choose a valid start date.';
    if (to && Number.isNaN(parseDay(to))) return 'Choose a valid end date.';
    if (from && to && from > to) return 'The start date must be on or before the end date.';
    return '';
  }
  function updateActivityPresets() {
    const from = byId('activity-from').value;
    const to = byId('activity-to').value;
    for (const chip of byId('activity-presets').querySelectorAll('button[data-preset]')) {
      const range = chip.dataset.preset === 'all' ? { from: '', to: '' } : presetRange(chip.dataset.preset);
      chip.setAttribute('aria-pressed', String(range.from === from && range.to === to));
    }
  }
  // The filters live in the page address (#activity?category=call&from=...) so a view can be bookmarked. replaceState keeps focus and history untouched.
  function writeActivityHash() {
    const query = activityApplied.toString();
    byId('activity-export').href = '/v1/admin/activity/export' + (query ? '?' + query : '');
    if (location.hash.split('?')[0] === '#activity') history.replaceState(null, '', location.pathname + location.search + '#activity' + (query ? '?' + query : ''));
  }
  function setActivityEmployee(id) {
    const select = byId('activity-employee');
    if (id && !Array.from(select.options).some((option) => option.value === id)) {
      const option = element('option', id);
      option.value = id;
      select.append(option);
    }
    select.value = id;
  }
  function setActivityChoice(id, value) {
    const select = byId(id);
    if (Array.from(select.options).some((option) => option.value === value)) select.value = value;
  }
  function readActivityHash() {
    const index = location.hash.indexOf('?');
    if (index < 0) return;
    const params = new URLSearchParams(location.hash.slice(index + 1));
    const employeeId = (params.get('employeeId') || '').slice(0, 100);
    if (employeeId) setActivityEmployee(employeeId);
    setActivityChoice('activity-category', params.get('category') || '');
    setActivityChoice('activity-channel', params.get('channel') || '');
    for (const key of ['from', 'to']) {
      const day = params.get(key) || '';
      if (!Number.isNaN(parseDay(day))) byId('activity-' + key).value = day;
    }
    byId('activity-q').value = (params.get('q') || '').slice(0, 200);
    byId('activity-customer-messages').setAttribute('aria-pressed', String(params.get('includeCustomerMessages') === 'true'));
  }
  function updateActivityEmployees() {
    const select = byId('activity-employee');
    const selected = select.value;
    const choices = document.createDocumentFragment();
    const add = (value, text) => {
      const option = element('option', text);
      option.value = value;
      choices.append(option);
    };
    add('', 'Everyone');
    add('admin', 'Administrators');
    add('system', 'System');
    for (const employee of employees.values()) add(employee.id, employee.name + (employee.active === false ? ' (inactive)' : ''));
    select.replaceChildren(choices);
    setActivityEmployee(selected);
  }
  function activityRequest() { return { path: '/activity', params: new URLSearchParams(activityApplied) }; }
  const activityLog = cursorList({
    listId: 'activity-list', moreId: 'activity-more', statusId: 'activity-status', errorId: 'activity-error', noun: ['event', 'events'],
    request: activityRequest,
    beforeReset: () => { activityLinks = features.customers; },
    render: renderActivityRow,
    empty: () => emptyState('No activity matches these filters', 'Try a wider date range or clear the filters. Customer messages stay hidden unless you turn them on.'),
    onLoaded: () => { if (!byId('activity-list').querySelector('.act-row')) message('activity-status', 'No activity matches these filters.'); },
    onError: (failed, reset) => { byId('activity-retry').hidden = !(failed && reset); }
  });
  function applyActivityFilters() {
    clearTimeout(activitySearchTimer);
    const problem = activityProblem();
    message('activity-filter-error', problem);
    if (problem) return;
    activityApplied = activityParams();
    updateActivityPresets();
    writeActivityHash();
    activityLog.load(true);
  }
  function openActivity(entering) {
    if (!activityOpened) {
      activityOpened = true;
      readActivityHash();
      applyActivityFilters();
    } else if (entering) writeActivityHash();
  }
  const activityForm = byId('activity-form');
  activityForm.addEventListener('submit', (event) => { event.preventDefault(); applyActivityFilters(); });
  activityForm.addEventListener('input', (event) => {
    if (event.target.type !== 'search') return;
    clearTimeout(activitySearchTimer);
    activitySearchTimer = setTimeout(applyActivityFilters, 350);
  });
  activityForm.addEventListener('change', (event) => { if (event.target.type !== 'search') applyActivityFilters(); });
  activityForm.addEventListener('keydown', (event) => { if (event.key === 'Enter' && event.target.type === 'search') { event.preventDefault(); applyActivityFilters(); } });
  activityForm.addEventListener('reset', () => {
    byId('activity-customer-messages').setAttribute('aria-pressed', 'false');
    setTimeout(applyActivityFilters, 0);
  });
  byId('activity-presets').addEventListener('click', (event) => {
    const chip = event.target.closest('button[data-preset]');
    if (!chip) return;
    const range = chip.dataset.preset === 'all' ? { from: '', to: '' } : presetRange(chip.dataset.preset);
    byId('activity-from').value = range.from;
    byId('activity-to').value = range.to;
    applyActivityFilters();
  });
  byId('activity-customer-messages').addEventListener('click', (event) => {
    const chip = event.currentTarget;
    chip.setAttribute('aria-pressed', String(chip.getAttribute('aria-pressed') !== 'true'));
    applyActivityFilters();
  });
  byId('activity-refresh').addEventListener('click', applyActivityFilters);
  byId('activity-retry').addEventListener('click', () => activityLog.load(true));

  // Config: how long activity is kept (0 keeps it forever; blank uses the default).
  function renderActivityLogPage() {
    const ui = settingsPage('activity', 'settings-activity-body');
    const current = settingsSection('activity');
    const stored = Number.isInteger(current.retentionDays) ? current.retentionDays : ACT_DEFAULT_RETENTION;
    const stores = formPanel('What is stored', 'The Activity tab lists who did what: sign-ins and sign-outs, device enrolment and syncs, customer changes, WhatsApp messages sent and received (type only, never the text), call recording plays and deletions, and admin changes.');
    stores.append(element('p', 'It records who did it, when, and which customer; never message text, notes, phone numbers, OTP codes or file contents. Sign-in events also keep IP address and browser. Rows older than the retention period are deleted daily.', 'muted'));
    const days = textField(ui, 'retentionDays', 'Keep activity for (days)', String(stored), { type: 'number', inputMode: 'numeric', step: '1', hint: 'Keep activity for this many days; 0 keeps it forever. Leave blank to use the default of ' + ACT_DEFAULT_RETENTION + ' days.' });
    days.input.min = '0';
    days.input.max = '3650';
    const retention = formPanel('Retention');
    retention.append(fieldGrid(days));
    const form = settingsForm(ui, async () => {
      const text = days.value();
      let retentionDays = null;
      if (text !== '') {
        retentionDays = Number(text);
        if (!/^\d+$/.test(text) || retentionDays > 3650) {
          days.input.focus();
          throw new Error('Enter a whole number of days from 0 to 3650, or leave it blank to use the default of ' + ACT_DEFAULT_RETENTION + ' days.');
        }
      }
      await putSettings('activity', { retentionDays });
      note(byId(ui.status.id), 'Saved.');
    });
    form.append(stores, retention, actionRow(ui, saveButton(ui)), ui.status, ui.error);
    ui.body.append(form);
  }

${voiceClientJavaScript}
${aiCallsClientJavaScript}
  // ---- Scheduled actions ----
  const SCHED_ACTION_LABELS = { whatsapp_template: 'WhatsApp template', ai_call: 'AI call', notify_employee: 'Notify employee' };
  const SCHED_STATUS_LABELS = { pending: 'Pending', running: 'Running', done: 'Done', failed: 'Failed', canceled: 'Canceled' };
  const SCHED_STATUS_BADGE = { pending: 'pending', running: 'pending', done: 'complete', failed: 'failed', canceled: 'deleted' };
  let schedulerFilterCustomer = null;
  function localDatetimeValue(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }
  function schedActionSummary(item) {
    if (item.actionType === 'whatsapp_template') {
      const name = item.payload && item.payload.template && typeof item.payload.template.name === 'string' ? item.payload.template.name : '';
      return name ? 'Template: ' + name : '';
    }
    if (item.actionType === 'ai_call') {
      const agentId = item.payload && typeof item.payload.agentId === 'string' ? item.payload.agentId : '';
      const agent = voiceState.agents.find((entry) => entry.id === agentId);
      return agent ? 'Agent: ' + agent.name : '';
    }
    return '';
  }
  function schedulerRequest() {
    const form = new FormData(schedulerForm);
    const params = new URLSearchParams();
    const status = String(form.get('status') || '').trim();
    if (status) params.set('status', status);
    const actionType = String(form.get('actionType') || '').trim();
    if (actionType) params.set('actionType', actionType);
    if (schedulerFilterCustomer) params.set('customerId', schedulerFilterCustomer.id);
    for (const name of ['from', 'to']) {
      const value = String(form.get(name) || '');
      if (!value) continue;
      const date = new Date(value);
      if (!Number.isNaN(date.getTime())) params.set(name, date.toISOString());
    }
    return { path: '/scheduler/actions', params };
  }
  function filterSchedulerToCustomer(id, name) {
    schedulerFilterCustomer = { id, name: name || 'this customer' };
    byId('scheduler-customer-chip-label').textContent = 'Customer: ' + schedulerFilterCustomer.name + ' \u2715';
    byId('scheduler-customer-chip').hidden = false;
    schedulerList.load(true);
  }
  function renderScheduledAction(item) {
    if (!item || typeof item.id !== 'string' || !Object.hasOwn(SCHED_STATUS_LABELS, item.status) || !Object.hasOwn(SCHED_ACTION_LABELS, item.actionType)) {
      throw new Error('A scheduled action could not be read. Please refresh.');
    }
    const row = element('article', undefined, 'history-row scheduler-row');
    row.dataset.actionId = item.id;
    const identity = element('div', undefined, 'caller-cell');
    identity.append(element('h3', item.customerName || 'Unknown customer'), element('p', item.customerPhone || '', 'muted'));
    const actionCell = element('div', undefined, 'type-cell');
    actionCell.append(element('span', 'Action', 'cell-label'), element('span', SCHED_ACTION_LABELS[item.actionType]));
    const summary = schedActionSummary(item);
    if (summary) actionCell.append(element('span', summary, 'hint'));
    if (item.note) actionCell.append(element('span', item.note, 'hint'));
    const timeCell = element('div', undefined, 'time-cell');
    timeCell.append(element('span', 'Run at', 'cell-label'), element('span', dateText(item.runAt)));
    if (item.ranAt) timeCell.append(element('span', 'Ran', 'cell-label'), element('span', dateText(item.ranAt)));
    const statusCell = element('div', undefined, 'type-cell');
    statusCell.append(element('span', 'Status', 'cell-label'), element('span', SCHED_STATUS_LABELS[item.status], 'badge ' + SCHED_STATUS_BADGE[item.status]));
    if (item.status === 'failed' && item.errorReason) statusCell.append(element('span', item.errorReason, 'hint'));
    const actions = element('div', undefined, 'actions actions-cell');
    const onlyButton = button('Only this customer', () => filterSchedulerToCustomer(item.customerId, item.customerName));
    onlyButton.setAttribute('aria-label', 'Show only scheduled actions for ' + (item.customerName || 'this customer'));
    actions.append(onlyButton);
    if (item.status === 'pending') {
      const cancel = button('Cancel', () => cancelScheduledAction(item, cancel), 'secondary delete-button');
      cancel.setAttribute('aria-label', 'Cancel this scheduled action');
      actions.append(cancel);
    }
    row.append(identity, actionCell, timeCell, statusCell, actions);
    return row;
  }
  async function cancelScheduledAction(item, opener) {
    opener.disabled = true;
    message('scheduler-error', '');
    try {
      await api('/scheduler/actions/' + encodeURIComponent(item.id) + '/cancel', { method: 'POST', body: '{}' });
      message('scheduler-action-status', 'Canceled the scheduled action for ' + (item.customerName || 'this customer') + '.');
      await schedulerList.refresh();
    } catch (error) {
      message('scheduler-error', errorMessage(error));
      opener.disabled = false;
    }
  }
  const schedulerForm = byId('scheduler-form');
  const schedulerList = cursorList({
    listId: 'scheduler-list', moreId: 'scheduler-more', statusId: 'scheduler-status', errorId: 'scheduler-error', noun: ['scheduled action', 'scheduled actions'],
    request: schedulerRequest,
    render: renderScheduledAction,
    nodeKey: (node) => (node.dataset ? node.dataset.actionId || '' : ''),
    empty: () => emptyState('No scheduled actions', 'Select customers in the Customers tab and choose Schedule action to queue one.')
  });
  schedulerForm.addEventListener('submit', (event) => { event.preventDefault(); schedulerList.load(true); });
  schedulerForm.addEventListener('change', () => schedulerList.load(true));
  schedulerForm.addEventListener('reset', () => {
    schedulerFilterCustomer = null;
    byId('scheduler-customer-chip').hidden = true;
    queueMicrotask(() => schedulerList.load(true));
  });
  byId('scheduler-customer-chip-label').addEventListener('click', () => {
    schedulerFilterCustomer = null;
    byId('scheduler-customer-chip').hidden = true;
    schedulerList.load(true);
  });
  byId('scheduler-refresh').addEventListener('click', () => schedulerList.load(true));

  // -- Schedule action dialog --
  const schedulerDialog = byId('scheduler-dialog');
  const SCHED_SOURCES_SINGLE = [['customer-name', 'Customer name'], ['custom', 'Custom text']];
  const SCHED_SOURCES_MULTI = [['custom', 'Custom text']];
  const scheduleState = { customers: [], opener: null, saving: false, token: 0, template: null, templates: null, templatesRequested: false, refs: [] };
  function scheduleActionType() {
    const checked = schedulerDialog.querySelector('input[name=schedulerAction]:checked');
    return checked ? checked.value : 'whatsapp_template';
  }
  function updateScheduleNoteCopy() {
    const type = scheduleActionType();
    const help = byId('scheduler-note-help');
    const textarea = byId('scheduler-note');
    if (type === 'notify_employee') {
      byId('scheduler-note-field').firstChild.textContent = 'Message for the employee';
      textarea.maxLength = 300;
      help.textContent = 'Sent to the employee handling each customer. Defaults to \u201cFollow up requested\u201d if left blank.';
    } else if (type === 'ai_call') {
      byId('scheduler-note-field').firstChild.textContent = 'Note for the AI agent';
      textarea.maxLength = 500;
      help.textContent = 'Sent to the voice agent as context for the call, and shown in the scheduled-actions list.';
    } else {
      byId('scheduler-note-field').firstChild.textContent = 'Note';
      textarea.maxLength = 500;
      help.textContent = 'Shown only in the scheduled-actions list; not sent to the customer.';
    }
  }
  function fillScheduleAgents() {
    const agents = voiceReadyAgents();
    const select = byId('scheduler-agent');
    select.replaceChildren(...agents.map((agent) => { const option = element('option', agent.name + ' \u00b7 ' + (agent.providerLabel || agent.provider)); option.value = agent.id; return option; }));
    byId('scheduler-aicall-empty').hidden = agents.length > 0;
    select.disabled = agents.length === 0;
    const defaultLanguage = element('option', 'Default (English)');
    defaultLanguage.value = '';
    byId('scheduler-language').replaceChildren(defaultLanguage, ...voiceState.languages.map((language) => { const option = element('option', language.name); option.value = language.code; return option; }));
  }
  function renderScheduleTemplateFields(template) {
    scheduleState.template = template;
    scheduleState.refs = [];
    if (!template) { byId('scheduler-template-fields').replaceChildren(); return; }
    const single = scheduleState.customers.length === 1 ? scheduleState.customers[0] : null;
    const sources = single ? SCHED_SOURCES_SINGLE : SCHED_SOURCES_MULTI;
    const fields = template.variables.map((variable) => {
      const group = element('div', undefined, 'cfg-param');
      group.append(element('span', '{{' + variable.key + '}}', 'cfg-param-label'));
      const row = element('div', undefined, 'cfg-param-row');
      const select = element('select');
      select.setAttribute('aria-label', 'Fill {{' + variable.key + '}} with');
      for (const [value, text] of sources) {
        const option = element('option', text);
        option.value = value;
        select.append(option);
      }
      const field = element('input');
      field.type = 'text';
      field.maxLength = 1024;
      field.autocomplete = 'off';
      field.required = true;
      field.placeholder = variable.example || 'Text to send';
      field.setAttribute('aria-label', 'Text for {{' + variable.key + '}}');
      const sync = () => {
        if (select.value === 'customer-name' && single) field.value = single.name;
        field.readOnly = select.value === 'customer-name';
      };
      select.value = single ? 'customer-name' : 'custom';
      select.addEventListener('change', sync);
      field.addEventListener('input', () => { field.value = field.value.replace(/[\t\r\n]+/g, ' '); });
      sync();
      row.append(select, field);
      group.append(row);
      scheduleState.refs.push({ input: field, key: variable.key });
      return group;
    });
    if (!fields.length) fields.push(element('p', 'This template has no variables.', 'hint'));
    byId('scheduler-template-fields').replaceChildren(...fields);
  }
  function fillScheduleTemplates(list) {
    scheduleState.templates = list;
    const select = byId('scheduler-template');
    const placeholder = element('option', 'Select a template');
    placeholder.value = '';
    select.replaceChildren(placeholder, ...list.map((item, index) => {
      const option = element('option', item.name + ' \u00b7 ' + item.language);
      option.value = String(index);
      return option;
    }));
    select.value = '';
    renderScheduleTemplateFields(null);
  }
  async function loadScheduleTemplates() {
    const token = scheduleState.token;
    scheduleState.templatesRequested = true;
    const select = byId('scheduler-template');
    select.disabled = true;
    message('scheduler-template-error', '');
    byId('scheduler-template-retry').hidden = true;
    message('scheduler-template-status', 'Loading templates\u2026');
    let list = [];
    let failed = false;
    try {
      list = (await fetchTemplateList()).filter((item) => item.sendable);
    } catch (error) {
      failed = true;
      if (token === scheduleState.token) message('scheduler-template-error', error.status === 503 && error.code === 'WHATSAPP_NOT_CONFIGURED' ? 'WhatsApp templates are unavailable because WhatsApp is not configured.' : 'Could not load templates. ' + errorMessage(error));
    }
    if (token !== scheduleState.token) return;
    message('scheduler-template-status', '');
    byId('scheduler-template-retry').hidden = !failed;
    fillScheduleTemplates(list);
    select.disabled = false;
  }
  byId('scheduler-template-retry').addEventListener('click', loadScheduleTemplates);
  byId('scheduler-template').addEventListener('change', (event) => {
    const index = event.target.value === '' ? -1 : Number(event.target.value);
    renderScheduleTemplateFields(index >= 0 && scheduleState.templates ? scheduleState.templates[index] : null);
  });
  function applyScheduleType() {
    const type = scheduleActionType();
    byId('scheduler-whatsapp-group').hidden = type !== 'whatsapp_template';
    byId('scheduler-aicall-group').hidden = type !== 'ai_call';
    byId('scheduler-notify-group').hidden = type !== 'notify_employee';
    updateScheduleNoteCopy();
    if (type === 'whatsapp_template' && !scheduleState.templatesRequested) loadScheduleTemplates();
    if (type === 'ai_call') { fillScheduleAgents(); voiceEnsureAgents().then(fillScheduleAgents); }
  }
  for (const radio of schedulerDialog.querySelectorAll('input[name=schedulerAction]')) radio.addEventListener('change', applyScheduleType);
  function scheduleCustomerSummary(customers) {
    if (customers.length === 1) return customers[0].name + (customers[0].phone ? ' (' + customers[0].phone + ')' : '');
    const names = customers.slice(0, 3).map((item) => item.name);
    const more = customers.length - names.length;
    return customers.length + ' customers: ' + names.join(', ') + (more > 0 ? ', +' + more + ' more' : '');
  }
  function openScheduleDialog(customers, opener) {
    if (!customers.length || scheduleState.saving) return;
    scheduleState.token++;
    scheduleState.customers = customers;
    scheduleState.opener = opener || null;
    byId('scheduler-dialog-who').textContent = scheduleCustomerSummary(customers);
    byId('scheduler-dialog-form').reset();
    byId('scheduler-runat').min = localDatetimeValue(new Date(Date.now() + 60000));
    byId('scheduler-tz').textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;
    renderScheduleTemplateFields(null);
    applyScheduleType();
    message('scheduler-dialog-error', '');
    message('scheduler-dialog-status', '');
    schedulerDialog.showModal();
    byId('scheduler-runat').focus();
  }
  byId('cancel-scheduler').addEventListener('click', () => { if (!scheduleState.saving) schedulerDialog.close(); });
  schedulerDialog.addEventListener('cancel', (event) => { if (scheduleState.saving) event.preventDefault(); });
  schedulerDialog.addEventListener('close', () => { const opener = scheduleState.opener; scheduleState.opener = null; if (opener && opener.isConnected) opener.focus(); });
  function collectScheduleWhatsApp() {
    const template = scheduleState.template;
    if (!template) return { error: 'Choose a template.', focus: byId('scheduler-template') };
    const params = [];
    for (const ref of scheduleState.refs) {
      const value = ref.input.value.replace(/[\t\r\n]+/g, ' ').trim();
      if (!value) return { error: 'Enter the text for {{' + ref.key + '}}.', focus: ref.input };
      params.push(value);
    }
    return { payload: { template: { name: template.name, language: template.language, params } } };
  }
  function collectScheduleAiCall() {
    const agentId = byId('scheduler-agent').value;
    if (!agentId) return { error: 'Choose a ready voice agent.', focus: byId('scheduler-agent') };
    const payload = { agentId };
    const language = byId('scheduler-language').value;
    if (language) payload.language = language;
    const note = byId('scheduler-note').value.trim();
    if (note) payload.note = note;
    return { payload };
  }
  function collectScheduleBody() {
    const runAtInput = byId('scheduler-runat');
    if (!runAtInput.value) return { error: 'Choose when this runs.', focus: runAtInput };
    const runAt = new Date(runAtInput.value);
    if (Number.isNaN(runAt.getTime())) return { error: 'Choose a valid date and time.', focus: runAtInput };
    if (runAt.getTime() <= Date.now()) return { error: 'Choose a time in the future.', focus: runAtInput };
    const type = scheduleActionType();
    const result = type === 'whatsapp_template' ? collectScheduleWhatsApp() : type === 'ai_call' ? collectScheduleAiCall() : { payload: {} };
    if (result.error) return result;
    const body = { customerIds: scheduleState.customers.map((item) => item.id), actionType: type, runAt: runAt.toISOString(), payload: result.payload };
    const note = byId('scheduler-note').value.trim();
    if (note) body.note = note;
    return { body };
  }
  byId('scheduler-dialog-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (scheduleState.saving) return;
    message('scheduler-dialog-error', '');
    const collected = collectScheduleBody();
    if (collected.error) {
      message('scheduler-dialog-error', collected.error);
      collected.focus.focus();
      return;
    }
    scheduleState.saving = true;
    byId('scheduler-dialog-fields').disabled = true;
    message('scheduler-dialog-status', 'Scheduling\u2026');
    try {
      const data = await api('/scheduler/actions', { method: 'POST', body: JSON.stringify(collected.body) });
      message('scheduler-dialog-status', '');
      schedulerDialog.close();
      const created = Number.isInteger(data.created) ? data.created : 0;
      const skipped = Array.isArray(data.skipped) ? data.skipped.length : 0;
      const text = created + ' ' + plural(created, 'action', 'actions') + ' scheduled' + (skipped ? ', ' + skipped + ' skipped (customer not found).' : '.');
      selectedCustomers.clear();
      for (const box of customersListNode.querySelectorAll('.customer-select input')) box.checked = false;
      updateCustomerSelectionBar();
      message('customers-action-status', text);
      schedulerLoaded = false;
    } catch (error) {
      message('scheduler-dialog-status', '');
      message('scheduler-dialog-error', errorMessage(error));
    } finally {
      scheduleState.saving = false;
      byId('scheduler-dialog-fields').disabled = false;
    }
  });

  // ---- Automation rules ----
  const AUTOMATION_BASE = '/automation/rules';
  let automationRules = null;
  let automationBusy = false;
  function readAutomationRule(item) {
    if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || item.ruleType !== 'interested_no_followup' || !item.params || !Number.isInteger(item.params.afterHours)) {
      throw new Error('An automation rule could not be read. Please refresh.');
    }
    return {
      id: item.id, name: item.name, enabled: item.enabled === true, afterHours: item.params.afterHours,
      cooldownHours: Number.isInteger(item.cooldownHours) ? item.cooldownHours : 24,
      note: typeof item.note === 'string' ? item.note : ''
    };
  }
  function renderAutomationRule(rule) {
    const card = element('article', undefined, 'management-card cfg-rule');
    card.dataset.ruleId = rule.id;
    card.dataset.enabled = String(rule.enabled);
    const title = element('div', undefined, 'cfg-rule-title');
    title.append(element('h4', rule.name, 'cfg-rule-name'));
    const toggle = element('label', undefined, 'cfg-switch');
    const box = element('input');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.setAttribute('aria-label', 'Enabled: ' + rule.name);
    box.checked = rule.enabled;
    box.dataset.action = 'toggle';
    box.addEventListener('change', () => setAutomationEnabled(rule, box.checked));
    toggle.append(box, element('span', 'Enabled'));
    const head = element('div', undefined, 'cfg-rule-head');
    head.append(title, toggle);
    const facts = element('dl', undefined, 'cfg-facts');
    facts.append(
      fact('Notifies after', rule.afterHours + ' ' + plural(rule.afterHours, 'hour', 'hours') + ' with no WhatsApp message or call'),
      fact('Cooldown', cooldownText(rule.cooldownHours * 60) + ' per customer')
    );
    if (rule.note) facts.append(fact('Note', rule.note));
    const actions = element('div', undefined, 'actions');
    const edit = button('Edit', () => openAutomationDialog(rule, edit));
    edit.dataset.action = 'edit';
    edit.setAttribute('aria-label', 'Edit ' + rule.name);
    const remove = button('Delete', () => deleteAutomationRule(rule, remove), 'secondary delete-button');
    remove.dataset.action = 'delete';
    remove.setAttribute('aria-label', 'Delete ' + rule.name);
    actions.append(edit, remove);
    card.append(head, facts, actions);
    return card;
  }
  function renderAutomationRules(focus) {
    const list = byId('automation-list');
    if (!automationRules) list.replaceChildren();
    else if (!automationRules.length) list.replaceChildren(emptyState('No automation rules yet', 'Add a rule to notify the handling employee when a customer marked interested in an AI call has had no WhatsApp message or call for a while.'));
    else list.replaceChildren(...automationRules.map(renderAutomationRule));
    if (focus) focusRow('automation-list', 'data-rule-id', focus.id, focus.actions, 'config-automation-heading');
  }
  async function loadAutomationRules() {
    if (!features.customers) return;
    byId('automation-list').setAttribute('aria-busy', 'true');
    message('automation-error', '');
    byId('automation-retry').hidden = true;
    message('automation-status', automationRules ? '' : 'Loading automation rules\u2026');
    try {
      const data = await api(AUTOMATION_BASE);
      automationRules = Array.isArray(data.items) ? data.items.map(readAutomationRule) : [];
      message('automation-status', '');
      renderAutomationRules();
    } catch (error) {
      message('automation-status', '');
      message('automation-error', 'Could not load automation rules. ' + errorMessage(error));
      byId('automation-retry').hidden = false;
    } finally {
      byId('automation-list').setAttribute('aria-busy', 'false');
    }
  }
  byId('automation-retry').addEventListener('click', loadAutomationRules);
  async function runAutomationAction(focus, work) {
    if (automationBusy || !automationRules) return;
    automationBusy = true;
    for (const control of byId('automation-list').querySelectorAll('button, input')) control.disabled = true;
    message('automation-error', '');
    try { await work(); }
    catch (error) { message('automation-error', errorMessage(error)); }
    finally { automationBusy = false; renderAutomationRules(focus); }
  }
  function setAutomationEnabled(rule, enabled) {
    runAutomationAction({ id: rule.id, actions: ['toggle'] }, async () => {
      const data = await api(AUTOMATION_BASE + '/' + encodeURIComponent(rule.id), { method: 'PATCH', body: JSON.stringify({ enabled }) });
      automationRules = automationRules.map((item) => (item.id === rule.id ? readAutomationRule(data.rule) : item));
      message('automation-status', (enabled ? 'Turned on ' : 'Turned off ') + rule.name + '.');
    });
  }
  function deleteAutomationRule(rule, opener) {
    if (automationBusy) return;
    openConfigDelete({
      title: 'Delete this automation rule?',
      description: 'The handling employee will no longer be notified by this rule. This cannot be undone.',
      name: rule.name,
      confirmLabel: 'Delete rule',
      cancelLabel: 'Keep rule',
      opener,
      run: async () => {
        await api(AUTOMATION_BASE + '/' + encodeURIComponent(rule.id), { method: 'DELETE', body: '{}' });
        automationRules = automationRules.filter((item) => item.id !== rule.id);
        renderAutomationRules();
        message('automation-status', 'Deleted ' + rule.name + '.');
      },
      after: () => byId('config-automation-heading').focus()
    });
  }
  byId('automation-add').addEventListener('click', (event) => openAutomationDialog(null, event.currentTarget));

  // -- Automation dialog --
  const automationDialog = byId('automation-dialog');
  const autoDlg = { rule: null, opener: null, saving: false };
  function openAutomationDialog(rule, opener) {
    if (automationBusy) return;
    autoDlg.rule = rule;
    autoDlg.opener = opener || null;
    autoDlg.saving = false;
    byId('automation-form').reset();
    byId('automation-dialog-title').textContent = rule ? 'Edit automation rule' : 'Add automation rule';
    byId('confirm-automation').textContent = rule ? 'Save changes' : 'Add rule';
    if (rule) {
      byId('automation-name').value = rule.name;
      byId('automation-after-hours').value = String(rule.afterHours);
      byId('automation-cooldown').value = String(rule.cooldownHours);
      byId('automation-note').value = rule.note;
      byId('automation-enabled').checked = rule.enabled;
    }
    message('automation-dialog-error', '');
    message('automation-dialog-status', '');
    automationDialog.showModal();
    byId('automation-name').focus();
  }
  byId('cancel-automation').addEventListener('click', () => { if (!autoDlg.saving) automationDialog.close(); });
  automationDialog.addEventListener('cancel', (event) => { if (autoDlg.saving) event.preventDefault(); });
  automationDialog.addEventListener('close', () => { const opener = autoDlg.opener; autoDlg.opener = null; if (opener && opener.isConnected) opener.focus(); });
  byId('automation-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (autoDlg.saving) return;
    message('automation-dialog-error', '');
    const name = byId('automation-name').value.trim();
    if (!name) { message('automation-dialog-error', 'Enter a rule name.'); byId('automation-name').focus(); return; }
    const afterHours = Number(byId('automation-after-hours').value);
    if (!Number.isInteger(afterHours) || afterHours < 1 || afterHours > 720) { message('automation-dialog-error', 'Enter a whole number of hours from 1 to 720.'); byId('automation-after-hours').focus(); return; }
    const cooldownHours = Number(byId('automation-cooldown').value);
    if (!Number.isInteger(cooldownHours) || cooldownHours < 1 || cooldownHours > 720) { message('automation-dialog-error', 'Enter a whole number of hours from 1 to 720.'); byId('automation-cooldown').focus(); return; }
    const note = byId('automation-note').value.trim();
    const body = { name, params: { afterHours }, cooldownHours, enabled: byId('automation-enabled').checked };
    if (note) body.note = note;
    const rule = autoDlg.rule;
    autoDlg.saving = true;
    byId('automation-fields').disabled = true;
    message('automation-dialog-status', rule ? 'Saving\u2026' : 'Adding\u2026');
    try {
      const data = rule
        ? await api(AUTOMATION_BASE + '/' + encodeURIComponent(rule.id), { method: 'PATCH', body: JSON.stringify(body) })
        : await api(AUTOMATION_BASE, { method: 'POST', body: JSON.stringify({ ...body, ruleType: 'interested_no_followup' }) });
      const saved = readAutomationRule(data.rule);
      if (automationRules) automationRules = rule ? automationRules.map((item) => (item.id === saved.id ? saved : item)) : automationRules.concat(saved);
      automationDialog.close();
      renderAutomationRules({ id: saved.id, actions: ['edit'] });
      message('automation-status', (rule ? 'Saved ' : 'Added ') + saved.name + '.');
    } catch (error) {
      message('automation-dialog-status', '');
      message('automation-dialog-error', error.code === 'LIMIT_REACHED' ? 'The limit of 50 automation rules has been reached.' : errorMessage(error));
    } finally {
      autoDlg.saving = false;
      byId('automation-fields').disabled = false;
    }
  });
  function enterConfig() {
    settingsState.importedNote = '';
    loadSettings();
    voiceLoad();
    loadFeatures();
    renderAppPage();
    if (features.customers) loadAutomationRules();
    if (whatsappAvailable()) {
      loadAutoReplies();
      loadActivity();
      loadQuickMessages(false);
      Promise.resolve(loadTemplateImages()).then(loadTemplateCache);
    }
  }
  let employeesLoaded = false;
  let schedulerLoaded = false;
  let activeTab = null;
  const tabNames = ['call-history', 'analytics', 'customers', 'ai-calls', 'scheduler', 'whatsapp', 'employees', 'activity', 'config'];
  const tabTitles = { 'call-history': 'Call history', analytics: 'Call analytics', customers: 'Customers', 'ai-calls': 'AI calls', scheduler: 'Scheduled actions', whatsapp: 'WhatsApp chats', employees: 'Employees', activity: 'Activity', config: 'Config' };
  const tabDescriptions = { 'call-history': 'Calls and recordings, together.', analytics: 'Call volume, talk time, connect rates and busy hours across your team.', customers: 'Customers, who handles them, and their chats and calls.', 'ai-calls': 'Every call your AI voice agents placed or received: what was sent, what came back, transcripts and recordings.', scheduler: 'WhatsApp templates, AI calls and employee notifications queued to run later.', whatsapp: 'Stored WhatsApp conversations with customers.', employees: 'Manage people, enrolled devices and handovers.', activity: 'Who signed in, synced, messaged and changed what, newest first.', config: 'Features, WhatsApp, daily email, push notifications, AI voice agents, the Android app and automatic replies.' };
  function showTab() {
    const hashTab = location.hash.slice(1).split(/[?/]/)[0];
    const selected = tabNames.includes(hashTab) && tabAvailable(hashTab) ? hashTab : 'call-history';
    if (selected !== activeTab) {
      closePlayer();
      if (activeTab === 'config') { settingsState.generatedToken = ''; voiceState.reveal = null; }
      if (activeTab === 'call-history') cancelCallHistory();
      if (activeTab === 'analytics') cancelAnalytics();
      if (activeTab === 'ai-calls') aiTabClose();
      if (invitationExpiresAt || invitationPending) clearInvitation('The displayed code was cleared when leaving this view. Invitation history remains available.');
      if (selected === 'call-history') loadCallHistory();
    }
    const entering = selected !== activeTab;
    activeTab = selected;
    for (const name of tabNames) {
      const tab = byId(name + '-tab');
      tab.setAttribute('aria-selected', String(name === selected));
      tab.tabIndex = name === selected ? 0 : -1;
      const panel = byId(name + '-panel');
      const wasFocused = panel.contains(document.activeElement);
      panel.hidden = name !== selected;
      if (panel.hidden && wasFocused) byId(selected + '-tab').focus();
    }
    const title = tabTitles[selected];
    document.title = title + ' · Linekeep';
    byId('page-title').textContent = title;
    byId('page-description').textContent = tabDescriptions[selected];
    if (selected === 'analytics') openAnalytics(entering);
    if (selected === 'ai-calls') aiTabOpen(entering);
    if (selected === 'activity') openActivity(entering);
    if (selected === 'employees' && !employeesLoaded) {
      employeesLoaded = true;
      employeeList.load();
      deviceList.load();
      invitationList.load();
    }
    if (selected === 'customers' && !customersLoaded) {
      customersLoaded = true;
      customersList.load(true);
    }
    if (selected === 'scheduler' && !schedulerLoaded) {
      schedulerLoaded = true;
      schedulerList.load(true);
    }
    if (selected === 'config' && entering) enterConfig();
    if (selected === 'whatsapp' && !chatsLoaded) {
      chatsLoaded = true;
      liveWhatsAppStale = false;
      chatList.load(true);
    }
    if (selected === 'whatsapp' && entering && chatsLoaded && liveWhatsAppStale) {
      liveWhatsAppStale = false;
      chatList.refresh();
      if (chatConversation.displayed()) chatConversation.poll();
    }
    if (selected === 'whatsapp' && entering) chatConversation.markRead();
  }
  for (const name of tabNames) {
    byId(name + '-tab').addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', ' '].includes(event.key)) return;
      event.preventDefault();
      const available = tabNames.filter(tabAvailable);
      const index = available.indexOf(name);
      const target = event.key === 'Home' ? available[0] : event.key === 'End' ? available[available.length - 1] : event.key === ' ' ? name : available[(index + (event.key === 'ArrowRight' ? 1 : available.length - 1)) % available.length];
      location.hash = target;
      showTab();
      byId(target + '-tab').focus();
    });
  }
  window.addEventListener('hashchange', showTab);
  byId('call-history-timezone-note').textContent = 'Dates and times use ' + Intl.DateTimeFormat().resolvedOptions().timeZone + '. Number searches match literal text. Employee choices include the full directory.';
  loadDirectory();
  showTab();
  loadFeatures();
})();`;
