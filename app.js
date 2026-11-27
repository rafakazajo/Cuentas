'use strict';

/*
 * Cuentas - control de gastos pendientes de reponer.
 *
 * Modelo (igual que el Excel original):
 *  - Cada gasto se apunta en su moneda (EUR o KZT) y en la cuenta que hay que reponer.
 *  - Los ingresos de una moneda se reparten entre los gastos de esa misma moneda en
 *    orden FIFO (del gasto más antiguo al más nuevo).
 *  - Repuesto = parte del gasto cubierta por ingresos. Pendiente = importe - repuesto.
 *  - Punto de control: el gasto en el que "se acaba" cada ingreso y lo que faltaba de
 *    ese gasto en ese momento. En el Excel se apuntaba a mano; aquí se calcula solo.
 *
 * Todos los importes se guardan en céntimos (enteros) para evitar errores de coma
 * flotante como el 102.29000000000025 que salía en el Excel.
 */

const STORAGE_KEY = 'cuentas:v1';
const CLIPBOARD_KEY = 'cuentas:clipboard';
const UI_KEY = 'cuentas:ui';
// Clave usada por la primera versión (cuando la app se llamaba "Deudas").
const LEGACY_STORAGE_KEY = 'deudas-app:v1';
const CURRENCIES = ['EUR', 'KZT'];
const CURRENCY_SYMBOL = { EUR: '€', KZT: '₸' };
const DEFAULT_ACCOUNTS = { EUR: ['Trade Republic', 'Revolut', 'Imagin'], KZT: ['Halyk', 'Kaspi'] };
const ACCOUNT_COLORS = ['#4f5bd5', '#e0567a', '#17915a', '#d98a00', '#1a8fc4', '#9b59d0', '#c4561a', '#4a8f8f'];

/* ======================================================================
 * Utilidades
 * ==================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

function todayISO() { return toISO(new Date()); }

function addDaysISO(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  return toISO(new Date(y, m - 1, d + days));
}

function parseISO(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

const dayFmt = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short' });
const dayYearFmt = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
const monthFmt = new Intl.DateTimeFormat('es-ES', { month: 'long', year: 'numeric' });

function formatDay(iso) {
  if (iso === todayISO()) return 'Hoy';
  if (iso === addDaysISO(todayISO(), -1)) return 'Ayer';
  const date = parseISO(iso);
  const fmt = date.getFullYear() === new Date().getFullYear() ? dayFmt : dayYearFmt;
  return fmt.format(date).replace('.', '');
}

const moneyFormatters = {};
function money(cents, currency) {
  if (!moneyFormatters[currency]) {
    moneyFormatters[currency] = new Intl.NumberFormat('es-ES', {
      style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: 'always',
    });
  }
  return moneyFormatters[currency].format(cents / 100);
}

/** Céntimos -> texto editable ("16,16"). */
function amountToInput(cents) {
  return (cents / 100).toFixed(2).replace('.', ',');
}

function colorFor(account) {
  let hash = 0;
  for (const ch of account) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return ACCOUNT_COLORS[hash % ACCOUNT_COLORS.length];
}

function initials(text) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0]).toUpperCase();
}

/* ======================================================================
 * Estado y persistencia
 * ==================================================================== */

function emptyState() {
  return {
    version: 1,
    seq: 0,
    expenses: [],
    incomes: [],
    accounts: structuredClone(DEFAULT_ACCOUNTS),
    theme: 'auto',
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (raw) return { ...emptyState(), ...JSON.parse(raw) };
  } catch (err) {
    console.error('No se pudo leer el almacenamiento', err);
  }
  return emptyState();
}

let state = loadState();

function save() {
  state.updatedAt = Date.now();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    showToast('No se pudo guardar. Exporta una copia de seguridad.');
    console.error(err);
  }
}

function nextSeq() {
  state.seq += 1;
  return state.seq;
}

/** Guarda una copia del estado para poder deshacer la última operación. */
function snapshot() {
  return JSON.stringify(state);
}

function restore(snap) {
  state = JSON.parse(snap);
  save();
  render();
}

/* ---------- Portapapeles interno (copiar / pegar movimientos) ---------- */

function getClipboard() {
  try {
    return JSON.parse(localStorage.getItem(CLIPBOARD_KEY)) || null;
  } catch {
    return null;
  }
}

function setClipboard(kind, items) {
  try {
    localStorage.setItem(CLIPBOARD_KEY, JSON.stringify({ kind, items }));
  } catch { /* sin almacenamiento: el pegado no estará disponible */ }
}

/* ======================================================================
 * Cálculos (equivalentes a las fórmulas del Excel)
 * ==================================================================== */

/** Reparto FIFO de una moneda con los datos actuales (la lógica está en calculos.js). */
function compute(currency) {
  return computeFIFO(state.expenses, state.incomes, state.accounts[currency] || [], currency);
}

/* ======================================================================
 * Estado de la interfaz
 * ==================================================================== */

const ui = {
  view: 'resumen',
  currency: 'EUR',
  search: '',
  filter: 'all', // all | pending | paid | account:<nombre>
  selecting: false,
  selected: new Set(),
};

try {
  const saved = JSON.parse(localStorage.getItem(UI_KEY) || '{}');
  if (CURRENCIES.includes(saved.currency)) ui.currency = saved.currency;
  if (['resumen', 'gastos', 'ingresos', 'ajustes'].includes(saved.view)) ui.view = saved.view;
} catch { /* sin preferencias guardadas */ }

function saveUi() {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify({ currency: ui.currency, view: ui.view }));
  } catch { /* no es importante */ }
}

/* ======================================================================
 * Iconos (SVG en línea)
 * ==================================================================== */

const ICONS = {
  home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  income: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  select: '<rect x="3" y="3" width="18" height="18" rx="5"/><path d="M8 12l3 3 5-6"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  paste: '<path d="M9 4h6v3H9z"/><path d="M15 5h2a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2"/>',
  duplicate: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M14.5 12v6M11.5 15h6M4 16V5a1 1 0 0 1 1-1h11"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  all: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',
  download: '<path d="M12 4v12M6 10l6 6 6-6M4 20h16"/>',
  upload: '<path d="M12 20V8M6 14l6-6 6 6M4 4h16"/>',
  file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5M9 13l2 2 4-4"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16"/>',
  wallet: '<path d="M3 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 7V6a2 2 0 0 1 2-2h11v3M16 14h.01"/>',
  moon: '<path d="M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  empty: '<rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
};

function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
}

/* ======================================================================
 * Render principal
 * ==================================================================== */

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let lastViewKey = '';
let lastHero = null; // { currency, cents } del último importe mostrado en el Resumen

function render() {
  document.documentElement.dataset.theme = state.theme === 'auto' ? '' : state.theme;
  if (state.theme === 'auto') delete document.documentElement.dataset.theme;

  const calc = compute(ui.currency);
  renderTopbar();
  renderBottombar();

  const view = $('#view');
  view.classList.toggle('selecting', ui.selecting);
  if (ui.view === 'resumen') view.innerHTML = viewSummary(calc);
  if (ui.view === 'gastos') view.innerHTML = viewExpenses(calc);
  if (ui.view === 'ingresos') view.innerHTML = viewIncomes(calc);
  if (ui.view === 'ajustes') view.innerHTML = viewSettings();

  // Animación de entrada solo al cambiar de pestaña o de moneda,
  // no en cada repintado (por ejemplo, al escribir en el buscador).
  const viewKey = ui.view + ':' + ui.currency;
  const entering = viewKey !== lastViewKey;
  lastViewKey = viewKey;
  if (entering) {
    view.classList.remove('animate');
    void view.offsetWidth; // fuerza al navegador a reiniciar la animación
    view.classList.add('animate');
  }

  if (ui.view === 'resumen') {
    animateHero(calc, entering);
    setupChart();
  }

  $('#fab').hidden = ui.view === 'ajustes' || ui.selecting;
}

/** El importe pendiente "cuenta" hasta su valor al entrar o cuando cambia. */
function animateHero(calc, entering) {
  const el = $('.hero .big');
  if (!el) return;
  const to = calc.pending;
  const same = lastHero && lastHero.currency === calc.currency;
  const from = entering || !same ? 0 : lastHero.cents;
  lastHero = { currency: calc.currency, cents: to };
  if (from === to || reduceMotion.matches) return;

  const duration = 700;
  const start = performance.now();
  const step = now => {
    if (!el.isConnected) return;
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = money(Math.round(from + (to - from) * eased), calc.currency);
    if (t < 1) requestAnimationFrame(step);
  };
  el.textContent = money(from, calc.currency);
  requestAnimationFrame(step);
}

function currencySwitch() {
  return `<div class="segmented" role="group" aria-label="Moneda">
    ${CURRENCIES.map(c => `<button data-action="currency" data-value="${c}" aria-pressed="${ui.currency === c}" aria-label="${c}">${CURRENCY_SYMBOL[c]}</button>`).join('')}
  </div>`;
}

function renderTopbar() {
  const titles = { resumen: 'Resumen', gastos: 'Gastos', ingresos: 'Ingresos', ajustes: 'Ajustes' };
  const isList = ui.view === 'gastos' || ui.view === 'ingresos';
  const clip = getClipboard();
  const kind = ui.view === 'gastos' ? 'expense' : 'income';
  const canPaste = isList && clip && clip.kind === kind && clip.items.length > 0 && !ui.selecting;

  let html = `<div class="topbar-row">
    <h1>${titles[ui.view]}</h1>
    ${canPaste ? `<button class="pill-btn" data-action="paste" aria-label="Pegar">${icon('paste')} ${clip.items.length}</button>` : ''}
    ${isList && !ui.selecting ? `<button class="icon-btn" data-action="start-select" aria-label="Seleccionar">${icon('select')}</button>` : ''}
    ${ui.view !== 'ajustes' ? currencySwitch() : ''}
  </div>`;

  if (isList) {
    html += `<label class="search">${icon('search')}
      <input id="searchInput" type="search" placeholder="Buscar..." value="${esc(ui.search)}" autocomplete="off" enterkeyhint="search">
    </label>`;
  }
  if (ui.view === 'gastos') {
    const chips = [['all', 'Todos'], ['pending', 'Pendientes'], ['paid', 'Repuestos']];
    html += `<div class="chips">
      ${chips.map(([value, label]) => `<button class="chip" data-action="filter" data-value="${value}" aria-pressed="${ui.filter === value}">${label}</button>`).join('')}
      ${(state.accounts[ui.currency] || []).map(acc => `<button class="chip" data-action="filter" data-value="account:${esc(acc)}" aria-pressed="${ui.filter === 'account:' + acc}"><span class="dot" style="background:${colorFor(acc)}"></span>${esc(acc)}</button>`).join('')}
    </div>`;
  }

  const topbar = $('#topbar');
  // Mantener el foco del buscador mientras se escribe.
  const focused = document.activeElement && document.activeElement.id === 'searchInput';
  const caret = focused ? document.activeElement.selectionStart : null;
  topbar.innerHTML = html;
  if (focused) {
    const input = $('#searchInput');
    input.focus();
    input.setSelectionRange(caret, caret);
  }
}

