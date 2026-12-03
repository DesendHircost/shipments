'use strict';

(() => {
  const byId = id => document.getElementById(id);
  const records = byId('records');
  const search = byId('search');
  const filter = byId('status-filter');
  const refreshButton = byId('refresh');
  const mode = document.documentElement.dataset.mode || 'pages';
  const navigation = [...document.querySelectorAll('button[data-section]')];
  const loadedKey = window.MonitorAccess.linkKey();
  const pageSize = 30;
  const sections = {
    shipments: {
      key: 'shipments', title: 'Отгрузки', search: 'Найти спецификацию, маршрут, товар…',
      metrics: [['В пути', 'moving'], ['Приняты', 'done'], ['Задерживаются', 'late']],
    },
    packing: {
      key: 'tasks', title: 'Упаковка', search: 'Найти фабрику, задание, бренд…',
      metrics: [['Запланировано', 'waiting'], ['В работе', 'moving'], ['Обработано', 'done']],
    },
    tasks: {key: 'boardTasks', title: 'Задачи'},
    accessories: {
      key: 'accessories', title: 'Аксессуары', search: 'Найти товар, заказ, направление…',
      metrics: [['В пути', 'moving'], ['Не отправлено', 'waiting'], ['Принято', 'done']],
    },
  };
  const sectionState = Object.fromEntries(Object.keys(sections).map(key =>
    [key, {query: '', status: '', limit: pageSize, opened: new Set()}]));
  const timestamp = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const normal = value => value.toLocaleLowerCase('ru').replace(/ё/g, 'е').trim();
  let section = 'shipments';
  let snapshot = null;
  let activeRows = [];
  let lastResponse = '';
  let busy = false;
  let driveSource = null;
  let driveCheckFailed = false;
  const cacheName = 'hc-monitor-drive-cache-v1';
  const encoder = new TextEncoder();
  const weekSelect = byId('week-select');
  const boardDeck = byId('board-deck');
  const boardColumns = ['Hircost', 'Лансет', 'Китай', 'Казахстан', 'Бухгалтерия'];
  let boardColumn = 0;
  const weekDate = new Intl.DateTimeFormat('ru-RU', {day:'numeric',month:'short',year:'numeric',timeZone:'UTC'});
  const dayHeading = new Intl.DateTimeFormat('ru-RU', {weekday:'long',day:'numeric',month:'long',timeZone:'UTC'});
  const moscowDay = new Intl.DateTimeFormat('sv-SE', {year:'numeric',month:'2-digit',day:'2-digit',timeZone:'Europe/Moscow'});
  let selectedWeek = null;
  if (mode === 'pages') {
    const requested = new URLSearchParams(location.search).get('week');
    if (requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) && monday(requested) === requested) selectedWeek = requested;
  }

  function calendarDate(iso) {
    return new Date(iso+'T00:00:00Z');
  }

  function shiftDay(iso, days) {
    const date = calendarDate(iso);
    date.setUTCDate(date.getUTCDate()+days);
    return date.toISOString().slice(0,10);
  }

  function monday(iso) {
    const date = calendarDate(iso);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !Number.isFinite(date.getTime())) return 'undated';
    return shiftDay(iso, -((date.getUTCDay()+6)%7));
  }

  function currentWeek() {
    return monday(moscowDay.format(new Date()));
  }

  function weekLabel(key) {
    const start = calendarDate(key);
    const end = calendarDate(shiftDay(key,6));
    return weekDate.formatRange ? weekDate.formatRange(start,end) : weekDate.format(start)+' – '+weekDate.format(end);
  }

  function packingRows(rows) {
    const current = currentWeek();
    const selected = selectedWeek || current;
    const weeks = new Map([[current,0],[selected,0]]);
    const result = [];
    for (const row of rows) {
      const key = monday(row.date);
      weeks.set(key, (weeks.get(key) || 0)+1);
      if (key === selected) result.push(row);
    }
    const options = [...weeks.keys()].sort((a,b) => a === b ? 0 : a === 'undated' ? 1 : b === 'undated' ? -1 : b.localeCompare(a));
    weekSelect.replaceChildren(...options.map(key => {
      const label = key === 'undated' ? 'Без даты' : weekLabel(key);
      return new Option(label+' · '+weeks.get(key), key);
    }));
    weekSelect.value = selected;
    byId('week-prev').disabled = byId('week-next').disabled = selected === 'undated';
    byId('week-current').hidden = selected === current;
    return result;
  }

  function changeWeek(key) {
    selectedWeek = key === currentWeek() ? null : key;
    if (mode === 'pages') {
      const url = new URL(location.href);
      if (selectedWeek && key !== 'undated') url.searchParams.set('week', key);
      else url.searchParams.delete('week');
      history.replaceState(null, '', url);
    }
    paintSection();
  }
  weekSelect.addEventListener('change', () => changeWeek(weekSelect.value));
  byId('week-prev').addEventListener('click', () => changeWeek(shiftDay(weekSelect.value,-7)));
  byId('week-next').addEventListener('click', () => changeWeek(shiftDay(weekSelect.value,7)));
  byId('week-current').addEventListener('click', () => {changeWeek(currentWeek()); weekSelect.focus()});

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  function statusTone(status) {
    const s = normal(status);
    if (s.startsWith('в пути') || s === 'в дороге' || s === 'в работе') return 'moving';
    if (['принято', 'принята', 'доставлено', 'обработано'].includes(s)) return 'done';
    if (['задерживается', 'просрочено'].includes(s)) return 'late';
    if (['запланировано', 'не отправлено', 'в подготовке'].includes(s)) return 'waiting';
    return 'neutral';
  }

  function validate(data) {
    if (data?.schemaVersion !== 1 || !data.sections ||
        !(data.updatedAt === null || (typeof data.updatedAt === 'string' && Number.isFinite(Date.parse(data.updatedAt))))) {
      throw new Error('snapshot');
    }
    for (const {key} of Object.values(sections)) {
      const rows = data.sections[key];
      if (key === 'boardTasks' && rows === undefined) continue;
      if (!Array.isArray(rows)) throw new Error('snapshot');
      const ids = new Set();
      for (const row of rows) {
        if (!row || !['id','title','subtitle','brand','status','date'].every(k => typeof row[k] === 'string') ||
            !row.id || ids.has(row.id) || !Array.isArray(row.fields) || !row.fields.every(pair =>
              Array.isArray(pair) && pair.length === 2 && pair.every(value => typeof value === 'string'))) {
          throw new Error('snapshot');
        }
        ids.add(row.id);
      }
    }
    return data;
  }

  function showPlaceholder(message) {
    records.replaceChildren(element('p', 'empty', message));
    byId('result-count').textContent = '';
  }

  function recordNode(row) {
    const details = element('details', 'record');
    details.dataset.id = row.id;
    details.open = sectionState[section].opened.has(row.id);
    const summary = element('summary');
    const main = element('span', 'record-main');
    main.append(element('strong', 'record-title', row.title));
    const meta = [];
    if (section !== 'tasks' && row.brand && !normal(row.subtitle).includes(normal(row.brand))) meta.push(row.brand);
    if (row.subtitle) meta.push(row.subtitle);
    if (section !== 'packing' && /^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
      const date = row.date.split('-').reverse().join('.');
      if (!row.subtitle.includes(date)) meta.push((section === 'tasks' ? 'Срок ' : 'План ') + date);
    }
    if (meta.length) main.append(element('span', 'record-meta', meta.join(' · ')));
    const status = element('span', 'status', row.status || 'Без статуса');
    status.dataset.tone = statusTone(row.status);
    summary.append(main, status);
    details.append(summary);
    const list = element('dl', 'record-fields');
    for (const [label, value] of row.fields) {
      if (!value.trim()) continue;
      const field = element('div');
      field.append(element('dt', '', label), element('dd', '', value));
      list.append(field);
    }
    details.append(list.childElementCount ? list : element('p', 'empty', 'Дополнительные сведения не указаны.'));
    return details;
  }

  function showColumn(index) {
    boardColumn = index;
    byId('board-column').textContent = boardColumns[index];
    byId('board-position').textContent = 'Задачи · ' + (index + 1) + ' из ' + boardColumns.length;
    byId('board-prev').disabled = index === 0;
    byId('board-next').disabled = index === boardColumns.length - 1;
    Array.from(boardDeck.children).forEach((page, i) => { page.inert = i !== index; });
  }

  function moveColumn(index) {
    if (index < 0 || index >= boardColumns.length) return;
    boardDeck.scrollTo({left: index * boardDeck.clientWidth});
    showColumn(index);
  }
  byId('board-prev').addEventListener('click', () => moveColumn(boardColumn - 1));
  byId('board-next').addEventListener('click', () => moveColumn(boardColumn + 1));
  boardDeck.addEventListener('keydown', event => {
    const step = {ArrowLeft: -1, ArrowRight: 1}[event.key];
    if (step) { event.preventDefault(); moveColumn(boardColumn + step); }
  });
  boardDeck.addEventListener('scroll', () => {
    if (!boardDeck.clientWidth) return;
    const index = Math.max(0, Math.min(boardColumns.length - 1, Math.round(boardDeck.scrollLeft / boardDeck.clientWidth)));
    if (index !== boardColumn) showColumn(index);
  }, {passive: true});

  function paintBoard() {
    const rows = snapshot.sections.boardTasks;
    const positions = Array.from(boardDeck.children, page => page.scrollTop);
    const pages = boardColumns.map(name => {
      const page = element('section', 'board-page');
      page.setAttribute('aria-label', name);
      const tasks = rows?.filter(row => row.brand === name || (name === 'Hircost' && row.brand === 'Хиркос')) || [];
      page.append(...tasks.map(recordNode));
      if (!tasks.length) {
        page.append(element('p', 'empty', rows ? 'В этом столбце пока нет задач.' : 'В этой выгрузке ещё нет доски задач.'));
      }
      return page;
    });
    boardDeck.replaceChildren(...pages);
    pages.forEach((page, i) => { page.scrollTop = positions[i] || 0; });
    byId('section-count').textContent = rows ? String(rows.length) : '—';
    moveColumn(boardColumn);
  }

  function paintList() {
    if (!snapshot) return;
    const state = sectionState[section];
    const words = normal(state.query).split(/\s+/).filter(Boolean);
    const filtered = activeRows.filter(({row, searchable}) =>
      (!state.status || (row.status || 'Без статуса') === state.status) && words.every(word => searchable.includes(word)));
    if (!filtered.length) {
      showPlaceholder(activeRows.length ? 'Совпадений нет. Измените запрос или статус.' :
        section === 'packing' && weekSelect.value !== 'undated' ? 'На эту неделю упаковка не запланирована.' : 'В этом разделе пока нет записей.');
      byId('result-count').textContent = 'Записей: 0';
      if (section === 'packing' && !activeRows.length && weekSelect.value !== 'undated') {
        const selected = calendarDate(weekSelect.value);
        const nearest = Array.from(new Set(snapshot.sections.tasks.map(row => monday(row.date))))
          .filter(key => key !== 'undated')
          .sort((a,b) => Math.abs(calendarDate(a)-selected) - Math.abs(calendarDate(b)-selected))[0];
        if (nearest) {
          const jump = element('button','load-more','Открыть '+weekLabel(nearest));
          jump.type = 'button';
          jump.onclick = () => {changeWeek(nearest); weekSelect.focus()};
          records.append(jump);
        }
      }
      return;
    }
    const focused = document.activeElement.closest('details.record')?.dataset.id;
    const visible = section === 'packing' ? filtered : filtered.slice(0, state.limit);
    const fragment = document.createDocumentFragment();
    if (section === 'packing') {
      const days = new Map();
      for (const {row} of visible) {
        if (!days.has(row.date)) days.set(row.date, []);
        days.get(row.date).push(row);
      }
      for (const day of [...days.keys()].sort()) {
        const group = element('section','packing-day');
        const label = weekSelect.value === 'undated' ? 'Без даты' : dayHeading.format(calendarDate(day));
        const heading = element('h3','',label[0].toLocaleUpperCase('ru')+label.slice(1));
        if (day === moscowDay.format(new Date())) heading.append(element('small','','Сегодня'));
        group.append(heading, ...days.get(day).map(recordNode));
        fragment.append(group);
      }
    } else {
      for (const {row} of visible) fragment.append(recordNode(row));
    }
    if (visible.length < filtered.length) {
      const more = element('button', 'load-more', 'Показать ещё ' + Math.min(pageSize, filtered.length - visible.length));
      more.type = 'button';
      more.addEventListener('click', () => {
        state.limit += pageSize;
        paintList();
        records.querySelectorAll('.record summary')[visible.length]?.focus({preventScroll:true});
      });
      fragment.append(more);
    }
    records.replaceChildren(fragment);
    if (focused) {
      [...records.querySelectorAll('.record')].find(node => node.dataset.id === focused)?.querySelector('summary')?.focus({preventScroll:true});
    }
    byId('result-count').textContent = visible.length === filtered.length
      ? 'Записей: ' + filtered.length
      : 'Показано ' + visible.length + ' из ' + filtered.length;
  }

  function paintSection() {
    const config = sections[section];
    const state = sectionState[section];
    document.documentElement.dataset.section = section;
    for (const button of navigation) button.setAttribute('aria-pressed', String(button.dataset.section === section));
    byId('section-title').textContent = config.title;
    const isBoard = section === 'tasks';
    byId('task-board').hidden = !isBoard || !snapshot;
    document.querySelector('.register').hidden = isBoard && Boolean(snapshot);
    if (isBoard && snapshot) {
      paintBoard();
      return;
    }
    search.placeholder = config.search || '';
    search.value = state.query;
    search.disabled = filter.disabled = !snapshot;
    byId('packing-period').hidden = section !== 'packing' || !snapshot;
    byId('register-heading').textContent = section === 'packing' ? 'Упаковка по неделям' : 'Записи';
    document.querySelector('.context').textContent = section === 'packing'
      ? (selectedWeek === 'undated' ? 'Без даты' : 'За выбранную неделю') : 'Мониторинг поставок';
    if (!snapshot) return;

    const order = {late:0, moving:1, waiting:2, neutral:3, done:4};
    const rows = section === 'packing' ? packingRows(snapshot.sections.tasks) : snapshot.sections[config.key];
    activeRows = rows.map(row => ({
      row, tone: statusTone(row.status), searchable: normal([row.title,row.brand,row.subtitle,row.status,row.date,
        ...row.fields.map(([label, value]) => label + ' ' + value)].join(' ')),
    })).sort((a, b) => {
      if (a.tone !== b.tone) return order[a.tone] - order[b.tone];
      if (!a.row.date || !b.row.date) return Number(!a.row.date) - Number(!b.row.date);
      return a.tone === 'done' ? b.row.date.localeCompare(a.row.date) : a.row.date.localeCompare(b.row.date);
    });
    const statuses = new Set(rows.map(row => row.status || 'Без статуса'));
    if (state.status) statuses.add(state.status);
    filter.replaceChildren(new Option('Все статусы', ''),
      ...[...statuses].sort((a,b) => a.localeCompare(b, 'ru')).map(label => new Option(label, label)));
    filter.value = state.status;
    byId('section-count').textContent = String(rows.length);
    byId('metrics').replaceChildren(...config.metrics.map(([label, tone]) => {
      const metric = element('div', 'metric');
      metric.dataset.tone = tone;
      metric.append(element('span', 'metric-label', label),
        element('strong', 'metric-value', activeRows.filter(row => row.tone === tone).length));
      return metric;
    }));
    paintList();
  }

  function selectFromLocation() {
    const previous = section;
    const name = location.hash.slice(1).split('&')[0];
    if (Object.hasOwn(sections, name)) section = name;
    else if (!name) section = document.documentElement.dataset.start || 'shipments';
    if (section === 'tasks' && previous !== section) {
      boardColumn = 0;
      boardDeck.replaceChildren();
    }
    paintSection();
  }
  for (const button of navigation) button.addEventListener('click', () => {
    if (section !== button.dataset.section) {
      const key = window.MonitorAccess.linkKey();
      location.hash = button.dataset.section + (key ? '&k=' + key : '');
      window.scrollTo(0, 0);
    }
  });
  window.addEventListener('hashchange', () => {
    if (mode === 'pages' && loadedKey !== window.MonitorAccess.linkKey()) { location.reload(); return; }
    selectFromLocation();
  });
  function rememberOpenRecord(event) {
    const row = event.target;
    if (!row.matches('details.record')) return;
    const opened = sectionState[row.closest('#board-deck') ? 'tasks' : section].opened;
    if (row.open) opened.add(row.dataset.id);
    else opened.delete(row.dataset.id);
  }
  records.addEventListener('toggle', rememberOpenRecord, true);
  boardDeck.addEventListener('toggle', rememberOpenRecord, true);
  search.addEventListener('input', () => {
    sectionState[section].query = search.value;
    sectionState[section].limit = pageSize;
    paintList();
  });
  filter.addEventListener('change', () => {
    sectionState[section].status = filter.value;
    sectionState[section].limit = pageSize;
    paintList();
  });

  function setSync(text, state) {
    byId('sync-status').textContent = text;
    document.documentElement.dataset.sync = state;
  }

  function showStamp() {
    const time = byId('sync-time');
    const stamp = driveSource?.created || snapshot.updatedAt;
    time.textContent = stamp ? timestamp.format(new Date(stamp)) + ' МСК' : 'Дата не указана';
    time.title = driveSource?.archive || '';
    if (stamp) time.setAttribute('datetime', stamp);
    else time.removeAttribute('datetime');
    const labels = {snapshot:'Сохранённый срез', live:'Изменения на ПК', pages:'Изменения в данных'};
    setSync(driveSource ? 'Выгрузка с Диска' : labels[mode] || labels.pages, 'ready');
  }

  function hex(bytes) {
    return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');
  }

  function checkDriveResult(result) {
    if (result?.ok !== true || typeof result.archive !== 'string' ||
        !/^HC-\d{8}T\d{12}Z-[a-f0-9]{32}\.zip$/.test(result.archive) ||
        typeof result.created !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(result.created) ||
        !Number.isFinite(Date.parse(result.created))) throw new Error('drive');
    validate(result.snapshot);
    return result;
  }

  function useDriveResult(result) {
    if (driveSource && Date.parse(result.created) < Date.parse(driveSource.created)) throw new Error('older');
    driveSource = {created: result.created, archive: result.archive};
    driveCheckFailed = false;
    snapshot = result.snapshot;
    paintSection();
    showStamp();
  }

  async function fetchDrive(signal) {
    if (!loadedKey) throw new Error('access-link');
    const config = await fetch('./drive-source.json', {cache:'no-store', credentials:'omit', signal});
    if (!config.ok) throw new Error('drive');
    const {url} = await config.json();
    if (typeof url !== 'string' || !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) throw new Error('drive');
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode('hc-drive-refresh-v1\n' + loadedKey));
    const hmac = await crypto.subtle.importKey('raw', encoder.encode(hex(digest)), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
    const n = hex(crypto.getRandomValues(new Uint8Array(16)));
    const t = String(Math.floor(Date.now() / 1000));
    const s = hex(await crypto.subtle.sign('HMAC', hmac, encoder.encode('refresh\n' + t + '\n' + n)));
    const response = await fetch(url, {method:'POST', credentials:'omit', referrerPolicy:'no-referrer',
      body:new URLSearchParams({n, t, s}), signal});
    if (!response.ok) throw new Error('drive');
    const envelope = await response.json();
    if (envelope?.ok !== true || envelope.format !== 'hc-drive-response-v1' ||
        typeof envelope.iv !== 'string' || envelope.iv.length !== 16 || typeof envelope.ciphertext !== 'string') throw new Error('drive');
    const bytes = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
    const iv = bytes(envelope.iv);
    if (iv.length !== 12) throw new Error('drive');
    const context = t + '\n' + n;
    const material = await crypto.subtle.sign('HMAC', hmac, encoder.encode('response-key\n' + context));
    const responseKey = await crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['decrypt']);
    const clear = await crypto.subtle.decrypt({name:'AES-GCM', iv, additionalData:encoder.encode(envelope.format + '\n' + context)},
      responseKey, bytes(envelope.ciphertext));
    return checkDriveResult(JSON.parse(new TextDecoder().decode(clear)));
  }

  async function cacheKey() {
    const bytes = await crypto.subtle.digest('SHA-256', encoder.encode('hc-private-drive-cache-v1\n' + loadedKey));
    return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  async function saveDriveCache(result) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({name:'AES-GCM', iv}, await cacheKey(), encoder.encode(JSON.stringify(result)));
    const bytes = new Uint8Array(cipher);
    const parts = [];
    for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
    localStorage.setItem(cacheName, JSON.stringify({iv:Array.from(iv), data:btoa(parts.join(''))}));
  }

  async function restoreDriveCache() {
    const cached = JSON.parse(localStorage.getItem(cacheName));
    if (!cached) return;
    const cipher = Uint8Array.from(atob(cached.data), c => c.charCodeAt(0));
    const clear = await crypto.subtle.decrypt({name:'AES-GCM', iv:new Uint8Array(cached.iv)}, await cacheKey(), cipher);
    useDriveResult(checkDriveResult(JSON.parse(new TextDecoder().decode(clear))));
  }

  async function applyResponse(source) {
    if (source !== lastResponse || !snapshot) {
      let data = JSON.parse(source);
      if (data?.format === 'hc-monitor-encrypted-v1') data = await window.MonitorAccess.open(data);
      validate(data);
      lastResponse = source;
      if (driveSource && !(Date.parse(data.updatedAt) > Date.parse(driveSource.created) &&
          Date.parse(data.updatedAt) > (Date.parse(snapshot.updatedAt) || 0))) return;
      driveSource = null;
      snapshot = data;
      paintSection();
    }
    if (driveSource || driveCheckFailed) return;
    showStamp();
  }

  async function refresh(manual = false) {
    if (busy || (!manual && document.hidden)) return;
    busy = true;
    refreshButton.disabled = true;
    records.setAttribute('aria-busy', String(!snapshot));
    const fromDrive = manual && mode === 'pages';
    if (!snapshot || manual) setSync(fromDrive ? 'Проверяем Google Диск…' : 'Обновление…', 'loading');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fromDrive ? 120000 : 15000);
    try {
      if (fromDrive) {
        const result = await fetchDrive(controller.signal);
        useDriveResult(result);
        try { await saveDriveCache(result); } catch { /* Private browsing can disable local storage. */ }
        return;
      }
      const path = mode === 'live' ? location.pathname.replace(/\/$/, '') + '/data.json' : './data.json';
      const response = await fetch(path, {cache:'no-store', signal:controller.signal});
      if (!response.ok) throw new Error(response.status === 404 ? 'missing' : 'connection');
      const source = await response.text();
      clearTimeout(timer);
      await applyResponse(source);
    } catch (error) {
      const waiting = !snapshot && mode === 'pages' && error.message === 'missing';
      if (error.message === 'access-link') {
        setSync('Нужна личная ссылка', 'locked');
        if (!snapshot) showPlaceholder('Откройте полную личную ссылку, чтобы увидеть свои данные.');
      } else if (fromDrive) {
        driveCheckFailed = true;
        setSync('Не удалось проверить Google Диск', 'error');
        if (!snapshot) showPlaceholder('Проверьте подключение и повторите обновление.');
      } else if (waiting) {
        setSync('Ожидаем выгрузку', 'waiting');
        showPlaceholder('Данные появятся после первой выгрузки.');
      } else {
        setSync(snapshot ? 'Обновить не удалось · предыдущий срез' : 'Не удалось загрузить данные', 'error');
        if (!snapshot) showPlaceholder('Проверьте подключение и нажмите «Обновить».');
      }
    } finally {
      clearTimeout(timer);
      busy = false;
      refreshButton.disabled = false;
      records.setAttribute('aria-busy', 'false');
    }
  }

  async function start() {
    selectFromLocation();
    if (mode === 'pages' && loadedKey) {
      try { await restoreDriveCache(); } catch { /* Fall back to the published snapshot. */ }
    }
    const embedded = byId('monitor-data')?.textContent.trim();
    refreshButton.hidden = mode === 'snapshot';
    if (embedded) {
      try {
        await applyResponse(embedded);
      } catch {
        setSync('Не удалось прочитать срез', 'error');
        showPlaceholder('Проверьте, что файл сводки передан целиком.');
      }
    }
    records.setAttribute('aria-busy', 'false');
    if (mode === 'snapshot') {
      if (!embedded) {
        setSync('Срез пуст', 'error');
        showPlaceholder('В файле отсутствуют данные сводки.');
      }
      return;
    }
    refreshButton.addEventListener('click', () => refresh(true));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    setInterval(() => refresh(), 60000);
    if (!snapshot || mode === 'pages') await refresh();
  }
  start();
})();
