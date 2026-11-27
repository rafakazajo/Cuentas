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

function pad(n) { return String(n).padStart(2, '0'); }

function toISO(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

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

/** Texto del usuario -> céntimos. Acepta "16,16", "16.16", "1.234,56" y "1 234". */
function parseAmount(text) {
  let s = String(text ?? '').trim().replace(/[\s€₸]/g, '');
  if (!s) return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > -1 && lastDot > -1) {
    // El último separador que aparece es el decimal; el otro es de miles.
    const decimal = lastComma > lastDot ? ',' : '.';
    const thousands = decimal === ',' ? '.' : ',';
    s = s.split(thousands).join('').replace(decimal, '.');
  } else {
    s = s.replace(',', '.');
  }
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const cents = Math.round(parseFloat(s) * 100);
  return cents > 0 ? cents : null;
}

/** Céntimos -> texto editable ("16,16"). */
function amountToInput(cents) {
  return (cents / 100).toFixed(2).replace('.', ',');
}

/** Fechas que llegan de Excel o de texto pegado -> "AAAA-MM-DD". */
function parseLooseDate(value) {
  if (value instanceof Date && !isNaN(value)) return toISO(value);
  if (typeof value === 'number' && value > 20000 && value < 80000) {
    // Número de serie de Excel (días desde 1899-12-30).
    const date = new Date(Math.round((value - 25569) * 86400 * 1000));
    return toISO(new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  }
  const s = String(value ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (m) {
    const year = m[3].length === 2 ? '20' + m[3] : m[3];
    return `${year}-${pad(m[2])}-${pad(m[1])}`;
  }
  return null;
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

const byDateAsc = (a, b) => a.date.localeCompare(b.date) || a.seq - b.seq;
const byDateDesc = (a, b) => byDateAsc(b, a);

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

/**
 * Calcula el reparto FIFO de una moneda.
 * Excel: Repuesto = MAX(0, MIN(Importe, TotalIngresos - SumaGastosAnteriores))
 *        Pendiente = MAX(0, Importe - Repuesto)
 */
function compute(currency) {
  const expenses = state.expenses.filter(e => e.currency === currency).sort(byDateAsc);
  const incomes = state.incomes.filter(i => i.currency === currency).sort(byDateAsc);
  const totalIncome = incomes.reduce((sum, i) => sum + i.cents, 0);

  let cumulative = 0;
  const rows = expenses.map(expense => {
    const before = cumulative;
    cumulative += expense.cents;
    const covered = Math.max(0, Math.min(expense.cents, totalIncome - before));
    return { expense, before, after: cumulative, covered, pending: expense.cents - covered, checkpoints: [] };
  });
  const totalExpense = cumulative;

  // Lo que habría que pagar para dejar cubierto cada gasto: por FIFO, su pendiente
  // más el de todos los gastos anteriores.
  let pendingSoFar = 0;
  for (const row of rows) {
    pendingSoFar += row.pending;
    row.pendingUpTo = pendingSoFar;
  }

  // Reparto de cada ingreso: qué gastos cubre y dónde se queda (punto de control).
  let start = 0;
  const incomeRows = incomes.map(income => {
    const end = start + income.cents;
    const covers = [];
    let checkpoint = null;
    for (const row of rows) {
      if (row.after <= start) continue;
      if (row.before >= end) break;
      const part = Math.min(end, row.after) - Math.max(start, row.before);
      if (part > 0) covers.push({ row, cents: part });
      if (row.before < end && end < row.after) {
        checkpoint = { row, remaining: row.after - end };
        row.checkpoints.push({ income, remaining: row.after - end });
      }
    }
    const unassigned = Math.max(0, end - Math.max(start, totalExpense));
    start = end;
    return { income, covers, checkpoint, unassigned };
  });

  const covered = Math.min(totalIncome, totalExpense);
  const byAccount = new Map();
  for (const account of state.accounts[currency] || []) byAccount.set(account, { total: 0, pending: 0 });
  for (const row of rows) {
    const key = row.expense.account || 'Sin cuenta';
    if (!byAccount.has(key)) byAccount.set(key, { total: 0, pending: 0 });
    const acc = byAccount.get(key);
    acc.total += row.expense.cents;
    acc.pending += row.pending;
  }

  // Gasto en el que está ahora mismo el reparto (parcialmente cubierto),
  // o el primero sin cubrir si el último ingreso cuadró justo.
  const current = rows.find(r => r.covered > 0 && r.pending > 0) || rows.find(r => r.pending > 0) || null;

  return {
    currency, rows, incomeRows, totalIncome, totalExpense, covered,
    pending: totalExpense - covered,
    unassigned: Math.max(0, totalIncome - totalExpense),
    byAccount, current,
    rowById: new Map(rows.map(r => [r.expense.id, r])),
    incomeById: new Map(incomeRows.map(r => [r.income.id, r])),
  };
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

  $('#fab').hidden = ui.view === 'ajustes' || ui.selecting;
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
        <div class="btn-col" style="margin-top:12px">${payButton(r, cur)}</div>
      </div>
    </div>`;
  } else if (calc.rows.length) {
    html += `<div class="card cp-card">
      <div class="cp-icon" style="background:var(--ok-soft);color:var(--ok)">${icon('check')}</div>
      <div><strong>Todo repuesto</strong><p>No queda nada pendiente en ${cur}.</p></div>
    </div>`;
  }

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
      <span class="txt">Copia de seguridad<small>Descarga todos los datos en un archivo .json</small></span>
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
      </ul>
      ${r.pending ? `<div class="btn-col" style="margin-top:12px">${payButton(r, existing.currency)}</div>` : ''}`;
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
      const pay = ev.target.closest('[data-pay]');
      if (pay) {
        ev.stopPropagation(); // que no lo vuelva a registrar el manejador general
        registerPayment(existing.currency, Number(pay.dataset.pay), pay.dataset.payNote);
        return;
      }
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

function registerPayment(currency, cents, note) {
  const snap = snapshot();
  state.incomes.push({ id: uid(), seq: nextSeq(), date: todayISO(), cents, currency, note });
  save();
  closeSheet();
  render();
  showToast(`Pago de ${money(cents, currency)} registrado`, () => restore(snap));
}

/** Botón para pagar lo que falta de un gasto (o todo lo pendiente hasta él). */
function payButton(row, currency) {
  if (!row || row.pending === 0) return '';
  const onlyThis = row.pendingUpTo === row.pending;
  const label = onlyThis ? 'Pagar lo que falta' : 'Pagar hasta aquí';
  return `<button class="btn pay" type="button" data-pay="${row.pendingUpTo}" data-pay-note="${esc('Pago: ' + row.expense.concept)}">
      ${icon('check')} ${label} · <span class="num">${money(row.pendingUpTo, currency)}</span>
    </button>
    ${onlyThis ? '' : `<p class="note">Incluye ${money(row.pendingUpTo - row.pending, currency)} de gastos anteriores, que se cubren antes por orden FIFO.</p>`}`;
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
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Convierte el Excel original (hojas EUR, KZT, Ingresos) al formato de la app. */
function parseWorkbook(XLSX, wb) {
  const result = { expenses: [], incomes: [], accounts: { EUR: [], KZT: [] }, skipped: 0 };
  const rowsOf = name => {
    const ws = wb.Sheets[name];
    return ws ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }).slice(1) : [];
  };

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
      if (currency === 'KZT' && typeof repuesto === 'number' && repuesto > 0) {
        kztRepuesto += Math.round(repuesto * 100);
        if (!firstDate || date < firstDate) firstDate = date;
      }
    }
    if (kztRepuesto > 0) {
      result.incomes.push({ date: firstDate, cents: kztRepuesto, currency: 'KZT', note: 'Repuesto inicial (Excel)' });
    }
  }

  for (const row of rowsOf('Ingresos')) {
    const [rawDate, rawAmount] = row;
    if (rawDate == null && rawAmount == null) continue;
    const date = parseLooseDate(rawDate);
    const cents = typeof rawAmount === 'number' ? Math.round(rawAmount * 100) : parseAmount(rawAmount);
    if (!date || !cents) { result.skipped++; continue; }
    result.incomes.push({ date, cents, currency: 'EUR', note: '' });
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

function exportJSON() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  downloadFile(`cuentas-copia-${todayISO()}.json`, blob);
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
function showToast(message, undo = null) {
  const toast = $('#toast');
  toast.innerHTML = `<span>${esc(message)}</span>${undo ? '<button type="button">Deshacer</button>' : ''}`;
  toast.hidden = false;
  if (undo) {
    toast.querySelector('button').onclick = () => {
      toast.hidden = true;
      undo();
    };
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, undo ? 6000 : 2500);
}

/* ======================================================================
 * Eventos
 * ==================================================================== */

// Clics globales por data-action
document.addEventListener('click', ev => {
  if (ev.target.closest('[data-sheet="close"]')) { closeSheet(); return; }

  // Botón de pago del Resumen (los de dentro de una hoja los gestiona su formulario).
  const pay = ev.target.closest('[data-pay]');
  if (pay && pay.isConnected && !pay.closest('#sheet')) {
    registerPayment(ui.currency, Number(pay.dataset.pay), pay.dataset.payNote);
    return;
  }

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

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => { /* sin modo offline */ });
}

render();