function renderBottombar() {
  const bar = $('#bottombar');
  if (ui.selecting) {
    bar.dataset.view = '';
    const n = ui.selected.size;
    bar.innerHTML = `<div class="selbar">
      <button data-action="cancel-select" aria-label="Cancelar">${icon('close')}Cancelar</button>
      <span class="count">${n} ${n === 1 ? 'seleccionado' : 'seleccionados'}</span>
      <button data-action="select-all">${icon('all')}Todos</button>
      <button data-action="copy" ${n ? '' : 'disabled'}>${icon('copy')}Copiar</button>
      <button data-action="duplicate-selected" ${n ? '' : 'disabled'}>${icon('duplicate')}Duplicar</button>
      <button class="danger" data-action="delete-selected" ${n ? '' : 'disabled'}>${icon('trash')}Borrar</button>
    </div>`;
    return;
  }
  const tabs = [['resumen', 'Resumen', 'home'], ['gastos', 'Gastos', 'list'], ['ingresos', 'Ingresos', 'income'], ['ajustes', 'Ajustes', 'settings']];
  if (bar.dataset.view === ui.view) return; // ya está pintada con la pestaña correcta
  bar.dataset.view = ui.view;
  bar.innerHTML = `<div class="inner">${tabs.map(([id, label, ic]) => `
    <button class="tab" data-action="tab" data-value="${id}" ${ui.view === id ? 'aria-current="page"' : ''}>
      <span class="ic">${icon(ic)}</span>${label}
    </button>`).join('')}</div>`;
}

/* ---------- Vista: Resumen ---------- */

function viewSummary(calc) {
  const cur = calc.currency;
  const pct = calc.totalExpense ? Math.round((calc.covered / calc.totalExpense) * 100) : 0;

  if (!calc.rows.length && !calc.incomeRows.length) {
    return `<div class="card hero">
        <div class="label">Pendiente de reponer</div>
        <div class="big num">${money(0, cur)}</div>
      </div>
      <div class="empty">${icon('empty')}
        <p>Aún no hay movimientos en ${cur}.<br>Añade un gasto o importa tu Excel desde Ajustes.</p>
        <button class="btn soft" data-action="tab" data-value="ajustes">Ir a Ajustes</button>
      </div>`;
  }

  let html = `<div class="card hero">
    <div class="label">Pendiente de reponer</div>
    <div class="big num">${money(calc.pending, cur)}</div>
    <div class="bar"><span style="width:${pct}%"></span></div>
    <div class="meta"><span>${pct}% repuesto</span><span class="num">${money(calc.covered, cur)} de ${money(calc.totalExpense, cur)}</span></div>
  </div>

  <div class="stats">
    <div class="stat"><div class="label">Gastos</div><div class="value num">${money(calc.totalExpense, cur)}</div></div>
    <div class="stat"><div class="label">Ingresos</div><div class="value num">${money(calc.totalIncome, cur)}</div></div>
    <div class="stat"><div class="label">Repuesto</div><div class="value num">${money(calc.covered, cur)}</div></div>
    <div class="stat ${calc.unassigned ? 'ok' : ''}"><div class="label">Ingresos sin asignar</div><div class="value num">${money(calc.unassigned, cur)}</div></div>
  </div>`;

  // Recordatorio de copia de seguridad
  if (needsBackup()) {
    html += `<div class="card cp-card backup-card">
      <div class="cp-icon">${icon('download')}</div>
      <div>
        <strong>Haz una copia de seguridad</strong>
        <p>${state.lastBackup
          ? `La última fue hace ${daysSince(state.lastBackup)} días y has hecho cambios desde entonces.`
          : 'Tus datos solo están en este móvil. Guarda una copia en Drive o en tu PC.'}</p>
        <button class="btn soft small" data-action="export-json">${icon('download')} Guardar copia</button>
      </div>
    </div>`;
  }

  // Punto de control actual
  if (calc.current) {
    const r = calc.current;
    const partial = r.covered > 0;
    html += `<div class="card cp-card">
      <div class="cp-icon">${icon('flag')}</div>
      <div>
        <strong>Punto de control</strong>
        <p>${partial
          ? `El último ingreso se quedó en <strong>${esc(r.expense.concept)}</strong> (${formatDay(r.expense.date)}): cubiertos ${money(r.covered, cur)}, faltan <strong class="num">${money(r.pending, cur)}</strong>.`
          : `Los ingresos cuadraron justo. El siguiente gasto por cubrir es <strong>${esc(r.expense.concept)}</strong> (${formatDay(r.expense.date)}, ${money(r.pending, cur)}).`}</p>
      </div>
    </div>`;
  } else if (calc.rows.length) {
    html += `<div class="card cp-card">
      <div class="cp-icon" style="background:var(--ok-soft);color:var(--ok)">${icon('check')}</div>
      <div><strong>Todo repuesto</strong><p>No queda nada pendiente en ${cur}.</p></div>
    </div>`;
  }

  html += evolutionChart(calc);
  html += monthCard(calc);

  // Pendiente por cuenta
  const accounts = [...calc.byAccount.entries()].filter(([, v]) => v.total > 0 || v.pending > 0);
  if (accounts.length) {
    html += `<div class="card"><h2>Pendiente por cuenta</h2>
      ${accounts.map(([name, v]) => {
        const p = v.total ? Math.round(((v.total - v.pending) / v.total) * 100) : 100;
        return `<button class="acct-row" style="width:100%;text-align:left" data-action="goto-account" data-value="${esc(name)}">
          <span class="name"><span class="chip dot" style="padding:0;border:0;width:10px;height:10px;background:${colorFor(name)}"></span>${esc(name)}</span>
          <strong class="num">${money(v.pending, cur)}</strong>
          <div class="bar"><span style="width:${p}%;background:${colorFor(name)}"></span></div>
        </button>`;
      }).join('')}
    </div>`;
  }

  // Últimos ingresos
  const lastIncomes = [...calc.incomeRows].sort((a, b) => byDateDesc(a.income, b.income)).slice(0, 3);
  if (lastIncomes.length) {
    html += `<div class="card"><h2>Últimos ingresos</h2>
      <ul class="detail-list" style="margin:0">
        ${lastIncomes.map(r => `<li><span>${formatDay(r.income.date)}${r.income.note ? ' · ' + esc(r.income.note) : ''}</span><strong class="num" style="color:var(--ok)">+${money(r.income.cents, cur)}</strong></li>`).join('')}
      </ul>
    </div>`;
  }
  return html;
}

/* ---------- Gráfica de evolución (gastos e ingresos acumulados) ---------- */

let chartData = null;

const compactFormatters = {};
function moneyCompact(cents, currency) {
  if (!compactFormatters[currency]) {
    compactFormatters[currency] = new Intl.NumberFormat('es-ES', {
      style: 'currency', currency, maximumFractionDigits: 0, useGrouping: 'always',
    });
  }
  return compactFormatters[currency].format(cents / 100);
}

/** Máximo "redondo" para el eje y y el paso entre líneas de la cuadrícula. */
function niceScale(max) {
  const rough = Math.max(max, 1) / 3;
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const n = rough / mag;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  const stepV = nice * mag;
  return { max: Math.ceil(max / stepV) * stepV, step: stepV };
}

