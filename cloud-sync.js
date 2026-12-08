const syncSettingsKey = 'workouts-sync-settings';
const workerOrigin = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.workers\.dev$/i;
const cloud = { settings: null, activities: [], next: null, loaded: false, activityError: '', activityRequest: 0, pending: null, busy: false };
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

async function portableSyncRecord(record) {
  return JSON.parse(await garminBackupDocument(record).text());
}

async function cloudRecords(record, settings = cloud.settings) {
  const raw = await syncFetch(syncPath(record.program), settings);
  const normalized = unpackGarminBackup(raw, record.program);
  return portableSyncRecord({ ...normalized, program: record.program });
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
  return entries;
}

function syncOrder(entry, existing) {
  if (!existing) return 1;
  return (entry.row.updatedAt || 0) - (existing.row.updatedAt || 0) || Number(entry.removed) - Number(existing.removed);
}

function syncDifference(left, right) {
  const known = syncEntries(right);
  return [...syncEntries(left).values()].filter(entry => syncOrder(entry, known.get(entry.key)) > 0);
}

function selectedSyncArchive(program, entries) {
  const result = { format: garminBackupFormat, version: 1, programId: program.id, workouts: [], deleted: [], notes: [] };
  for (const entry of entries) result[entry.group].push(entry.row);
  return result;
}

async function sendSyncEntries(program, entries, settings = cloud.settings) {
  const encoder = new TextEncoder();
  let batch = [];
  let bytes = 150;
  for (const entry of entries) {
    const size = encoder.encode(JSON.stringify(entry.row)).length + 1;
    if (size > 500000) throw new Error('В выбранных данных есть слишком большая запись.');
    if (bytes + size > 500000) {
      await syncFetch(syncPath(program), settings, selectedSyncArchive(program, batch));
      batch = [];
      bytes = 150;
    }
    batch.push(entry);
    bytes += size;
  }
  if (batch.length) await syncFetch(syncPath(program), settings, selectedSyncArchive(program, batch));
}

function syncDataPanel() {
  return `<div class="data-panel"><div><h2>Синхронизация устройств</h2><p>${cloud.settings
    ? 'Выберите тренировки и заметки для получения и отправки.'
    : 'Подключите личный сервер для переноса истории между устройствами.'}</p></div>
    <div class="garmin-actions">
      ${cloud.settings ? button('Выбрать данные', 'cloud-review', 'primary') : ''}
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
    <label class="cloud-checkbox"><input id="cloud-auto" type="checkbox" ${settings?.auto ? 'checked' : ''}> Автоматически отправлять новые записи и правки</label>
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
  const settings = { origin, token, auto: form.querySelector('#cloud-auto').checked };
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
    scheduleCloudSend();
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
  dialog.close();
  render(false);
  announce('Синхронизация отключена на этом устройстве.');
}

function scheduleCloudSend() {
  if (!cloud.settings?.auto || !state.program) return;
  clearTimeout(syncTimer);
  const settings = cloud.settings;
  syncTimer = setTimeout(() => {
    sendQueue = sendQueue.then(async () => {
      if (settings !== cloud.settings || !navigator.onLine || cloud.busy || !state.program) return;
      const record = workspaceRecord();
      const local = await portableSyncRecord(record);
      const remote = await cloudRecords(record, settings);
      const entries = syncDifference(local, remote);
      await sendSyncEntries(record.program, entries, settings);
    }).catch(() => {});
  }, 900);
}

function syncEntryLabel(entry, known) {
  const row = entry.row;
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
    const [remote, local] = await Promise.all([cloudRecords(record), portableSyncRecord(record)]);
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
    if (incoming.length) {
      const records = unpackGarminBackup(selectedSyncArchive(pending.program, incoming), pending.program);
      if (!await commitGarmin(records, false)) return;
    }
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

function garminConnectPanel() {
  if (!cloud.settings) return `<div class="data-panel"><div><h2>Garmin Connect</h2><p>Подключите синхронизацию для выбора тренировок прямо из Garmin.</p></div>
      ${button('Открыть настройки', 'data')}</div>`;
  return `<section class="import-receipt" aria-labelledby="cloud-garmin-heading">
    <h2 id="cloud-garmin-heading">Тренировки из Garmin Connect</h2>
    <div class="sync-action-row">${button('Обновить список', 'cloud-garmin-refresh', 'secondary')}
      ${button('Заменить ключ Garmin', 'cloud-garmin-key', 'quiet')}
      ${cloud.next !== null ? button('Более ранние', 'cloud-garmin-more', 'quiet') : ''}</div>
    ${cloud.activityError ? `<p role="status">${escapeText(cloud.activityError)}</p>` :
      cloud.loaded && !cloud.activities.length ? '<p>В этом списке пока нет силовых тренировок.</p>' : ''}
    ${cloud.activities.length ? `<ul class="garmin-workouts">${cloud.activities.map(row => {
      const known = state.imported.some(workout => workout.garminActivityId === row.id);
      return `<li class="garmin-workout"><div><time datetime="${row.date}">${displayDate(row.date)}</time>
        <p>${escapeText(row.title)}</p></div>
        ${known ? '<span>В истории</span>' : button('Проверить и загрузить', 'cloud-load-garmin', 'secondary', `data-record="${row.id}"`)}</li>`;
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
