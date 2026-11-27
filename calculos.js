'use strict';

/*
 * Cálculos de la app, sin nada de interfaz.
 *
 * Este archivo se carga en el navegador antes que app.js y también se puede
 * usar desde Node para los tests (ver tests/calculos.test.js).
 */

function pad(n) { return String(n).padStart(2, '0'); }

function toISO(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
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

/** Orden FIFO: por fecha y, a igual fecha, por orden de creación. */
const byDateAsc = (a, b) => a.date.localeCompare(b.date) || a.seq - b.seq;
const byDateDesc = (a, b) => byDateAsc(b, a);

/**
 * Reparto FIFO de una moneda (equivalente a las fórmulas del Excel original):
 *   Repuesto  = MAX(0, MIN(Importe, TotalIngresos - SumaGastosAnteriores))
 *   Pendiente = Importe - Repuesto
 *
 * @param {Array} allExpenses gastos ({ id, seq, date, concept, cents, currency, account })
 * @param {Array} allIncomes  ingresos ({ id, seq, date, cents, currency, note })
 * @param {Array} accounts    cuentas configuradas para esta moneda
 * @param {string} currency   'EUR' o 'KZT'
 */
function computeFIFO(allExpenses, allIncomes, accounts, currency) {
  const expenses = allExpenses.filter(e => e.currency === currency).sort(byDateAsc);
  const incomes = allIncomes.filter(i => i.currency === currency).sort(byDateAsc);
  const totalIncome = incomes.reduce((sum, i) => sum + i.cents, 0);

  let cumulative = 0;
  const rows = expenses.map(expense => {
    const before = cumulative;
    cumulative += expense.cents;
    const covered = Math.max(0, Math.min(expense.cents, totalIncome - before));
    return { expense, before, after: cumulative, covered, pending: expense.cents - covered, checkpoints: [] };
  });
  const totalExpense = cumulative;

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
  for (const account of accounts || []) byAccount.set(account, { total: 0, pending: 0 });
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

// Para los tests con Node. En el navegador `module` no existe y esto no hace nada.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { pad, toISO, parseAmount, parseLooseDate, byDateAsc, byDateDesc, computeFIFO };
}