function evolutionChart(calc) {
  const cur = calc.currency;
  const events = [
    ...calc.rows.map(r => ({ date: r.expense.date, exp: r.expense.cents, inc: 0 })),
    ...calc.incomeRows.map(r => ({ date: r.income.date, exp: 0, inc: r.income.cents })),
  ].sort((a, b) => a.date.localeCompare(b.date));

  // Acumulado al final de cada día con movimientos
  const days = [];
  let exp = 0;
  let inc = 0;
  for (const ev of events) {
    exp += ev.exp;
    inc += ev.inc;
    const last = days[days.length - 1];
    if (last && last.date === ev.date) { last.exp = exp; last.inc = inc; }
    else days.push({ date: ev.date, exp, inc });
  }
  if (days.length < 2) return '';

  const W = 340, H = 190, padL = 50, padR = 10, padT = 10, padB = 26;
  const t0 = parseISO(days[0].date).getTime();
  const t1 = parseISO(days[days.length - 1].date).getTime();
  const span = Math.max(t1 - t0, 86400000);
  const scale = niceScale(Math.max(exp, inc));
  const x = iso => padL + ((parseISO(iso).getTime() - t0) / span) * (W - padL - padR);
  const y = v => padT + (1 - v / scale.max) * (H - padT - padB);
  const x0 = x(days[0].date);
  const xEnd = x(days[days.length - 1].date);

  // Escalones: el acumulado se mantiene hasta el siguiente día con movimientos.
  const stepPath = key => `M${x0},${y(0)}V${y(days[0][key])}` +
    days.slice(1).map(d => `H${x(d.date).toFixed(1)}V${y(d[key]).toFixed(1)}`).join('');
  const areaPath = key => `${stepPath(key)}V${y(0)}H${x0}Z`;

  // Cuadrícula horizontal
  let grid = '';
  for (let v = 0; v <= scale.max + 1; v += scale.step) {
    grid += `<line class="ch-grid" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/>
      <text class="ch-axis" x="${padL - 6}" y="${y(v) + 3.5}" text-anchor="end">${moneyCompact(v, cur)}</text>`;
  }

  // Meses en el eje x
  let ticks = '';
  const first = parseISO(days[0].date);
  const cursor = new Date(first.getFullYear(), first.getMonth() + 1, 1);
  const monthShort = new Intl.DateTimeFormat('es-ES', { month: 'short' });
  if ((cursor.getTime() - t0) / span > 0.12) {
    ticks += `<text class="ch-axis" x="${x0}" y="${H - 8}">${monthShort.format(first).replace('.', '')}</text>`;
  }
  while (cursor.getTime() <= t1) {
    const cx = x(toISO(cursor));
    ticks += `<line class="ch-tick" x1="${cx}" x2="${cx}" y1="${y(0)}" y2="${y(0) + 4}"/>
      <text class="ch-axis" x="${cx}" y="${H - 8}" text-anchor="middle">${monthShort.format(cursor).replace('.', '')}</text>`;
    cursor.setMonth(cursor.getMonth() + 1);
  }

  const lastDay = days[days.length - 1];
  const gapTop = y(lastDay.exp);
  const gapBottom = y(lastDay.inc);

  chartData = { days, x, y, cur, padT, padB, H, W };

  return `<div class="card chart-card">
    <h2>Evolución</h2>
    <div class="ch-legend">
      <span><i class="sw sw-exp"></i>Gastos <strong class="num">${money(lastDay.exp, cur)}</strong></span>
      <span><i class="sw sw-inc"></i>Ingresos <strong class="num">${money(lastDay.inc, cur)}</strong></span>
      <span><i class="sw sw-gap"></i>Pendiente <strong class="num">${money(Math.max(0, lastDay.exp - lastDay.inc), cur)}</strong></span>
    </div>
    <div class="chart-wrap">
      <svg class="chart" viewBox="0 0 ${W} ${H}" role="img"
        aria-label="Gastos acumulados ${money(lastDay.exp, cur)} e ingresos acumulados ${money(lastDay.inc, cur)}">
        <defs>
          <mask id="chGapMask"><rect x="0" y="0" width="${W}" height="${H}" fill="#fff"/><path d="${areaPath('inc')}" fill="#000"/></mask>
        </defs>
        ${grid}
        <line class="ch-base" x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}"/>
        ${ticks}
        <g class="ch-plot">
          <path class="ch-gap" d="${areaPath('exp')}" mask="url(#chGapMask)"/>
          <path class="ch-line ch-exp" d="${stepPath('exp')}"/>
          <path class="ch-line ch-inc" d="${stepPath('inc')}"/>
          ${lastDay.exp > lastDay.inc ? `<line class="ch-bracket" x1="${xEnd}" x2="${xEnd}" y1="${gapTop}" y2="${gapBottom}"/>` : ''}
          <circle class="ch-end ch-exp-dot" cx="${xEnd}" cy="${gapTop}" r="4"/>
          <circle class="ch-end ch-inc-dot" cx="${xEnd}" cy="${gapBottom}" r="4"/>
        </g>
        <g class="ch-cross">
          <line class="ch-cross-line" x1="0" x2="0" y1="${padT}" y2="${y(0)}"/>
          <circle class="ch-exp-dot" r="4.5"/>
          <circle class="ch-inc-dot" r="4.5"/>
        </g>
        <rect class="ch-hit" x="${padL}" y="0" width="${W - padL - padR}" height="${H}"/>
      </svg>
      <div class="ch-tip" hidden></div>
    </div>
    <p class="note">Desliza el dedo por la gráfica para ver cada día.</p>
  </div>`;
}

/** Cruceta y tooltip de la gráfica al tocar o pasar el ratón. */
function setupChart() {
  const svg = $('.chart');
  if (!svg || !chartData) return;
  const { days, x, y, cur } = chartData;
  const cross = $('.ch-cross', svg);
  const tip = $('.ch-tip');
  const wrap = $('.chart-wrap');

  const show = ev => {
    const rect = svg.getBoundingClientRect();
    const vx = ((ev.clientX - rect.left) / rect.width) * chartData.W;
    // Día con movimientos más cercano al dedo
    let best = days[0];
    for (const d of days) if (Math.abs(x(d.date) - vx) < Math.abs(x(best.date) - vx)) best = d;
    const cx = x(best.date);
    cross.classList.add('on');
    const [line, dExp, dInc] = cross.children;
    line.setAttribute('x1', cx);
    line.setAttribute('x2', cx);
    dExp.setAttribute('cx', cx); dExp.setAttribute('cy', y(best.exp));
    dInc.setAttribute('cx', cx); dInc.setAttribute('cy', y(best.inc));

    tip.innerHTML = `<strong>${formatDay(best.date)}</strong>
      <span><i class="sw sw-exp"></i>Gastos <b class="num">${money(best.exp, cur)}</b></span>
      <span><i class="sw sw-inc"></i>Ingresos <b class="num">${money(best.inc, cur)}</b></span>
      <span><i class="sw sw-gap"></i>Pendiente <b class="num">${money(Math.max(0, best.exp - best.inc), cur)}</b></span>`;
    tip.hidden = false;
    const px = (cx / chartData.W) * rect.width;
    const tipW = tip.offsetWidth;
    const left = Math.min(Math.max(px - tipW / 2, 0), wrap.clientWidth - tipW);
    tip.style.left = left + 'px';
  };
  const hide = () => { cross.classList.remove('on'); tip.hidden = true; };

  const hit = $('.ch-hit', svg);
  hit.addEventListener('pointerdown', show);
  hit.addEventListener('pointermove', show);
  hit.addEventListener('pointerleave', hide);
  hit.addEventListener('pointercancel', hide);
}

/* ---------- Tarjeta del mes: total y en qué se va ---------- */

function monthCard(calc) {
  const cur = calc.currency;
  const months = [...new Set(calc.rows.map(r => r.expense.date.slice(0, 7)))].sort();
  if (!months.length) return '';
  const thisMonth = todayISO().slice(0, 7);
  const month = months.includes(thisMonth) ? thisMonth : months[months.length - 1];
  const [yy, mm] = month.split('-').map(Number);
  const prev = toISO(new Date(yy, mm - 2, 1)).slice(0, 7);

  const inMonth = calc.rows.filter(r => r.expense.date.startsWith(month));
  const total = inMonth.reduce((sum, r) => sum + r.expense.cents, 0);
  const prevTotal = calc.rows.filter(r => r.expense.date.startsWith(prev)).reduce((sum, r) => sum + r.expense.cents, 0);
  const monthName = name => new Intl.DateTimeFormat('es-ES', { month: 'long' }).format(parseISO(name + '-01'));

  let compare = '';
  if (prevTotal > 0) {
    const diff = Math.round(((total - prevTotal) / prevTotal) * 100);
    const arrow = diff > 0 ? '↑' : diff < 0 ? '↓' : '=';
    compare = `<span class="trend">${arrow} ${Math.abs(diff)}% que en ${monthName(prev)} (${money(prevTotal, cur)})</span>`;
  }

  // Agrupar por concepto, sin distinguir mayúsculas
  const groups = new Map();
  for (const r of inMonth) {
    const key = r.expense.concept.trim().toLowerCase();
    const g = groups.get(key) || { name: r.expense.concept.trim(), cents: 0, count: 0 };
    g.cents += r.expense.cents;
    g.count += 1;
    groups.set(key, g);
  }
  const top = [...groups.values()].sort((a, b) => b.cents - a.cents).slice(0, 5);
  const maxTop = top.length ? top[0].cents : 1;

  return `<div class="card month-card">
    <h2>Gastos de ${monthName(month)}</h2>
    <div class="month-total num">${money(total, cur)}</div>
    ${compare}
    <div class="top-list">
      ${top.map(g => `<div class="top-row">
        <div class="top-head"><span>${esc(g.name)}${g.count > 1 ? ` <small>×${g.count}</small>` : ''}</span><strong class="num">${money(g.cents, cur)}</strong></div>
        <div class="bar"><span style="width:${Math.max(3, Math.round((g.cents / maxTop) * 100))}%"></span></div>
      </div>`).join('')}
    </div>
  </div>`;
}

/* ---------- Vista: Gastos ---------- */

function matchesSearch(text) {
  if (!ui.search.trim()) return true;
  const norm = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return norm(text).includes(norm(ui.search.trim()));
}

