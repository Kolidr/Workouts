const syncSettingsKey = 'workouts-sync-settings';
const workerOrigin = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.workers\.dev$/i;
const syncInterval = 60000;
const syncEncoder = new TextEncoder();
const cloud = { settings: null, activities: [], next: null, loaded: false, activityError: '', activityRequest: 0,
  pending: null, busy: false, status: '', showHidden: false };
let syncTimer;
let sendQueue = Promise.resolve();

function syncOrigin(value) {
  try {
    const url = new URL(value.trim());
    if (workerOrigin.test(url.origin) && !url.username && !url.password && url.pathname === '/' &&
        !url.search && !url.hash && !url.port) return url.origin;
  } catch {}
  return '';
}

async function syncFetch(path, settings = cloud.settings, body) {
  if (!settings) throw new Error('Сначала подключите синхронизацию во вкладке «Данные».');
  const headers = { Authorization: `Bearer ${settings.token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 22000);
  try {
    const response = await fetch(new URL(path, settings.origin), {
      method: body === undefined ? 'GET' : 'POST',
      headers, body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: abort.signal
    });
    if (!response.ok) {
      const info = await response.json().catch(() => null);
      throw new Error(typeof info?.error === 'string' ? info.error : 'Сервер синхронизации не ответил на запрос.');
    }
    return path.startsWith('/garmin/fit/') ? await response.arrayBuffer() : await response.json();
  } catch (error) {
    if (error instanceof TypeError || error.name === 'AbortError') throw new Error('Сервер недоступен. Проверьте адрес и интернет.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function syncPath(program) {
  return `/sync?program=${encodeURIComponent(program.id)}`;
}

function portableSyncRecord(record) {
  const visibility = Object.entries(cleanGarminVisibility(record.garminVisibility)).map(([id, row]) =>
    ({ id, hidden: row.hidden, updatedAt: row.updatedAt }));
  return { ...portableGarminArchive(record), checks: portableSetChecks(record), visibility };
}

async function cloudRecords(record, settings = cloud.settings) {
  const raw = await syncFetch(syncPath(record.program), settings);
  const normalized = unpackGarminBackup(raw, record.program, true);
  const portable = portableSyncRecord({ ...normalized, program: record.program });
  portable.unavailable = normalized.unavailable;
  portable.checks = (raw.checks || []).flatMap(row => {
    const local = localSetCheck(row, record.program);
    return local ? [{ ...row, movementId: local.movementId }] : [];
  });
  portable.visibility = (raw.visibility || []).flatMap(row => {
    if (!garminActivityKey.test(row?.id || '') || typeof row.hidden !== 'boolean' ||
        !Number.isSafeInteger(row.updatedAt) || row.updatedAt < 0) return [];
    return [{ id: row.id, hidden: row.hidden, updatedAt: row.updatedAt }];
  });
  return portable;
}

function syncEntries(archive) {
  const entries = new Map();
  function put(group, row, key, removed = false) {
    const entry = { group, row, key, removed };
    if (!entries.has(key) || syncOrder(entry, entries.get(key)) >= 0) entries.set(key, entry);
  }
  for (const row of archive.workouts) put('workouts', row, `workout:${row.id}`);
  for (const row of archive.deleted) put('deleted', row, `workout:${row.id}`, true);
  for (const row of archive.notes) put('notes', row, `note:${row.day}:${row.slotIds[0]}`, !row.text);
  for (const row of archive.checks || []) put('checks', row, `check:${row.day}:${row.movementId}:${row.set}`, !row.status);
  for (const row of archive.visibility || []) put('visibility', row, `visibility:${row.id}`, row.hidden);
  return entries;
}

function syncOrder(entry, existing) {
  if (!existing) return 1;
  const version = (entry.row.updatedAt || 0) - (existing.row.updatedAt || 0) || Number(entry.removed) - Number(existing.removed);
  if (version) return version;
  const current = JSON.stringify(entry.row);
  const previous = JSON.stringify(existing.row);
  if (current === previous) return 0;
  const first = syncEncoder.encode(current);
  const second = syncEncoder.encode(previous);
  for (let i = 0; i < Math.min(first.length, second.length); i++) {
    if (first[i] !== second[i]) return first[i] - second[i];
  }
  return first.length - second.length;
}

function syncDifference(left, right) {
  const known = syncEntries(right);
  return [...syncEntries(left).values()].filter(entry => !right.unavailable?.has(entry.key) && syncOrder(entry, known.get(entry.key)) > 0);
}

function selectedSyncArchive(program, entries) {
  const result = { format: garminBackupFormat, version: 1, programId: program.id,
    workouts: [], deleted: [], notes: [], checks: [], visibility: [] };
  for (const entry of entries) result[entry.group].push(entry.row);
  return result;
}

async function sendSyncEntries(program, entries, settings = cloud.settings, ready = () => true) {
  let batch = [];
  let bytes = 150;
  for (const entry of entries) {
    const size = syncEncoder.encode(JSON.stringify(entry.row)).length + 1;
    if (size > 500000) throw new Error('В выбранных данных есть слишком большая запись.');
    if (bytes + size > 500000) {
      if (!ready()) return false;
      await syncFetch(syncPath(program), settings, selectedSyncArchive(program, batch));
      batch = [];
      bytes = 150;
    }
    batch.push(entry);
    bytes += size;
  }
  if (batch.length) {
    if (!ready()) return false;
    await syncFetch(syncPath(program), settings, selectedSyncArchive(program, batch));
  }
  return true;
}

function syncDataPanel() {
  return `<div class="data-panel"><div><h2>Синхронизация устройств</h2><p>${cloud.settings
    ? (cloud.settings.auto ? 'Автоматический обмен включён.' : 'Автоматический обмен выключен.')
    : 'Подключите личный сервер для переноса истории между устройствами.'}</p>
    ${cloud.settings ? `<p id="cloud-sync-status" role="status">${escapeText(cloud.status)}</p>` : ''}</div>
    <div class="garmin-actions">
      ${cloud.settings ? button('Синхронизировать сейчас', 'cloud-sync-now', 'primary') : ''}
      ${cloud.settings ? button('Выбрать данные', 'cloud-review') : ''}
      ${button(cloud.settings ? 'Настроить' : 'Подключить', 'cloud-settings')}
    </div></div>`;
}

function openCloudSettings() {
  const settings = cloud.settings;
  openDialog('Синхронизация устройств', `<form id="cloud-settings-form" class="cloud-form">
    <label for="cloud-origin">Адрес сервера<input id="cloud-origin" type="url" required autocomplete="off"
      value="${escapeText(settings?.origin || '')}" placeholder="https://workouts.example.workers.dev"></label>
    <label for="cloud-token">Код доступа к Workouts<input id="cloud-token" type="password" maxlength="256" minlength="32"
      ${settings ? 'placeholder="Текущий код сохранён"' : 'required'} autocomplete="off"></label>
    <label class="cloud-checkbox"><input id="cloud-auto" type="checkbox" ${settings?.auto !== false ? 'checked' : ''}> Автоматически получать и отправлять изменения</label>
    <div class="dialog-actions"><button class="button primary" type="submit">Подключить</button>
      ${settings ? button('Отключить', 'cloud-disconnect', 'quiet') : ''}</div>
    </form>`);
}

async function saveCloudSettings(form) {
  const origin = syncOrigin(form.querySelector('#cloud-origin').value);
  const token = form.querySelector('#cloud-token').value.trim() || (origin === cloud.settings?.origin ? cloud.settings.token : '');
  if (!origin || token.length < 32 || token.length > 256 || !/^[\x21-\x7e]+$/.test(token)) {
    announce('Укажите HTTPS-адрес Worker и код доступа от 32 символов.');
    return;
  }
  const settings = { origin, token, auto: form.querySelector('#cloud-auto').checked, modeVersion: 2 };
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    await cloudRecords(workspaceRecord(), settings);
    await techniqueStorage('readwrite', store => store.put(settings, syncSettingsKey));
    cloud.settings = settings;
    cloud.activityRequest++;
    cloud.loaded = false;
    cloud.activityError = '';
    cloud.activities = [];
    cloud.next = null;
    dialog.close();
    render(false);
    announce('Синхронизация подключена.');
    scheduleCloudSync();
  } catch (error) {
    announce(error.message);
  } finally {
    submit.disabled = false;
  }
}

async function disconnectCloud() {
  await sendQueue;
  await techniqueStorage('readwrite', store => store.delete(syncSettingsKey));
  cloud.settings = null;
  cloud.activityRequest++;
  cloud.activities = [];
  cloud.loaded = false;
  cloud.activityError = '';
  cloud.status = '';
  dialog.close();
  render(false);
  announce('Синхронизация отключена на этом устройстве.');
}

function showSyncStatus(message) {
  cloud.status = message;
  const status = document.querySelector('#cloud-sync-status');
  if (status) status.textContent = message;
}

function queueCloudSync(manual = false) {
  const settings = cloud.settings;
  if (!settings || (!manual && !settings.auto)) return sendQueue;
  const ready = () => settings === cloud.settings && state.program && !state.busy && !cloud.busy && !state.draft && !dialog.open;
  sendQueue = sendQueue.then(async () => {
    if (!ready() || (!manual && document.hidden)) return;
    if (!navigator.onLine) {
      showSyncStatus('Нет сети. Изменения сохранены на устройстве.');
      return;
    }
    try {
      await writes;
      if (!ready()) return;
      const record = workspaceRecord();
      let remote = await cloudRecords(record, settings);
      if (!ready() || state.program !== record.program) return;
      const local = portableSyncRecord(workspaceRecord());
      const entries = syncDifference(local, remote);
      if (entries.length) {
        if (!await sendSyncEntries(record.program, entries, settings, () => ready() && state.program === record.program)) return;
        remote = await cloudRecords(record, settings);
      }
      if (!ready() || state.program !== record.program) return;
      const current = portableSyncRecord(workspaceRecord());
      const incoming = syncDifference(remote, current);
      if (incoming.length) {
        if (!await receiveSyncEntries(record.program, incoming)) return;
        render(false);
      }
      const time = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' }).format(new Date());
      const remaining = remote.unavailable.size;
      showSyncStatus(`Синхронизировано в ${time}${remaining ? `. Нужна актуальная программа для записей: ${remaining}.` : ''}`);
      if (manual) announce('Данные синхронизированы.');
    } catch (error) {
      showSyncStatus(`Синхронизация ожидает повтора. ${error.message}`);
      if (manual) announce(error.message);
    }
  });
  return sendQueue;
}

function scheduleCloudSync() {
  if (!cloud.settings?.auto || !state.program) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(queueCloudSync, 900);
}

async function receiveSyncEntries(program, entries) {
  const archive = selectedSyncArchive(program, entries);
  return commitGarmin({ ...unpackGarminBackup(archive, program), checks: archive.checks, visibility: archive.visibility }, false, true);
}

function syncEntryLabel(entry, known) {
  const row = entry.row;
  if (entry.group === 'visibility') {
    const activity = cloud.activities.find(item => item.id === row.id);
    return `${activity ? `${displayDate(activity.date)} · ` : ''}${row.hidden ? 'Тренировка скрыта в Garmin' : 'Тренировка возвращена в список Garmin'}`;
  }
  if (entry.group === 'checks') {
    const move = days[row.day]?.flatMap(slot => [slot, ...slot.variants]).find(move => move.id === row.movementId);
    const label = { done: 'выполнен', skipped: 'пропущен', '': 'отметка снята' };
    return `День ${row.day + 1} · ${move?.title || 'Упражнение'} · Подход ${row.set + 1} · ${label[row.status]}`;
  }
  if (entry.group === 'notes') {
    const slot = days[row.day]?.find(slot => [slot, ...slot.variants].some(move => row.slotIds.includes(move.id)));
    return `День ${row.day + 1} · ${slot?.title || 'Упражнение'} · ${entry.removed ? 'удаление заметки' : row.text.slice(0, 100)}`;
  }
  const workout = entry.group === 'deleted' ? known.get(entry.key)?.row : row;
  return workout?.date
    ? `${displayDate(workout.date)} · День ${workout.day + 1} · ${entry.removed ? 'удаление тренировки' : nameForSets(row.sets.length)}`
    : 'Удаление тренировки';
}

function syncChoices(group, title, entries, known) {
  return `<fieldset class="cloud-selection"><legend>${title}</legend>
    ${entries.length ? `<label class="cloud-checkbox"><input type="checkbox" data-sync-all="${group}"> Выбрать всё</label>
    ${entries.map((entry, index) => `<label class="cloud-checkbox"><input type="checkbox" name="${group}" value="${index}">
      <span>${escapeText(syncEntryLabel(entry, known))}</span></label>`).join('')}` : '<p>Изменений нет.</p>'}
  </fieldset>`;
}

async function reviewCloudSync() {
  if (cloud.busy || !cloud.settings || !state.program) return;
  const record = workspaceRecord();
  cloud.busy = true;
  try {
    await sendQueue;
    const remote = await cloudRecords(record);
    const local = portableSyncRecord(record);
    if (state.program !== record.program || state.screen !== 'data') return;
    const incoming = syncDifference(remote, local);
    const outgoing = syncDifference(local, remote);
    cloud.pending = { program: record.program, incoming, outgoing };
    openDialog('Синхронизация устройств', `<form id="cloud-review-form" class="cloud-form">
      ${syncChoices('incoming', 'Получить на это устройство', incoming, syncEntries(local))}
      ${syncChoices('outgoing', 'Отправить с этого устройства', outgoing, syncEntries(remote))}
      <button class="button primary" type="submit" ${incoming.length || outgoing.length ? '' : 'disabled'}>Применить выбранное</button></form>`);
  } catch (error) {
    announce(error.message);
  } finally {
    cloud.busy = false;
  }
}

async function applyCloudSelection(form) {
  const pending = cloud.pending;
  if (cloud.busy || !pending || state.program !== pending.program) return;
  const selection = new FormData(form);
  const incoming = selection.getAll('incoming').map(index => pending.incoming[index]).filter(Boolean);
  const outgoing = selection.getAll('outgoing').map(index => pending.outgoing[index]).filter(Boolean);
  if (!incoming.length && !outgoing.length) {
    announce('Выберите записи для синхронизации.');
    return;
  }
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  cloud.busy = true;
  try {
    if (outgoing.length) await sendSyncEntries(pending.program, outgoing);
    if (incoming.length && !await receiveSyncEntries(pending.program, incoming)) return;
    cloud.pending = null;
    dialog.close();
    render(false);
    announce('Выбранные данные синхронизированы.');
  } catch (error) {
    announce(error.message);
  } finally {
    cloud.busy = false;
    submit.disabled = false;
  }
}

function garminNamedDay(title) {
  const match = /(?:^|[^\p{L}\d])день\s*([1-9]\d?)(?!\d)/iu.exec(title);
  return match ? Number(match[1]) - 1 : null;
}

function remainingGarminActivities() {
  const linked = new Set(state.imported.map(row => row.garminActivityId).filter(Boolean));
  const candidates = cloud.activities.filter(row => !linked.has(row.id));
  const legacyByDate = new Map();
  for (const workout of state.imported) {
    if (workout.garminActivityId) continue;
    if (!legacyByDate.has(workout.date)) legacyByDate.set(workout.date, []);
    legacyByDate.get(workout.date).push(workout);
  }
  const taken = new Set();
  const matched = new Set();
  for (const row of candidates) {
    const day = garminNamedDay(row.title);
    const workout = legacyByDate.get(row.date)?.find(workout => workout.day === day && !taken.has(workout.id));
    if (workout) {
      matched.add(row.id);
      taken.add(workout.id);
    }
  }
  const counts = new Map();
  for (const row of candidates) if (!matched.has(row.id)) counts.set(row.date, (counts.get(row.date) || 0) + 1);
  return candidates.filter(row => !matched.has(row.id) && !(garminNamedDay(row.title) === null && counts.get(row.date) === 1 &&
    legacyByDate.get(row.date)?.filter(workout => !taken.has(workout.id)).length === 1));
}

async function setGarminVisibility(id, hidden) {
  if (!garminActivityKey.test(id || '') || state.busy || !state.program) return;
  const previous = state.garminVisibility[id];
  const updatedAt = Math.max(Date.now(), (previous?.updatedAt || 0) + 1);
  if (!await commitGarmin({ imported: [], visibility: [{ id, hidden, updatedAt }] })) return;
  render(false);
  announce(hidden ? 'Тренировка скрыта.' : 'Тренировка возвращена в список.');
}

function garminConnectPanel() {
  if (!cloud.settings) return `<div class="data-panel"><div><h2>Garmin Connect</h2><p>Подключите синхронизацию для выбора тренировок прямо из Garmin.</p></div>
      ${button('Открыть настройки', 'data')}</div>`;
  const hiddenCount = Object.values(state.garminVisibility).filter(row => row.hidden).length;
  const activities = remainingGarminActivities().filter(row => Boolean(state.garminVisibility[row.id]?.hidden) === cloud.showHidden);
  return `<section class="import-receipt" aria-labelledby="cloud-garmin-heading">
    <h2 id="cloud-garmin-heading">Тренировки из Garmin Connect</h2>
    <div class="sync-action-row">${button('Обновить список', 'cloud-garmin-refresh', 'secondary')}
      ${button('Заменить ключ Garmin', 'cloud-garmin-key', 'quiet')}
      ${hiddenCount || cloud.showHidden ? button(cloud.showHidden ? 'Новые тренировки' : `Скрытые (${hiddenCount})`, 'cloud-toggle-hidden', 'quiet') : ''}
      ${cloud.next !== null ? button('Более ранние', 'cloud-garmin-more', 'quiet') : ''}</div>
    ${cloud.activityError ? `<p role="status">${escapeText(cloud.activityError)}</p>` :
      cloud.loaded && !activities.length ? `<p>${cloud.showHidden ? 'Скрытых тренировок на загруженных страницах нет.' : 'Новых силовых тренировок на загруженных страницах нет.'}</p>` : ''}
    ${activities.length ? `<ul class="garmin-workouts">${activities.map(row => {
      return `<li class="garmin-workout"><div><time datetime="${row.date}">${displayDate(row.date)}</time>
        <p>${escapeText(row.title)}</p></div><div class="garmin-actions">
        ${cloud.showHidden ? button('Вернуть в список', 'cloud-show-garmin', 'secondary', `data-record="${row.id}"`) :
          button('Проверить и загрузить', 'cloud-load-garmin', 'secondary', `data-record="${row.id}"`) +
          button('Скрыть', 'cloud-hide-garmin', 'quiet', `data-record="${row.id}"`)}</div></li>`;
    }).join('')}</ul>` : ''}
  </section>`;
}

function openGarminKeySettings() {
  openDialog('Ключ Garmin Connect', `<form id="garmin-key-form" class="cloud-form" autocomplete="off">
    <p>Вставьте новый личный ключ Garmin. Он будет проверен и сохранён для всех подключённых устройств.</p>
    <label for="garmin-personal-key">Новый ключ<input id="garmin-personal-key" type="password"
      minlength="16" maxlength="512" required autocomplete="off" autocapitalize="none" spellcheck="false"></label>
    <button class="button primary" type="submit">Проверить и сохранить</button>
  </form>`);
}

async function saveGarminKey(form) {
  if (cloud.busy || !cloud.settings) return;
  const field = form.querySelector('#garmin-personal-key');
  const submit = form.querySelector('[type=submit]');
  const key = field.value.trim();
  field.value = '';
  if (!/^[\x21-\x7e]{16,512}$/.test(key)) {
    announce('Введите новый личный ключ Garmin.');
    return;
  }
  submit.disabled = true;
  cloud.busy = true;
  try {
    await syncFetch('/garmin/key', cloud.settings, { key });
    dialog.close();
    announce('Новый ключ Garmin сохранён.');
    await listGarminActivities(false);
  } catch (error) {
    announce(error.message);
  } finally {
    cloud.busy = false;
    submit.disabled = false;
  }
}

async function listGarminActivities(append) {
  if (!cloud.settings || (append && cloud.next === null) || state.draft) return;
  const request = ++cloud.activityRequest;
  cloud.loaded = true;
  try {
    const page = await syncFetch(`/garmin/activities?start=${append ? cloud.next : 0}`);
    if (request !== cloud.activityRequest) return;
    if (!Array.isArray(page?.activities)) throw new Error('Garmin Connect вернул неизвестный формат.');
    cloud.activityError = '';
    const items = page.activities.filter(row => typeof row?.id === 'string' && /^[1-9]\d{0,19}$/.test(row.id) &&
      validGarminDate(row.date) && typeof row.title === 'string');
    const combined = [...(append ? cloud.activities : []), ...items];
    cloud.activities = [...new Map(combined.map(row => [row.id, row])).values()]
      .sort((a, b) => b.date.localeCompare(a.date));
    cloud.next = Number.isSafeInteger(page.next) && page.next > 0 ? page.next : null;
    if (state.screen === 'garmin' && !state.draft) render(false);
  } catch (error) {
    if (request !== cloud.activityRequest) return;
    cloud.activityError = error.message;
    if (state.screen === 'garmin' && !state.draft) render(false);
  }
}

async function loadGarminActivity(id) {
  if (state.busy || state.draft || !/^[1-9]\d{0,19}$/.test(id || '')) return;
  const request = ++state.fileRequest;
  const program = state.program;
  state.busy = true;
  try {
    const bytes = await syncFetch(`/garmin/fit/${id}`);
    if (request !== state.fileRequest || state.screen !== 'garmin' || state.program !== program) return;
    const workout = readFitWorkout(bytes, 'Garmin Connect');
    if (state.imported.some(row => row.id === workout.id || row.garminActivityId === id)) {
      announce('Эта тренировка уже есть в истории. Откройте её для редактирования.');
      return;
    }
    loadDraft({ ...workout, garminActivityId: id }, true);
  } catch (error) {
    announce(error.message);
  } finally {
    state.busy = false;
  }
}
