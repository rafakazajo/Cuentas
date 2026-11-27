/*
 * Tests de los cálculos (reparto FIFO, puntos de control y lectura de importes y fechas).
 *
 * Ejecutar desde la raíz del proyecto (Node 18 o superior, sin instalar nada):
 *   node --test tests/calculos.test.js
 *
 * Los datos son inventados; no uses datos reales en un repositorio público.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAmount, parseLooseDate, computeFIFO } = require('../calculos.js');

let seq = 0;
const gasto = (date, cents, account = 'Banco A', currency = 'EUR') =>
  ({ id: 'g' + ++seq, seq, date, concept: 'Gasto ' + seq, cents, account, currency });
const ingreso = (date, cents, currency = 'EUR') =>
  ({ id: 'i' + ++seq, seq, date, cents, currency, note: '' });

test('parseAmount entiende los formatos habituales', () => {
  assert.equal(parseAmount('16,16'), 1616);
  assert.equal(parseAmount('16.16'), 1616);
  assert.equal(parseAmount('1.234,56'), 123456);
  assert.equal(parseAmount('1,234.56'), 123456);
  assert.equal(parseAmount('30 €'), 3000);
  assert.equal(parseAmount('12,5'), 1250);
  assert.equal(parseAmount('0'), null);
  assert.equal(parseAmount('-5'), null);
  assert.equal(parseAmount('abc'), null);
  assert.equal(parseAmount(''), null);
});

test('parseLooseDate convierte fechas de Excel y de texto', () => {
  assert.equal(parseLooseDate('2026-10-05'), '2026-10-05');
  assert.equal(parseLooseDate('05/10/2026'), '2026-10-05');
  assert.equal(parseLooseDate('5-10-26'), '2026-10-05');
  assert.equal(parseLooseDate(46300), '2026-10-05'); // número de serie de Excel
  assert.equal(parseLooseDate(new Date(2026, 9, 5)), '2026-10-05');
  assert.equal(parseLooseDate('no es fecha'), null);
});

test('FIFO: los ingresos cubren primero los gastos más antiguos', () => {
  const expenses = [gasto('2026-01-02', 3000), gasto('2026-01-01', 5000), gasto('2026-01-03', 2000)];
  const incomes = [ingreso('2026-01-10', 6000)];
  const r = computeFIFO(expenses, incomes, ['Banco A'], 'EUR');

  // Orden por fecha: 50 (1 ene), 30 (2 ene), 20 (3 ene)
  assert.deepEqual(r.rows.map(x => x.expense.cents), [5000, 3000, 2000]);
  assert.deepEqual(r.rows.map(x => x.covered), [5000, 1000, 0]);
  assert.deepEqual(r.rows.map(x => x.pending), [0, 2000, 2000]);
  assert.equal(r.totalExpense, 10000);
  assert.equal(r.covered, 6000);
  assert.equal(r.pending, 4000);
  assert.equal(r.unassigned, 0);
});

test('punto de control: dónde se queda cada ingreso y cuánto faltaba', () => {
  const expenses = [gasto('2026-01-01', 5000), gasto('2026-01-02', 3000), gasto('2026-01-03', 2000)];
  const incomes = [ingreso('2026-01-05', 6000), ingreso('2026-01-06', 2500)];
  const r = computeFIFO(expenses, incomes, [], 'EUR');

  // 1er ingreso (60): cubre 50 + 10 del segundo gasto -> faltaban 20 de ese gasto
  assert.equal(r.incomeRows[0].checkpoint.row, r.rows[1]);
  assert.equal(r.incomeRows[0].checkpoint.remaining, 2000);
  // 2º ingreso (25): termina de cubrir el segundo (20) y 5 del tercero -> faltaban 15
  assert.equal(r.incomeRows[1].checkpoint.row, r.rows[2]);
  assert.equal(r.incomeRows[1].checkpoint.remaining, 1500);
  assert.deepEqual(r.incomeRows[1].covers.map(c => c.cents), [2000, 500]);

  // El gasto actual es el tercero: 5 cubiertos, 15 pendientes
  assert.equal(r.current, r.rows[2]);
  assert.equal(r.current.covered, 500);
  assert.equal(r.current.pending, 1500);
});

test('si el ingreso cuadra justo no hay punto de control', () => {
  const expenses = [gasto('2026-01-01', 5000), gasto('2026-01-02', 3000)];
  const incomes = [ingreso('2026-01-05', 5000)];
  const r = computeFIFO(expenses, incomes, [], 'EUR');
  assert.equal(r.incomeRows[0].checkpoint, null);
  assert.equal(r.current, r.rows[1]); // siguiente gasto por cubrir
});

test('ingresos de más: queda dinero sin asignar', () => {
  const expenses = [gasto('2026-01-01', 3000)];
  const incomes = [ingreso('2026-01-05', 5000)];
  const r = computeFIFO(expenses, incomes, [], 'EUR');
  assert.equal(r.pending, 0);
  assert.equal(r.unassigned, 2000);
  assert.equal(r.incomeRows[0].unassigned, 2000);
  assert.equal(r.current, null);
});

test('cada moneda va por separado', () => {
  const expenses = [gasto('2026-01-01', 5000, 'Banco A', 'EUR'), gasto('2026-01-01', 900000, 'Banco K', 'KZT')];
  const incomes = [ingreso('2026-01-05', 5000, 'EUR')];
  assert.equal(computeFIFO(expenses, incomes, [], 'EUR').pending, 0);
  assert.equal(computeFIFO(expenses, incomes, [], 'KZT').pending, 900000);
});

test('pendiente por cuenta', () => {
  const expenses = [gasto('2026-01-01', 4000, 'Banco A'), gasto('2026-01-02', 3000, 'Banco B'), gasto('2026-01-03', 1000, 'Banco A')];
  const incomes = [ingreso('2026-01-05', 5000)];
  const r = computeFIFO(expenses, incomes, ['Banco A', 'Banco B', 'Banco C'], 'EUR');
  assert.equal(r.byAccount.get('Banco A').pending, 1000);
  assert.equal(r.byAccount.get('Banco B').pending, 2000);
  assert.equal(r.byAccount.get('Banco C').pending, 0);
});

test('los céntimos no acumulan errores de redondeo', () => {
  // Con decimales en coma flotante, 0.1 + 0.2 da 0.30000000000000004
  const expenses = [gasto('2026-01-01', 10), gasto('2026-01-02', 20)];
  const r = computeFIFO(expenses, [], [], 'EUR');
  assert.equal(r.totalExpense, 30);
});