function viewExpenses(calc) {
  const cur = calc.currency;
  let rows = [...calc.rows].sort((a, b) => byDateDesc(a.expense, b.expense));

  rows = rows.filter(r => {
    if (ui.filter === 'pending' && r.pending === 0) return false;
    if (ui.filter === 'paid' && r.pending > 0) return false;
    if (ui.filter.startsWith('account:') && r.expense.account !== ui.filter.slice(8)) return false;
    return matchesSearch(`${r.expense.concept} ${r.expense.account} ${amountToInput(r.expense.cents)}`);
  });

  if (!rows.length) {
    return `<div class="empty">${icon('empty')}<p>${calc.rows.length ? 'No hay gastos que coincidan.' : `No hay gastos en ${cur}.`}</p>
      ${calc.rows.length ? '' : '<button class="btn primary" data-action="add">Añadir gasto</button>'}</div>`;
  }

  // Agrupar por mes
  const groups = new Map();
  for (const r of rows) {
    const key = r.expense.date.slice(0, 7);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  let html = '';
  for (const [key, list] of groups) {
    const total = list.reduce((s, r) => s + r.expense.cents, 0);
    const pending = list.reduce((s, r) => s + r.pending, 0);
    html += `<div class="group-head">
      <strong>${capitalize(monthFmt.format(parseISO(key + '-01')))}</strong>
      <span class="num">${money(total, cur)}${pending ? ` · faltan ${money(pending, cur)}` : ''}</span>
    </div>
    <div class="list">${list.map(r => expenseRow(r, cur)).join('')}</div>`;
  }
  return html;
}

function expenseRow(r, cur) {
  const e = r.expense;
  const color = colorFor(e.account || '');
  let status;
  if (r.pending === 0) status = '<span class="badge ok">Repuesto</span>';
  else if (r.covered > 0) status = `<span class="badge warn num">Faltan ${money(r.pending, cur)}</span>`;
  else status = '<span class="badge bad">Pendiente</span>';

  const partialBar = r.covered > 0 && r.pending > 0
    ? `<div class="bar mini-bar"><span style="width:${Math.round((r.covered / e.cents) * 100)}%"></span></div>
       <div class="partial-txt num"><span class="ok">Cubiertos ${money(r.covered, cur)}</span> de ${money(e.cents, cur)}</div>`
    : '';

  // En un gasto a medias el punto de control repetiría lo que ya dice "Faltan";
  // se muestra solo como dato histórico cuando el gasto ya está cubierto.
  const cps = r.checkpoints.length && r.pending === 0
    ? `<div class="cp-tag">${icon('flag')}Control: faltaban ${r.checkpoints.map(c => money(c.remaining, cur)).join(' / ')}</div>` : '';

  return `<div class="row ${r.pending === 0 ? 'paid' : ''} ${ui.selected.has(e.id) ? 'selected' : ''}" data-id="${e.id}" data-kind="expense">
    <span class="check">${icon('check')}</span>
    <span class="avatar" style="background:${color}22;color:${color}">${esc(initials(e.concept))}</span>
    <div class="row-main">
      <div class="row-title">${esc(e.concept)}</div>
      <div class="row-sub">${formatDay(e.date)} · ${esc(e.account || 'Sin cuenta')}</div>
      ${partialBar}${cps}
    </div>
    <div class="row-end">
      <div class="row-amt num">${money(e.cents, cur)}</div>
      ${status}
    </div>
  </div>`;
}

/* ---------- Vista: Ingresos ---------- */

function viewIncomes(calc) {
  const cur = calc.currency;
  const rows = [...calc.incomeRows]
    .sort((a, b) => byDateDesc(a.income, b.income))
    .filter(r => matchesSearch(`${r.income.note || ''} ${amountToInput(r.income.cents)}`));

  if (!rows.length) {
    return `<div class="empty">${icon('empty')}<p>${calc.incomeRows.length ? 'No hay ingresos que coincidan.' : `No hay ingresos en ${cur}.`}</p>
      ${calc.incomeRows.length ? '' : '<button class="btn primary" data-action="add">Añadir ingreso</button>'}</div>`;
  }

  return `<div class="list" style="margin-top:12px">${rows.map(r => {
    const i = r.income;
    let sub;
    if (r.checkpoint) {
      sub = `Se quedó en ${esc(r.checkpoint.row.expense.concept)} · faltaban ${money(r.checkpoint.remaining, cur)}`;
    } else if (r.unassigned === i.cents) {
      sub = 'Sin asignar (no hay gastos pendientes)';
    } else if (r.unassigned > 0) {
      sub = `Sobran ${money(r.unassigned, cur)} sin asignar`;
    } else if (r.covers.length) {
      sub = `Cubrió hasta ${esc(r.covers[r.covers.length - 1].row.expense.concept)} (justo)`;
    } else {
      sub = '';
    }
    return `<div class="row ${ui.selected.has(i.id) ? 'selected' : ''}" data-id="${i.id}" data-kind="income">
      <span class="check">${icon('check')}</span>
      <span class="avatar" style="background:var(--ok-soft);color:var(--ok)">${icon('income')}</span>
      <div class="row-main">
        <div class="row-title">${formatDay(i.date)}${i.note ? ' · ' + esc(i.note) : ''}</div>
        <div class="row-sub">${sub}</div>
      </div>
      <div class="row-end"><div class="row-amt num" style="color:var(--ok)">+${money(i.cents, cur)}</div>
        <div class="row-sub">${r.covers.length} ${r.covers.length === 1 ? 'gasto' : 'gastos'}</div>
      </div>
    </div>`;
  }).join('')}</div>`;
}

/* ---------- Vista: Ajustes ---------- */

function viewSettings() {
  const themeLabel = { auto: 'Automático', light: 'Claro', dark: 'Oscuro' }[state.theme];
  return `
  <div class="section-title">Cuentas</div>
  <div class="list">
    <button class="settings-item" data-action="edit-accounts">
      <span class="ic">${icon('wallet')}</span>
      <span class="txt">Gestionar cuentas<small>${CURRENCIES.map(c => `${c}: ${(state.accounts[c] || []).length}`).join(' · ')}</small></span>
    </button>
  </div>

  <div class="section-title">Datos</div>
  <div class="list">
    <button class="settings-item" data-action="import-xlsx">
      <span class="ic">${icon('table')}</span>
      <span class="txt">Importar Excel<small>Lee las hojas EUR, KZT e Ingresos de tu .xlsx</small></span>
    </button>
    <button class="settings-item" data-action="paste-text">
      <span class="ic">${icon('paste')}</span>
      <span class="txt">Pegar filas desde Excel<small>Copia filas (fecha, concepto, importe, cuenta) y pégalas</small></span>
    </button>
    <button class="settings-item" data-action="export-xlsx">
      <span class="ic">${icon('download')}</span>
      <span class="txt">Exportar a Excel<small>Con repuesto, pendiente y puntos de control</small></span>
    </button>
    <button class="settings-item" data-action="export-json">
      <span class="ic">${icon('file')}</span>
      <span class="txt">Copia de seguridad<small>${state.lastBackup ? `Última: ${formatDay(toISO(new Date(state.lastBackup))).toLowerCase()}` : 'Aún no has hecho ninguna'} · archivo .json</small></span>
    </button>
    <button class="settings-item" data-action="import-json">
      <span class="ic">${icon('upload')}</span>
      <span class="txt">Restaurar copia<small>Carga un archivo .json de copia de seguridad</small></span>
    </button>
  </div>

  <div class="section-title">Apariencia</div>
  <div class="list">
    <button class="settings-item" data-action="theme">
      <span class="ic">${icon('moon')}</span>
      <span class="txt">Tema<small>${themeLabel}</small></span>
    </button>
  </div>

  <div class="section-title">Peligro</div>
  <div class="list">
    <button class="settings-item" data-action="wipe">
      <span class="ic danger">${icon('trash')}</span>
      <span class="txt">Borrar todos los datos<small>${state.expenses.length} gastos y ${state.incomes.length} ingresos</small></span>
    </button>
  </div>

  <p class="note" style="text-align:center;margin-top:24px">Los datos se guardan solo en este dispositivo.<br>Haz copias de seguridad de vez en cuando.</p>`;
}

/* ======================================================================
 * Hoja inferior (formularios)
 * ==================================================================== */

let sheetOpen = false;

function openSheet(html, onMount) {
  const sheet = $('#sheet');
  sheet.innerHTML = `<div class="grabber"></div>${html}`;
  sheet.hidden = false;
  document.body.classList.add('sheet-open');
  $('#sheetBackdrop').hidden = false;
  sheet.scrollTop = 0;
  if (!sheetOpen) {
    sheetOpen = true;
    // Permite cerrar con el botón "atrás" de Android.
    history.pushState({ sheet: true }, '');
  }
  if (onMount) onMount(sheet);
}

function closeSheet(fromHistory = false) {
  if (!sheetOpen) return;
  sheetOpen = false;
  $('#sheet').hidden = true;
  document.body.classList.remove('sheet-open');
  $('#sheetBackdrop').hidden = true;
  $('#sheet').innerHTML = '';
  if (!fromHistory && history.state && history.state.sheet) history.back();
}

window.addEventListener('popstate', () => closeSheet(true));
$('#sheetBackdrop').addEventListener('click', () => closeSheet());

function sheetHeader(title) {
  return `<div class="sheet-head"><h3>${title}</h3>
    <button class="icon-btn" data-sheet="close" aria-label="Cerrar">${icon('close')}</button></div>`;
}

function dateField(value) {
  return `<div class="field"><label for="fDate">Fecha</label>
    <div class="inline">
      <input class="input" id="fDate" type="date" value="${value}" required>
      <div class="date-chips">
        <button type="button" class="chip" data-date="${todayISO()}">Hoy</button>
        <button type="button" class="chip" data-date="${addDaysISO(todayISO(), -1)}">Ayer</button>
      </div>
    </div></div>`;
}

function currencyField(value) {
  return `<div class="field"><span class="label">Moneda</span>
    <div class="segmented full" id="fCurrency">
      ${CURRENCIES.map(c => `<button type="button" data-cur="${c}" aria-pressed="${c === value}">${c} ${CURRENCY_SYMBOL[c]}</button>`).join('')}
    </div></div>`;
}

/** Conceptos más usados para rellenar gastos repetitivos con un toque. */
function frequentConcepts(currency, limit = 8) {
  const map = new Map();
  const sorted = state.expenses.filter(e => e.currency === currency).sort(byDateAsc);
  for (const e of sorted) {
    const key = e.concept.trim().toLowerCase();
    const prev = map.get(key);
    // Nos quedamos con el último importe y cuenta usados para ese concepto.
    map.set(key, { concept: e.concept, cents: e.cents, account: e.account, count: (prev ? prev.count : 0) + 1 });
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

/* ---------- Formulario de gasto ---------- */

function openExpenseForm(existing = null, preset = null) {
  const data = existing || preset || {};
  let currency = data.currency || ui.currency;
  let account = data.account || '';
  const isEdit = Boolean(existing);

  const title = isEdit ? 'Editar gasto' : (preset ? 'Duplicar gasto' : 'Nuevo gasto');
  let infoHtml = '';
  if (isEdit) {
    const calc = compute(existing.currency);
    const r = calc.rowById.get(existing.id);
    if (r) {
      infoHtml = `<ul class="detail-list">
        <li><span>Repuesto por ingresos (FIFO)</span><strong class="num">${money(r.covered, existing.currency)}</strong></li>
        <li><span>Pendiente</span><strong class="num">${money(r.pending, existing.currency)}</strong></li>
        ${r.checkpoints.map(c => `<li><span>Punto de control (ingreso ${formatDay(c.income.date)})</span><strong class="num" style="color:var(--warn)">${money(c.remaining, existing.currency)}</strong></li>`).join('')}
      </ul>`;
    }
  }

  const html = `${sheetHeader(title)}
    <form id="expenseForm" novalidate>
      <div class="field"><label for="fAmount">Importe</label>
        <div class="amount-wrap">
          <input class="input num" id="fAmount" inputmode="decimal" autocomplete="off" placeholder="0,00" value="${data.cents ? amountToInput(data.cents) : ''}">
          <span class="cur" id="fCurSymbol">${CURRENCY_SYMBOL[currency]}</span>
        </div>
      </div>
      <div class="field"><label for="fConcept">Concepto</label>
        <input class="input" id="fConcept" autocomplete="off" autocapitalize="sentences" enterkeyhint="done" placeholder="Ej.: Desayuno" value="${esc(data.concept || '')}">
        <div class="suggest" id="fSuggest"></div>
      </div>
      <div class="field"><span class="label">Cuenta a reponer</span><div class="acct-picker" id="fAccounts"></div></div>
      ${dateField(data.date || todayISO())}
      ${currencyField(currency)}
      ${infoHtml}
      <div class="btn-col">
        <button class="btn primary" type="submit">${icon('check')} Guardar</button>
        ${isEdit ? '' : `<button class="btn soft" type="button" id="fSaveAnother">Guardar y añadir otro</button>`}
      </div>
      ${isEdit ? `<div class="btn-row">
        <button class="btn soft" type="button" id="fDuplicate">${icon('duplicate')} Duplicar</button>
        <button class="btn danger" type="button" id="fDelete">${icon('trash')} Borrar</button>
      </div>` : ''}
    </form>`;

  openSheet(html, sheet => {
    const amountInput = $('#fAmount', sheet);
    const conceptInput = $('#fConcept', sheet);

    function renderAccounts() {
      const list = [...(state.accounts[currency] || [])];
      if (account && !list.includes(account)) list.push(account); // cuenta ya quitada de la lista
      $('#fAccounts', sheet).innerHTML = list.map(acc => `
        <button type="button" class="chip" data-acc="${esc(acc)}" aria-pressed="${acc === account}">
          <span class="dot" style="background:${colorFor(acc)}"></span>${esc(acc)}</button>`).join('')
        || '<span class="note">Añade cuentas en Ajustes.</span>';
    }

    function renderSuggestions() {
      const q = conceptInput.value.trim().toLowerCase();
      let list = frequentConcepts(currency);
      if (q) list = list.filter(f => f.concept.toLowerCase().includes(q) && f.concept.toLowerCase() !== q);
      $('#fSuggest', sheet).innerHTML = list.slice(0, 8).map((f, idx) => `
        <button type="button" class="chip" data-suggest="${idx}">${esc(f.concept)} <small class="num">${money(f.cents, currency)}</small></button>`).join('');
      $('#fSuggest', sheet)._list = list.slice(0, 8);
    }

    renderAccounts();
    renderSuggestions();

    conceptInput.addEventListener('input', renderSuggestions);

    sheet.addEventListener('click', ev => {
      const sug = ev.target.closest('[data-suggest]');
      if (sug) {
        const f = $('#fSuggest', sheet)._list[Number(sug.dataset.suggest)];
        conceptInput.value = f.concept;
        if (!amountInput.value || !isEdit) amountInput.value = amountToInput(f.cents);
        if (f.account) account = f.account;
        renderAccounts();
        renderSuggestions();
        return;
      }
      const acc = ev.target.closest('[data-acc]');
      if (acc) { account = acc.dataset.acc; renderAccounts(); return; }
      const d = ev.target.closest('[data-date]');
      if (d) { $('#fDate', sheet).value = d.dataset.date; return; }
      const c = ev.target.closest('[data-cur]');
      if (c) {
        currency = c.dataset.cur;
        sheet.querySelectorAll('[data-cur]').forEach(b => b.setAttribute('aria-pressed', b.dataset.cur === currency));
        $('#fCurSymbol', sheet).textContent = CURRENCY_SYMBOL[currency];
        if (!(state.accounts[currency] || []).includes(account)) account = '';
        renderAccounts();
        renderSuggestions();
      }
    });

    function read() {
      const cents = parseAmount(amountInput.value);
      const concept = conceptInput.value.trim();
      const date = $('#fDate', sheet).value;
      amountInput.classList.toggle('error', !cents);
      conceptInput.classList.toggle('error', !concept);
      $('#fDate', sheet).classList.toggle('error', !date);
      if (!cents || !concept || !date) return null;
      return { cents, concept, date, account, currency };
    }

    function submit(another) {
      const values = read();
      if (!values) return;
      if (isEdit) {
        Object.assign(state.expenses.find(e => e.id === existing.id), values);
        save();
        closeSheet();
        showToast('Gasto actualizado');
      } else {
        state.expenses.push({ id: uid(), seq: nextSeq(), ...values });
        save();
        if (another) {
          // Dejamos fecha, cuenta y moneda para meter varios seguidos.
          amountInput.value = '';
          conceptInput.value = '';
          renderSuggestions();
          conceptInput.focus();
          showToast(`Añadido: ${values.concept}`);
        } else {
          closeSheet();
          showToast('Gasto añadido');
        }
      }
      if (currency !== ui.currency) ui.currency = currency;
      render();
    }

    $('#expenseForm', sheet).addEventListener('submit', ev => { ev.preventDefault(); submit(false); });
    const another = $('#fSaveAnother', sheet);
    if (another) another.addEventListener('click', () => submit(true));

    if (isEdit) {
      $('#fDuplicate', sheet).addEventListener('click', () => {
        openExpenseForm(null, { ...existing, date: todayISO() });
      });
      $('#fDelete', sheet).addEventListener('click', () => deleteItems('expense', [existing.id]));
    } else if (!data.cents) {
      setTimeout(() => amountInput.focus(), 250);
    }
  });
}

/* ---------- Formulario de ingreso ---------- */

function openIncomeForm(existing = null, preset = null) {
  const data = existing || preset || {};
  let currency = data.currency || ui.currency;
  const isEdit = Boolean(existing);
  const title = isEdit ? 'Editar ingreso' : (preset ? 'Duplicar ingreso' : 'Nuevo ingreso');

  let detail = '';
  if (isEdit) {
    const calc = compute(existing.currency);
    const r = calc.incomeById.get(existing.id);
    if (r) {
      detail = `<div class="field"><span class="label">Reparto FIFO de este ingreso</span>
        <ul class="detail-list">
          ${r.covers.map(c => `<li><span>${esc(c.row.expense.concept)} · ${formatDay(c.row.expense.date)}</span><span class="num">${money(c.cents, currency)}</span></li>`).join('')}
          ${r.unassigned ? `<li><span>Sin asignar</span><span class="num" style="color:var(--ok)">${money(r.unassigned, currency)}</span></li>` : ''}
        </ul>
        ${r.checkpoint ? `<p class="note">${icon('flag')} Punto de control: se quedó en <strong>${esc(r.checkpoint.row.expense.concept)}</strong>, faltaban <strong>${money(r.checkpoint.remaining, currency)}</strong>.</p>` : ''}
      </div>`;
    }
  }

  const html = `${sheetHeader(title)}
    <form id="incomeForm" novalidate>
      <div class="field"><label for="fAmount">Importe</label>
        <div class="amount-wrap">
          <input class="input num" id="fAmount" inputmode="decimal" autocomplete="off" placeholder="0,00" value="${data.cents ? amountToInput(data.cents) : ''}">
          <span class="cur" id="fCurSymbol">${CURRENCY_SYMBOL[currency]}</span>
        </div>
        ${isEdit ? '' : '<div class="suggest" id="fQuick"></div>'}
      </div>
      ${dateField(data.date || todayISO())}
      <div class="field"><label for="fNote">Nota (opcional)</label>
        <input class="input" id="fNote" autocomplete="off" placeholder="Ej.: Bizum, transferencia..." value="${esc(data.note || '')}">
      </div>
      ${currencyField(currency)}
      <div class="btn-col"><button class="btn primary" type="submit">${icon('check')} Guardar</button></div>
      ${isEdit ? `<div class="btn-row">
        <button class="btn soft" type="button" id="fDuplicate">${icon('duplicate')} Duplicar</button>
        <button class="btn danger" type="button" id="fDelete">${icon('trash')} Borrar</button>
      </div>` : ''}
      ${detail}
    </form>`;

  openSheet(html, sheet => {
    const amountInput = $('#fAmount', sheet);

    // Importes rápidos: lo que falta del gasto actual y todo lo pendiente.
    function renderQuick() {
      const box = $('#fQuick', sheet);
      if (!box) return;
      const calc = compute(currency);
      const options = [];
      if (calc.current) {
        options.push({ cents: calc.current.pending, note: 'Pago: ' + calc.current.expense.concept,
          label: `Resto de ${calc.current.expense.concept}` });
      }
      if (calc.pending && (!calc.current || calc.pending !== calc.current.pending)) {
        options.push({ cents: calc.pending, note: 'Pago de todo lo pendiente', label: 'Todo lo pendiente' });
      }
      box._options = options;
      box.innerHTML = options.map((o, idx) => `<button type="button" class="chip" data-quick="${idx}">
        ${esc(o.label)} <small class="num">${money(o.cents, currency)}</small></button>`).join('');
    }
    renderQuick();

    sheet.addEventListener('click', ev => {
      const q = ev.target.closest('[data-quick]');
      if (q) {
        const o = $('#fQuick', sheet)._options[Number(q.dataset.quick)];
        amountInput.value = amountToInput(o.cents);
        amountInput.classList.remove('error');
        if (!$('#fNote', sheet).value) $('#fNote', sheet).value = o.note;
        return;
      }
      const d = ev.target.closest('[data-date]');
      if (d) { $('#fDate', sheet).value = d.dataset.date; return; }
      const c = ev.target.closest('[data-cur]');
      if (c) {
        currency = c.dataset.cur;
        sheet.querySelectorAll('[data-cur]').forEach(b => b.setAttribute('aria-pressed', b.dataset.cur === currency));
        $('#fCurSymbol', sheet).textContent = CURRENCY_SYMBOL[currency];
        renderQuick();
      }
    });

    $('#incomeForm', sheet).addEventListener('submit', ev => {
      ev.preventDefault();
      const cents = parseAmount(amountInput.value);
      const date = $('#fDate', sheet).value;
      amountInput.classList.toggle('error', !cents);
      $('#fDate', sheet).classList.toggle('error', !date);
      if (!cents || !date) return;
      const values = { cents, date, currency, note: $('#fNote', sheet).value.trim() };
      if (isEdit) {
        Object.assign(state.incomes.find(i => i.id === existing.id), values);
        showToast('Ingreso actualizado');
      } else {
        state.incomes.push({ id: uid(), seq: nextSeq(), ...values });
        showToast('Ingreso añadido');
      }
      save();
      closeSheet();
      ui.currency = currency;
      render();
    });

    if (isEdit) {
      $('#fDuplicate', sheet).addEventListener('click', () => openIncomeForm(null, { ...existing, date: todayISO() }));
      $('#fDelete', sheet).addEventListener('click', () => deleteItems('income', [existing.id]));
    } else if (!data.cents) {
      setTimeout(() => amountInput.focus(), 250);
    }
  });
}

/* ======================================================================
 * Acciones: borrar, duplicar, copiar, pegar
 * ==================================================================== */

function collectionFor(kind) {
  return kind === 'expense' ? state.expenses : state.incomes;
}

function deleteItems(kind, ids) {
  const snap = snapshot();
  const set = new Set(ids);
  if (kind === 'expense') state.expenses = state.expenses.filter(e => !set.has(e.id));
  else state.incomes = state.incomes.filter(i => !set.has(i.id));
  save();
  closeSheet();
  exitSelection();
  render();
  showToast(`${ids.length} ${ids.length === 1 ? 'elemento borrado' : 'elementos borrados'}`, () => restore(snap));
}

function duplicateItems(kind, ids, date) {
  const snap = snapshot();
  const source = collectionFor(kind).filter(item => ids.includes(item.id)).sort(byDateAsc);
  for (const item of source) {
    collectionFor(kind).push({ ...item, id: uid(), seq: nextSeq(), date: date || item.date });
  }
  save();
  exitSelection();
  render();
  showToast(`${source.length} ${source.length === 1 ? 'duplicado' : 'duplicados'}`, () => restore(snap));
}

function copySelection() {
  const kind = ui.view === 'gastos' ? 'expense' : 'income';
  const items = collectionFor(kind).filter(item => ui.selected.has(item.id)).sort(byDateAsc)
    .map(({ id, seq, ...rest }) => rest);
  setClipboard(kind, items);

  // También al portapapeles del sistema en formato tabla, por si lo quieres pegar en Excel.
  const tsv = items.map(it => kind === 'expense'
    ? [it.date, it.concept, amountToInput(it.cents), it.account].join('\t')
    : [it.date, amountToInput(it.cents), it.note || ''].join('\t')).join('\n');
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(tsv).catch(() => {});

  exitSelection();
  render();
  showToast(`${items.length} copiados. Pulsa «Pegar» para añadirlos.`);
}

function openPasteSheet() {
  const clip = getClipboard();
  if (!clip || !clip.items.length) return;
  const kind = clip.kind;
  const preview = clip.items.slice(0, 6).map(it => `<li>
    <span>${kind === 'expense' ? esc(it.concept) : (esc(it.note) || 'Ingreso')} · ${formatDay(it.date)}</span>
    <span class="num">${money(it.cents, it.currency)}</span></li>`).join('');

  const html = `${sheetHeader(`Pegar ${clip.items.length} ${kind === 'expense' ? 'gastos' : 'ingresos'}`)}
    <ul class="detail-list">${preview}${clip.items.length > 6 ? `<li><span>y ${clip.items.length - 6} más...</span></li>` : ''}</ul>
    <div class="field"><span class="label">¿Con qué fecha?</span>
      <div class="segmented full" id="pMode">
        <button type="button" data-mode="today" aria-pressed="true">Hoy</button>
        <button type="button" data-mode="original" aria-pressed="false">Originales</button>
        <button type="button" data-mode="custom" aria-pressed="false">Otra</button>
      </div>
      <input class="input" type="date" id="pDate" value="${todayISO()}" style="margin-top:10px" hidden>
    </div>
    <div class="btn-col">
      <button class="btn primary" id="pGo">${icon('paste')} Pegar</button>
      <button class="btn soft" id="pClear">Vaciar portapapeles</button>
    </div>`;

  openSheet(html, sheet => {
    let mode = 'today';
    sheet.addEventListener('click', ev => {
      const m = ev.target.closest('[data-mode]');
      if (!m) return;
      mode = m.dataset.mode;
      sheet.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === mode));
      $('#pDate', sheet).hidden = mode !== 'custom';
    });
    $('#pGo', sheet).addEventListener('click', () => {
      const snap = snapshot();
      const fixedDate = mode === 'today' ? todayISO() : mode === 'custom' ? $('#pDate', sheet).value : null;
      for (const item of clip.items) {
        collectionFor(kind).push({ ...item, id: uid(), seq: nextSeq(), date: fixedDate || item.date });
      }
      save();
      closeSheet();
      render();
      showToast(`${clip.items.length} pegados`, () => restore(snap));
    });
    $('#pClear', sheet).addEventListener('click', () => {
      try { localStorage.removeItem(CLIPBOARD_KEY); } catch { /* nada */ }
      closeSheet();
      render();
    });
  });
}

/* ---------- Selección múltiple ---------- */

function startSelection(firstId) {
  ui.selecting = true;
  ui.selected.clear();
  if (firstId) ui.selected.add(firstId);
  if (navigator.vibrate) navigator.vibrate(15);
  render();
}

function exitSelection() {
  ui.selecting = false;
  ui.selected.clear();
}

function toggleSelected(id) {
  if (ui.selected.has(id)) ui.selected.delete(id);
  else ui.selected.add(id);
  render();
}

function visibleIds() {
  return [...document.querySelectorAll('#view .row[data-id]')].map(el => el.dataset.id);
}

/* ======================================================================
 * Importar / exportar
 * ==================================================================== */

let xlsxPromise = null;
function loadXLSX() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (!xlsxPromise) {
    xlsxPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/xlsx.mini.min.js';
      script.onload = () => resolve(window.XLSX);
      script.onerror = () => { xlsxPromise = null; reject(new Error('No se pudo cargar el lector de Excel')); };
      document.head.appendChild(script);
    });
  }
  return xlsxPromise;
}

function pickFile(accept) {
  return new Promise(resolve => {
    const input = $('#fileInput');
    input.value = '';
    input.accept = accept;
    input.onchange = () => resolve(input.files[0] || null);
    input.click();
  });
}

function downloadFile(name, blob) {
  // Dentro de un iframe (p. ej. la vista previa en claude.ai) las descargas están bloqueadas.
  if (window.self !== window.top) {
    showToast('Las descargas no funcionan en la vista previa. Usa la app instalada.');
    return false;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return true;
}

/** Convierte el Excel original (hojas EUR, KZT, Ingresos) al formato de la app. */
function parseWorkbook(XLSX, wb) {
  const result = { expenses: [], incomes: [], accounts: { EUR: [], KZT: [] }, skipped: 0 };
  const allRowsOf = name => {
    const ws = wb.Sheets[name];
    return ws ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }) : [];
  };
  const rowsOf = name => allRowsOf(name).slice(1);

  // Un Excel exportado por esta app tiene la columna "Moneda" en Ingresos. En ese caso
  // los ingresos ya traen su moneda y la columna E de KZT es el repuesto calculado,
  // no un repuesto manual (si se leyera, se contaría dos veces).
  const incomeHeader = allRowsOf('Ingresos')[0] || [];
  const fromThisApp = String(incomeHeader[2] ?? '').trim().toLowerCase() === 'moneda';

  for (const currency of CURRENCIES) {
    let kztRepuesto = 0;
    let firstDate = null;
    for (const row of rowsOf(currency)) {
      const [rawDate, concept, rawAmount, account, repuesto] = row;
      if (rawDate == null && concept == null && rawAmount == null) continue;
      const date = parseLooseDate(rawDate);
      const cents = typeof rawAmount === 'number' ? Math.round(rawAmount * 100) : parseAmount(rawAmount);
      if (!date || !cents || cents <= 0) { result.skipped++; continue; }
      const acc = account ? String(account).trim() : '';
      result.expenses.push({ date, concept: String(concept ?? '').trim() || 'Sin concepto', cents, account: acc, currency });
      if (acc && !result.accounts[currency].includes(acc)) result.accounts[currency].push(acc);
      // En la hoja KZT el repuesto se metía a mano (columna E). Lo convertimos en un ingreso.
      if (!fromThisApp && currency === 'KZT' && typeof repuesto === 'number' && repuesto > 0) {
        kztRepuesto += Math.round(repuesto * 100);
        if (!firstDate || date < firstDate) firstDate = date;
      }
    }
    if (kztRepuesto > 0) {
      result.incomes.push({ date: firstDate, cents: kztRepuesto, currency: 'KZT', note: 'Repuesto inicial (Excel)' });
    }
  }

  for (const row of rowsOf('Ingresos')) {
    const [rawDate, rawAmount, rawCurrency, rawNote] = row;
    if (rawDate == null && rawAmount == null) continue;
    const date = parseLooseDate(rawDate);
    const cents = typeof rawAmount === 'number' ? Math.round(rawAmount * 100) : parseAmount(rawAmount);
    if (!date || !cents) { result.skipped++; continue; }
    const cur = String(rawCurrency ?? '').trim().toUpperCase();
    result.incomes.push({
      date, cents,
      currency: fromThisApp && CURRENCIES.includes(cur) ? cur : 'EUR',
      note: fromThisApp && rawNote ? String(rawNote).trim() : '',
    });
  }
  return result;
}

async function importExcel() {
  const file = await pickFile('.xlsx,.xls,.xlsm,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  if (!file) return;
  let parsed;
  try {
    const XLSX = await loadXLSX();
    const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true });
    if (!wb.Sheets.EUR && !wb.Sheets.Ingresos && !wb.Sheets.KZT) {
      showToast('El Excel no tiene hojas EUR, KZT o Ingresos');
      return;
    }
    parsed = parseWorkbook(XLSX, wb);
  } catch (err) {
    console.error(err);
    showToast('No se pudo leer el Excel');
    return;
  }

  const hasData = state.expenses.length || state.incomes.length;
  const html = `${sheetHeader('Importar Excel')}
    <ul class="detail-list">
      <li><span>Gastos</span><strong>${parsed.expenses.length}</strong></li>
      <li><span>Ingresos</span><strong>${parsed.incomes.length}</strong></li>
      ${parsed.skipped ? `<li><span>Filas ignoradas (sin fecha o importe)</span><strong>${parsed.skipped}</strong></li>` : ''}
    </ul>
    ${hasData ? '<p class="note">Ya tienes datos en la app. Puedes reemplazarlos o añadir los del Excel a los que ya hay.</p>' : ''}
    <div class="btn-col">
      <button class="btn primary" id="iReplace">${hasData ? 'Reemplazar todo' : 'Importar'}</button>
      ${hasData ? '<button class="btn soft" id="iMerge">Añadir a lo existente</button>' : ''}
    </div>`;

  openSheet(html, sheet => {
    const apply = replace => {
      const snap = snapshot();
      if (replace) { state.expenses = []; state.incomes = []; }
      // Se respeta el orden de filas del Excel, que es el que usa su FIFO.
      for (const e of parsed.expenses) state.expenses.push({ id: uid(), seq: nextSeq(), ...e });
      for (const i of parsed.incomes) state.incomes.push({ id: uid(), seq: nextSeq(), ...i });
      for (const c of CURRENCIES) {
        for (const acc of parsed.accounts[c]) if (!state.accounts[c].includes(acc)) state.accounts[c].push(acc);
      }
      save();
      closeSheet();
      ui.view = 'resumen';
      render();
      showToast('Excel importado', () => restore(snap));
    };
    $('#iReplace', sheet).addEventListener('click', () => apply(true));
    const merge = $('#iMerge', sheet);
    if (merge) merge.addEventListener('click', () => apply(false));
  });
}

async function exportExcel() {
  let XLSX;
  try {
    XLSX = await loadXLSX();
  } catch {
    showToast('No se pudo cargar el generador de Excel');
    return;
  }
  const wb = XLSX.utils.book_new();
  const num = cents => Math.round(cents) / 100;
  const asDate = iso => parseISO(iso);

  const eur = compute('EUR');
  const kzt = compute('KZT');

  const summary = [
    ['RESUMEN DE SALDOS', 'EUR (€)', 'KZT (₸)'],
    ['Gastos originales', num(eur.totalExpense), num(kzt.totalExpense)],
    ['Repuesto / asignado', num(eur.covered), num(kzt.covered)],
    ['Pendiente total', num(eur.pending), num(kzt.pending)],
    ['Ingresos sin asignar', num(eur.unassigned), num(kzt.unassigned)],
    [],
    ['Pendiente por cuenta', 'EUR (€)', 'KZT (₸)'],
  ];
  const accNames = new Set([...eur.byAccount.keys(), ...kzt.byAccount.keys()]);
  for (const acc of accNames) {
    summary.push([acc, num(eur.byAccount.get(acc)?.pending || 0), num(kzt.byAccount.get(acc)?.pending || 0)]);
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), 'Resumen');

  for (const calc of [eur, kzt]) {
    const cur = calc.currency;
    const rows = [['Fecha', 'Concepto', `Importe ${cur}`, 'Cuenta a reponer', 'Repuesto por ingresos (FIFO)', `Pendiente ${cur}`, 'Punto de control']];
    for (const r of calc.rows) {
      rows.push([asDate(r.expense.date), r.expense.concept, num(r.expense.cents), r.expense.account,
        num(r.covered), num(r.pending), r.checkpoints.length ? num(r.checkpoints[r.checkpoints.length - 1].remaining) : null]);
    }
    const ws = XLSX.utils.aoa_to_sheet(rows, { cellDates: true });
    ws['!cols'] = [{ wch: 12 }, { wch: 26 }, { wch: 12 }, { wch: 18 }, { wch: 14 }, { wch: 12 }, { wch: 14 }];
    XLSX.utils.book_append_sheet(wb, ws, cur);
  }

  const incomeRows = [['Fecha', 'Importe', 'Moneda', 'Nota']];
  for (const i of [...state.incomes].sort(byDateAsc)) incomeRows.push([asDate(i.date), num(i.cents), i.currency, i.note || '']);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(incomeRows, { cellDates: true }), 'Ingresos');

  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array', cellDates: true });
  downloadFile(`Cuentas-${todayISO()}.xlsx`, new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
}

/** Días que han pasado desde una marca de tiempo (ms). */
function daysSince(ms) {
  return Math.floor((Date.now() - ms) / 86400000);
}

/** Hace falta recordar la copia si hay datos y cambios sin copiar desde hace una semana. */
function needsBackup() {
  if (!state.expenses.length && !state.incomes.length) return false;
  if (!state.lastBackup) return true;
  return (state.updatedAt || 0) > state.lastBackup && daysSince(state.lastBackup) >= 7;
}

function markBackupDone() {
  state.lastBackup = Date.now();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); // sin tocar updatedAt
  } catch { /* nada */ }
  render();
  showToast('Copia de seguridad guardada');
}

async function exportJSON() {
  const name = `cuentas-copia-${todayISO()}.json`;
  const json = JSON.stringify({ ...state, lastBackup: Date.now() }, null, 2);

  // En el móvil se abre el menú de compartir (Drive, correo...). En el PC, se descarga.
  const isTouch = window.matchMedia('(pointer: coarse)').matches;
  if (isTouch && window.self === window.top && navigator.canShare && typeof File !== 'undefined') {
    const file = new File([json], name, { type: 'application/json' });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: 'Copia de Cuentas' });
        markBackupDone();
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return; // el usuario cerró el menú
        // Si compartir falla por otro motivo, se descarga.
      }
    }
  }
  if (downloadFile(name, new Blob([json], { type: 'application/json' }))) markBackupDone();
}

async function importJSON() {
  const file = await pickFile('.json,application/json');
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.expenses) || !Array.isArray(data.incomes)) throw new Error('Formato no válido');
    askConfirm({
      title: 'Restaurar copia',
      message: `Se reemplazarán los datos actuales por los de la copia (${data.expenses.length} gastos, ${data.incomes.length} ingresos).`,
      okLabel: 'Restaurar',
    }, () => {
      const snap = snapshot();
      state = { ...emptyState(), ...data };
      save();
      render();
      showToast('Copia restaurada', () => restore(snap));
    });
  } catch (err) {
    console.error(err);
    showToast('El archivo no es una copia válida');
  }
}

/** Pegar filas copiadas directamente de Excel (separadas por tabuladores). */
function openPasteTextSheet() {
  const html = `${sheetHeader('Pegar filas')}
    <p class="note">Copia en Excel las columnas <strong>Fecha, Concepto, Importe y Cuenta</strong> (sin la cabecera) y pégalas aquí. Se añadirán como gastos en ${ui.currency}.</p>
    <div class="field"><textarea class="input" id="tText" placeholder="05/10/2026	Portatil	80,45	Trade Republic"></textarea></div>
    <p class="note" id="tPreview"></p>
    <div class="btn-col"><button class="btn primary" id="tGo">Añadir</button></div>`;

  openSheet(html, sheet => {
    const area = $('#tText', sheet);
    const parse = () => area.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
      const cols = line.split('\t');
      return { date: parseLooseDate(cols[0]), concept: (cols[1] || '').trim(), cents: parseAmount(cols[2]), account: (cols[3] || '').trim() };
    });
    area.addEventListener('input', () => {
      const rows = parse();
      const ok = rows.filter(r => r.date && r.concept && r.cents).length;
      $('#tPreview', sheet).textContent = rows.length ? `${ok} filas válidas${rows.length - ok ? `, ${rows.length - ok} con errores` : ''}.` : '';
    });
    $('#tGo', sheet).addEventListener('click', () => {
      const valid = parse().filter(r => r.date && r.concept && r.cents);
      if (!valid.length) { area.classList.add('error'); return; }
      const snap = snapshot();
      for (const r of valid) {
        state.expenses.push({ id: uid(), seq: nextSeq(), ...r, currency: ui.currency });
        if (r.account && !state.accounts[ui.currency].includes(r.account)) state.accounts[ui.currency].push(r.account);
      }
      save();
      closeSheet();
      ui.view = 'gastos';
      render();
      showToast(`${valid.length} gastos añadidos`, () => restore(snap));
    });
  });
}

/* ---------- Gestión de cuentas ---------- */

function openAccountsSheet(currency = ui.currency) {
  const list = state.accounts[currency] || [];
  const used = new Set(state.expenses.filter(e => e.currency === currency).map(e => e.account));
  const html = `${sheetHeader('Cuentas')}
    <div class="segmented full" id="aCur">
      ${CURRENCIES.map(c => `<button type="button" data-cur="${c}" aria-pressed="${c === currency}">${c} ${CURRENCY_SYMBOL[c]}</button>`).join('')}
    </div>
    <div style="margin-top:10px">
      ${list.map((acc, idx) => `<div class="acct-edit">
        <span class="chip dot" style="padding:0;border:0;width:12px;height:12px;background:${colorFor(acc)}"></span>
        <span class="name">${esc(acc)}${used.has(acc) ? '' : ' <small class="note">(sin usar)</small>'}</span>
        <button class="icon-btn" data-rename="${idx}" aria-label="Renombrar">${icon('edit')}</button>
        <button class="icon-btn" data-remove="${idx}" aria-label="Quitar" style="color:var(--bad)">${icon('trash')}</button>
      </div>`).join('') || '<p class="note">No hay cuentas.</p>'}
    </div>
    <div class="field"><label for="aNew">Nueva cuenta</label>
      <div class="inline"><input class="input" id="aNew" placeholder="Nombre de la cuenta" autocomplete="off">
      <button class="btn primary" id="aAdd" style="height:50px">${icon('plus')}</button></div>
    </div>
    <p class="note">Quitar una cuenta no borra sus gastos; solo deja de aparecer en el selector. Renombrarla actualiza todos sus gastos.</p>`;

  openSheet(html, sheet => {
    sheet.addEventListener('click', ev => {
      const c = ev.target.closest('[data-cur]');
      if (c) { openAccountsSheet(c.dataset.cur); return; }
      const ren = ev.target.closest('[data-rename]');
      if (ren) {
        const idx = Number(ren.dataset.rename);
        const old = list[idx];
        askText({ title: 'Renombrar cuenta', label: 'Nuevo nombre', value: old }, name => {
          if (name && name !== old) {
            if (list.includes(name)) { showToast('Esa cuenta ya existe'); return; }
            list[idx] = name;
            state.expenses.forEach(e => { if (e.currency === currency && e.account === old) e.account = name; });
            save();
            render();
          }
          openAccountsSheet(currency);
        });
        return;
      }
      const rem = ev.target.closest('[data-remove]');
      if (rem) {
        list.splice(Number(rem.dataset.remove), 1);
        save(); render(); openAccountsSheet(currency);
      }
    });
    $('#aAdd', sheet).addEventListener('click', () => {
      const name = $('#aNew', sheet).value.trim();
      if (!name) return;
      if (!list.includes(name)) list.push(name);
      state.accounts[currency] = list;
      save(); render(); openAccountsSheet(currency);
    });
  });
}

/* ---------- Confirmaciones y preguntas dentro de la app ---------- */

function askConfirm({ title, message, okLabel = 'Aceptar', danger = false }, onOk) {
  const html = `${sheetHeader(esc(title))}
    <p class="note" style="font-size:15px">${esc(message)}</p>
    <div class="btn-row">
      <button class="btn soft" type="button" data-sheet="close">Cancelar</button>
      <button class="btn ${danger ? 'danger' : 'primary'}" type="button" id="cOk">${esc(okLabel)}</button>
    </div>`;
  openSheet(html, sheet => {
    $('#cOk', sheet).addEventListener('click', () => {
      closeSheet();
      onOk();
    });
  });
}

function askText({ title, label, value = '' }, onOk) {
  const html = `${sheetHeader(esc(title))}
    <form id="tForm" novalidate>
      <div class="field"><label for="tValue">${esc(label)}</label>
        <input class="input" id="tValue" autocomplete="off" value="${esc(value)}"></div>
      <div class="btn-row">
        <button class="btn soft" type="button" data-sheet="close">Cancelar</button>
        <button class="btn primary" type="submit">Guardar</button>
      </div>
    </form>`;
  openSheet(html, sheet => {
    const input = $('#tValue', sheet);
    setTimeout(() => input.focus(), 250);
    $('#tForm', sheet).addEventListener('submit', ev => {
      ev.preventDefault();
      onOk(input.value.trim());
    });
  });
}

/* ======================================================================
 * Toast con "Deshacer"
 * ==================================================================== */

let toastTimer = null;
/**
 * Aviso en la parte inferior. `action` es lo que hace el botón (por defecto "Deshacer").
 * Con `persistent` no se cierra solo.
 */
function showToast(message, action = null, { label = 'Deshacer', persistent = false } = {}) {
  const toast = $('#toast');
  toast.innerHTML = `<span>${esc(message)}</span>${action ? `<button type="button">${esc(label)}</button>` : ''}`;
  toast.hidden = false;
  if (action) {
    toast.querySelector('button').onclick = () => {
      toast.hidden = true;
      action();
    };
  }
  clearTimeout(toastTimer);
  if (!persistent) toastTimer = setTimeout(() => { toast.hidden = true; }, action ? 6000 : 2500);
}

/* ======================================================================
 * Eventos
 * ==================================================================== */

// Clics globales por data-action
document.addEventListener('click', ev => {
  if (ev.target.closest('[data-sheet="close"]')) { closeSheet(); return; }

  const el = ev.target.closest('[data-action]');
  if (!el) return;
  const value = el.dataset.value;

  switch (el.dataset.action) {
    case 'tab':
      ui.view = value;
      ui.search = '';
      exitSelection();
      saveUi();
      render();
      window.scrollTo({ top: 0 });
      break;
    case 'currency':
      ui.currency = value;
      if (ui.filter.startsWith('account:')) ui.filter = 'all';
      exitSelection();
      saveUi();
      render();
      break;
    case 'filter':
      ui.filter = ui.filter === value ? 'all' : value;
      render();
      break;
    case 'goto-account':
      ui.view = 'gastos';
      ui.filter = 'account:' + value;
      saveUi();
      render();
      window.scrollTo({ top: 0 });
      break;
    case 'add':
      if (ui.view === 'ingresos') openIncomeForm();
      else openExpenseForm();
      break;
    case 'start-select': startSelection(); break;
    case 'cancel-select': exitSelection(); render(); break;
    case 'select-all': {
      const ids = visibleIds();
      const all = ids.every(id => ui.selected.has(id));
      ui.selected = new Set(all ? [] : ids);
      render();
      break;
    }
    case 'copy': copySelection(); break;
    case 'duplicate-selected': openDuplicateSheet(); break;
    case 'delete-selected': {
      const n = ui.selected.size;
      const kind = ui.view === 'gastos' ? 'expense' : 'income';
      const ids = [...ui.selected];
      askConfirm({
        title: `Borrar ${n} ${n === 1 ? 'elemento' : 'elementos'}`,
        message: 'Podrás deshacerlo justo después.',
        okLabel: 'Borrar', danger: true,
      }, () => deleteItems(kind, ids));
      break;
    }
    case 'paste': openPasteSheet(); break;
    case 'edit-accounts': openAccountsSheet(); break;
    case 'import-xlsx': importExcel(); break;
    case 'export-xlsx': exportExcel(); break;
    case 'export-json': exportJSON(); break;
    case 'import-json': importJSON(); break;
    case 'paste-text': openPasteTextSheet(); break;
    case 'theme': {
      const order = ['auto', 'light', 'dark'];
      state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
      save();
      render();
      break;
    }
    case 'wipe': {
      askConfirm({
        title: 'Borrar todos los datos',
        message: `Se borrarán ${state.expenses.length} gastos y ${state.incomes.length} ingresos. Haz antes una copia de seguridad si la necesitas.`,
        okLabel: 'Borrar todo', danger: true,
      }, () => {
        const snap = snapshot();
        state.expenses = [];
        state.incomes = [];
        save();
        render();
        showToast('Datos borrados', () => restore(snap));
      });
      break;
    }
  }
});

function openDuplicateSheet() {
  const kind = ui.view === 'gastos' ? 'expense' : 'income';
  const ids = [...ui.selected];
  const html = `${sheetHeader(`Duplicar ${ids.length}`)}
    <div class="btn-col">
      <button class="btn primary" data-dup="today">Con fecha de hoy</button>
      <button class="btn soft" data-dup="original">Con su fecha original</button>
    </div>`;
  openSheet(html, sheet => {
    sheet.addEventListener('click', ev => {
      const b = ev.target.closest('[data-dup]');
      if (!b) return;
      closeSheet();
      duplicateItems(kind, ids, b.dataset.dup === 'today' ? todayISO() : null);
    });
  });
}

$('#fab').addEventListener('click', () => {
  if (ui.view === 'ingresos') openIncomeForm();
  else openExpenseForm();
});

// Buscador
document.addEventListener('input', ev => {
  if (ev.target.id === 'searchInput') {
    ui.search = ev.target.value;
    render();
  }
});

// Filas: toque = editar (o marcar en modo selección), pulsación larga = seleccionar.
(function setupRowGestures() {
  const view = $('#view');
  let timer = null;
  let startX = 0;
  let startY = 0;
  let longPressed = false;

  view.addEventListener('pointerdown', ev => {
    const row = ev.target.closest('.row[data-id]');
    if (!row) return;
    longPressed = false;
    startX = ev.clientX;
    startY = ev.clientY;
    clearTimeout(timer);
    timer = setTimeout(() => {
      longPressed = true;
      if (!ui.selecting) startSelection(row.dataset.id);
      else toggleSelected(row.dataset.id);
    }, 450);
  });

  const cancel = () => clearTimeout(timer);
  view.addEventListener('pointerup', cancel);
  view.addEventListener('pointercancel', cancel);
  view.addEventListener('pointermove', ev => {
    if (Math.abs(ev.clientX - startX) > 10 || Math.abs(ev.clientY - startY) > 10) cancel();
  });
  view.addEventListener('contextmenu', ev => { if (ev.target.closest('.row')) ev.preventDefault(); });

  view.addEventListener('click', ev => {
    const row = ev.target.closest('.row[data-id]');
    if (!row) return;
    if (longPressed) { longPressed = false; return; }
    const id = row.dataset.id;
    if (ui.selecting) { toggleSelected(id); return; }
    if (row.dataset.kind === 'expense') openExpenseForm(state.expenses.find(e => e.id === id));
    else openIncomeForm(state.incomes.find(i => i.id === id));
  });
})();

// Si los datos cambian en otra pestaña, refrescar.
window.addEventListener('storage', ev => {
  if (ev.key === STORAGE_KEY) { state = loadState(); render(); }
  if (ev.key === CLIPBOARD_KEY) render();
});

/* ======================================================================
 * Arranque
 * ==================================================================== */

// Pide al navegador que no borre los datos si se queda sin espacio.
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

/*
 * Actualizaciones: la app abre siempre desde la copia guardada (rápido y sin conexión).
 * Cuando hay una versión nueva publicada, se descarga en segundo plano y se avisa
 * para recargar.
 */
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  let userAskedReload = false;

  const offerUpdate = worker => {
    showToast('Hay una versión nueva de la app', () => {
      userAskedReload = true;
      worker.postMessage('skipWaiting');
    }, { label: 'Actualizar', persistent: true });
  };

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // Solo recargamos si lo ha pedido el usuario (no en la primera instalación).
    if (userAskedReload) location.reload();
  });

  navigator.serviceWorker.register('sw.js').then(reg => {
    // Ya había una versión nueva esperando
    if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);

    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(worker);
      });
    });

    // Al volver a la app (estaba en segundo plano), comprobar si hay versión nueva.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch(() => { /* sin modo offline */ });
}

render();
