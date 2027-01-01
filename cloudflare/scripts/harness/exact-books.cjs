'use strict'
const { SHOP, STORE, PRODUCTS, TWINS, COURIER } = require('./exact-shop.cjs')

const PLACE = { Shop: SHOP, Warehouse: STORE }
const MEMBER_ONE = 701, MEMBER_TWO = 702

// ---------------------------------------------------------------- what the owner's rules do not settle
// `taken` is the likeliest reading; books(acts, { id: choice }) keeps the books by another one.
const OPEN = [
  { id: 'soldCost', question: 'Which cost does a sold unit take: the average of all goods on hand at that moment, or the cost of the received date it leaves from? With the average, the costs of all sales do not add up to what was paid for the goods.', choices: ['average', 'date'], taken: 'average' },
  { id: 'averageRounds', question: 'The average cost at the fourth decimal: the rule of 25 Sep 2026 says up, the rule of 24 Sep keeps four decimals without a direction.', choices: ['up', 'nearest'], taken: 'up' },
  { id: 'centsOfRounding', question: 'Goods of 47.684 are charged as 47.68. Is revenue what was charged, or the exact sum? Taken: what was charged, so that receipts add up to the report.', choices: ['in', 'out'], taken: 'in' },
  { id: 'datesBack', question: 'A line was drawn from two received dates and some of it comes back: to which date first?', choices: ['last', 'first'], taken: 'last' },
  { id: 'collectedDay', question: 'Money received by payment method: on the day of the sale, or on the day it was paid (the daily summary of 27 Oct 2026 uses the day it was paid)?', choices: ['sale', 'paid'], taken: 'sale' },
  { id: 'cancelInShift', question: 'A sale is cancelled in the shift that took its money: does the drawer hand the money back (28 Dec 2026), or does a cancel move no shift money at all (20 Nov 2026)? A shift that is closed keeps its figures either way.', choices: ['handBack', 'nothing'], taken: 'handBack' },
  { id: 'laterCourier', question: 'The courier cost of a sale is corrected after its shift was closed: does the difference count in the drawer of the shift of today, as a corrected payment and a corrected refund do?', choices: ['today', 'nowhere'], taken: 'today' },
  { id: 'cancelledCourier', question: 'A sale with a courier cost is cancelled in the same shift: is the courier still paid out of the drawer, or does that money come back too? No rule names it.', choices: ['stays', 'comes back'], taken: 'stays' },
  { id: 'shiftLosses', question: 'The losses told beside a shift: those of every branch in its hours, or only those of the branch the shift was opened at?', choices: ['every branch', 'its branch'], taken: 'every branch' },
  { id: 'returnsOfCancelled', question: 'A sale with a return is cancelled later: does its return still count among the returns of its day?', choices: ['left out', 'counted'], taken: 'left out' },
  { id: 'taxShown', question: 'The tax of a day after goods came back: what was charged at first, or what is left after the tax of the refund?', choices: ['left', 'charged'], taken: 'left' },
  { id: 'stockValue', question: 'The value of the goods on hand: each unit at the cost of its received date, or the units of a product times its rounded average cost?', choices: ['dates', 'average'], taken: 'dates' },
  { id: 'productsAfterReturns', question: 'The report by product: do units, cost and profit of goods that came back come off, as they do in every other report?', choices: ['yes', 'no'], taken: 'yes' },
  { id: 'shiftSales', question: 'The number of sales a shift message tells beside its cancelled ones: without them, as the day message does, or with them?', choices: ['without', 'with'], taken: 'without' },
  { id: 'pointsOn', question: 'Does a member earn points on the delivery fee and the tax, or on the goods only?', choices: ['all', 'goods'], taken: 'all' },
]
// Other ways of counting; `fault`: against a rule of the owner, accepted only until it is mended and told in every run. The books never use them; books(acts, { id: true }) shows what the figures become, so that a difference can be named by its cause.
const READINGS = [
  { id: 'laterMoney', fault: true, words: 'money for an older unpaid sale counts in the shift and on the day of the sale, not when it is taken' },
  { id: 'laterChange', words: 'change at a later payment is what was paid too much, not what the cashier says' },
  { id: 'changeCovers', fault: true, words: 'a sale that is raised later is measured against the money handed over, also the part that was given back as change' },
  { id: 'raisedLater', fault: true, words: 'a sale that was paid in full and is raised later stays paid: what is missing is told nowhere, and counts as received' },
  { id: 'grossAfterLines', words: 'gross sales are told after the discounts on lines, not before them' },
  { id: 'returnCancelledLater', words: 'a return that is cancelled later changes the shift of the return, not the shift of today' },
]

// ---------------------------------------------------------------- the diary
// `at` is Cambodia time. Money is dollars and riel as a person writes them. `paid` rows: [method, dollars, riel]; `change`: [dollars, riel] put into the customer's hand.
const ACTS = [
  // Monday 28 December 2026
  { at: '2026-12-28 08:00', by: 'clerk', act: 'openShift', name: 'shift 1', usd: 100, khr: 400000 },
  { at: '2026-12-28 08:05', by: 'admin', act: 'promotion', name: 'ten off cream', product: 105, percent: 10, from: '2026-12-28', to: '2026-12-30' },
  { at: '2026-12-28 08:10', by: 'clerk', act: 'sell', name: 'S1', lines: [{ product: 101, units: 2 }], paid: [['Cash', 25, 0]] },
  { at: '2026-12-28 08:40', by: 'clerk', act: 'sell', name: 'S2', lines: [{ product: 103, units: 7, percentOff: 10 }, { product: 104, units: 3 }], discount: 0.5, paid: [['Cash', 20, 20000]], change: [1, 500] },
  { at: '2026-12-28 09:15', by: 'admin', act: 'sell', name: 'S3', member: MEMBER_ONE, lines: [{ product: 105, units: 1, promotion: true }, { product: 106, units: 10, wholesale: true }], paid: [['ABA', 29.29, 0]] },
  { at: '2026-12-28 10:00', by: 'clerk', act: 'sell', name: 'S4', member: MEMBER_TWO, lines: [{ product: 102, units: 4 }], delivery: { fee: 1.5, paidBy: 'customer', courier: 1.25 }, notPaid: true },
  { at: '2026-12-28 10:30', by: 'clerk', act: 'expense', name: 'ice', khr: 8000, day: '2026-12-28' },
  { at: '2026-12-28 11:00', by: 'clerk', act: 'expense', name: 'tape', usd: 3.35, day: '2026-12-28' },
  { at: '2026-12-28 12:00', by: 'clerk', act: 'sell', name: 'S5', lines: [{ product: 101, units: 5, amountOff: 0.25 }], paid: [['Cash', 100, 0]], change: [38, 3000] },
  { at: '2026-12-28 14:00', by: 'admin', act: 'stockIn', name: 'delivery 1', lines: [{ product: 103, place: 'Shop', units: 12, date: '2026-12-28', cost: 1.52 }, { product: 105, place: 'Warehouse', units: 6, date: '2026-12-27', cost: 10.4 }] },
  { at: '2026-12-28 15:00', by: 'admin', act: 'remove', name: 'broken balm', product: 102, place: 'Shop', units: 2, why: 'Broken' },
  { at: '2026-12-28 15:05', by: 'admin', act: 'remove', name: 'lost tint', product: 106, place: 'Shop', units: 1, why: 'Lost' },
  { at: '2026-12-28 15:10', by: 'admin', act: 'remove', name: 'soap counted less', product: 104, place: 'Shop', units: 3, why: 'Count' },
  { at: '2026-12-28 16:00', by: 'clerk', act: 'bringBackGoods', name: 'R1', sale: 'S1', lines: [{ line: 1, units: 1, to: 'shelf' }], refund: 'USD' },
  { at: '2026-12-28 17:00', by: 'clerk', act: 'sell', name: 'S6', lines: [{ product: 104, units: 3 }], paid: [['Cash', 0, 5000]], change: [0, 600] },
  { at: '2026-12-28 18:00', by: 'admin', act: 'move', name: 'balm to the shop', product: 102, from: 'Warehouse', to: 'Shop', units: 10 },
  { at: '2026-12-28 20:55', by: 'clerk', act: 'closeShift', name: 'shift 1', usd: 188, khr: 413000 },

  // Tuesday 29 December 2026
  { at: '2026-12-29 08:00', by: 'clerk', act: 'openShift', name: 'shift 2', usd: 120, khr: 300000 },
  { at: '2026-12-29 08:30', by: 'clerk', act: 'pay', name: 'S4 paid', sale: 'S4', paid: [['Cash', 20.5, 0]] },
  { at: '2026-12-29 09:00', by: 'clerk', act: 'sell', name: 'S7', member: MEMBER_ONE, lines: [{ product: 102, units: 2 }, { product: 101, units: 1 }], points: 20, paid: [['Cash', 20, 0]] },
  { at: '2026-12-29 10:00', by: 'clerk', act: 'bringBackGoods', name: 'R2', sale: 'S5', lines: [{ line: 1, units: 2, to: 'broken' }], refund: 'KHR' },
  { at: '2026-12-29 11:00', by: 'admin', act: 'taxSetting', on: true },
  { at: '2026-12-29 11:10', by: 'clerk', act: 'sell', name: 'S8', lines: [{ product: 105, units: 2, promotion: true }], tax: 3.96, paid: [['ABA', 20, 0], ['Cash', 23.54, 0]] },
  { at: '2026-12-29 12:00', by: 'clerk', act: 'bringBackGoods', name: 'R3', sale: 'S8', lines: [{ line: 1, units: 1, to: 'shelf' }], refund: 'USD' },
  { at: '2026-12-29 12:30', by: 'admin', act: 'taxSetting', on: false },
  { at: '2026-12-29 13:00', by: 'clerk', act: 'sell', name: 'S10', member: MEMBER_ONE, lines: [{ product: 106, units: 6 }, { product: 101, units: 1 }], notPaid: true },
  { at: '2026-12-29 13:10', by: 'admin', act: 'correct', sale: 'S10', line: 1, price: 0.99 },
  { at: '2026-12-29 13:15', by: 'admin', act: 'correct', sale: 'S10', line: 1, more: 4 },
  { at: '2026-12-29 13:20', by: 'admin', act: 'correct', sale: 'S10', line: 1, fewer: 2 },
  { at: '2026-12-29 13:25', by: 'admin', act: 'addLines', name: 'S10 more', sale: 'S10', lines: [{ product: 102, units: 2 }] },
  { at: '2026-12-29 13:30', by: 'admin', act: 'replaceLine', sale: 'S10', line: 2, with: { product: 105, units: 1 } },
  { at: '2026-12-29 13:35', by: 'admin', act: 'addDelivery', sale: 'S10', fee: 2, courier: 1.5 },
  { at: '2026-12-29 13:40', by: 'admin', act: 'deliveryFee', sale: 'S10', fee: 1 },
  { at: '2026-12-29 13:45', by: 'admin', act: 'changeMember', name: 'S10 customer', sale: 'S10', from: MEMBER_ONE, to: MEMBER_TWO },
  { at: '2026-12-29 13:50', by: 'admin', act: 'correct', sale: 'S10', line: 3, percentOff: 50 },
  { at: '2026-12-29 14:00', by: 'admin', act: 'changeMethod', name: 'S7 by bank', sale: 'S7', from: 'Cash', to: 'ABA' },
  { at: '2026-12-29 14:30', by: 'admin', act: 'correctDelivery', name: 'delivery 1 corrected', of: 'delivery 1', line: 1, units: 10, cost: 1.6, date: '2026-12-27' },
  { at: '2026-12-29 15:00', by: 'clerk', act: 'count', name: 'count 1', place: 'Shop', lines: [{ product: 102, dates: { '2026-09-01': [40, 39] } }, { product: 104, dates: { '2026-09-01': [51, 53] } }] },
  { at: '2026-12-29 15:20', by: 'admin', act: 'approveCount', count: 'count 1', why: { 102: 'Count' } },
  { at: '2026-12-29 15:30', by: 'clerk', act: 'expense', name: 'water', khr: 12000, day: '2026-12-28' },
  { at: '2026-12-29 16:00', by: 'admin', act: 'undo', of: 'balm to the shop' },
  { at: '2026-12-29 16:05', by: 'admin', act: 'redo', of: 'balm to the shop' },
  { at: '2026-12-29 16:10', by: 'admin', act: 'takeBack', of: 'lost tint' },
  { at: '2026-12-29 17:00', by: 'admin', act: 'courierCost', sale: 'S4', courier: 1.4 },
  { at: '2026-12-29 20:30', by: 'clerk', act: 'closeShift', name: 'shift 2', addedUsd: 5, addedKhr: 20000, usd: 140, khr: 220000 },

  // Wednesday 30 December 2026
  { at: '2026-12-30 07:30', by: 'clerk', act: 'openShift', name: 'shift 3', usd: 100, khr: 400000 },
  { at: '2026-12-30 07:40', by: 'admin', act: 'rate', main: 4000, change: 4000 },
  { at: '2026-12-30 08:00', by: 'clerk', act: 'bringBackGoods', name: 'R4', sale: 'S2', lines: [{ line: 1, units: 3, to: 'nothing' }], refund: 'KHR' },
  { at: '2026-12-30 09:00', by: 'clerk', act: 'sell', name: 'S11', lines: [{ product: 102, units: 2 }, { product: 106, units: 1 }], paid: [['Cash', 10.55, 0]] },
  { at: '2026-12-30 09:30', by: 'clerk', act: 'exchange', name: 'X1', sale: 'S11', lines: [{ line: 1, units: 1, to: 'shelf' }], takes: [{ product: 101, units: 1 }], paid: [['Cash', 7.75, 0]] },
  { at: '2026-12-30 10:00', by: 'clerk', act: 'exchange', name: 'X2', sale: 'S1', lines: [{ line: 1, units: 1, to: 'shelf' }], takes: [{ product: 106, units: 2 }], refund: 'USD' },
  { at: '2026-12-30 11:00', by: 'admin', act: 'cancel', name: 'S6 cancelled', sale: 'S6' },
  { at: '2026-12-30 11:30', by: 'clerk', act: 'sell', name: 'S12', lines: [{ product: 102, units: 1 }, { product: 104, units: 1 }], paid: [['Cash', 10, 0]], change: [4, 3600] },
  { at: '2026-12-30 11:40', by: 'clerk', act: 'cancel', name: 'S12 cancelled', sale: 'S12' },
  { at: '2026-12-30 11:50', by: 'admin', act: 'bringBackSale', sale: 'S12' },
  { at: '2026-12-30 12:00', by: 'admin', act: 'sell', name: 'S13', lines: [{ product: 103, units: 2 }], paid: [['ABA', 7.36, 0]] },
  { at: '2026-12-30 13:00', by: 'admin', act: 'merge', name: 'one serum', keep: 101, gone: 201 },
  { at: '2026-12-30 14:00', by: 'admin', act: 'add', name: 'serum, old date', product: 101, place: 'Shop', units: 10, date: '2026-08-01', cost: 5.6 },
  { at: '2026-12-30 14:30', by: 'admin', act: 'set', name: 'tint set', product: 106, place: 'Shop', date: '2026-06-01', to: 50, why: 'Count' },
  { at: '2026-12-30 15:00', by: 'admin', act: 'undo', of: 'tint set' },
  { at: '2026-12-30 15:05', by: 'admin', act: 'redo', of: 'tint set' },
  { at: '2026-12-30 15:30', by: 'admin', act: 'remove', name: 'cracked serum', product: 101, place: 'Shop', units: 1, why: 'Broken', kept: true },
  { at: '2026-12-30 16:00', by: 'clerk', act: 'sell', name: 'S14', member: MEMBER_TWO, lines: [{ product: 101, units: 3 }], notPaid: true, paid: [['Cash', 10, 0]] },
  { at: '2026-12-30 18:00', by: 'clerk', act: 'sell', name: 'S15', member: MEMBER_ONE, lines: [{ product: 102, units: 4 }], notPaid: true },
  { at: '2026-12-30 18:10', by: 'clerk', act: 'bringBackGoods', name: 'R5', sale: 'S15', lines: [{ line: 1, units: 1, to: 'shelf' }], refund: 'USD' },
  { at: '2026-12-30 18:30', by: 'clerk', act: 'sell', name: 'S16', member: MEMBER_TWO, lines: [{ product: 105, units: 2 }], notPaid: true, paid: [['Cash', 30, 0]] },
  { at: '2026-12-30 18:40', by: 'clerk', act: 'bringBackGoods', name: 'R6', sale: 'S16', lines: [{ line: 1, units: 1, to: 'shelf' }], refund: 'USD' },
  { at: '2026-12-30 23:57', by: 'clerk', act: 'sell', name: 'S17', lines: [{ product: 105, units: 1, promotion: true }], paid: [['Cash', 20, 0]], change: [0, 800] },
  { at: '2026-12-30 23:59', by: 'clerk', act: 'closeShift', name: 'shift 3', usd: 158, khr: 356000 },

  // Thursday 31 December 2026
  { at: '2026-12-31 00:01', by: 'clerk', act: 'openShift', name: 'shift 4', usd: 100, khr: 400000 },
  { at: '2026-12-31 00:02', by: 'clerk', act: 'sell', name: 'S18', lines: [{ product: 105, units: 1 }], paid: [['Cash', 0, 88000]] },
  { at: '2026-12-31 06:30', by: 'clerk', act: 'sell', name: 'S19', lines: [{ product: 104, units: 2 }], paid: [['Cash', 0, 2800]] },
  { at: '2026-12-31 09:00', by: 'clerk', act: 'pay', name: 'S14 last part', sale: 'S14', paid: [['ABA', 9, 0], ['Cash', 20, 0]] },
  { at: '2026-12-31 09:30', by: 'admin', act: 'cancelReturn', name: 'R5 cancelled', back: 'R5' },
  { at: '2026-12-31 10:00', by: 'clerk', act: 'pay', name: 'S15 paid', sale: 'S15', paid: [['Cash', 20, 0]], change: [1, 0] },
  { at: '2026-12-31 10:30', by: 'admin', act: 'stockIn', name: 'delivery 2', lines: [{ product: 104, place: 'Warehouse', units: 100, date: '2026-12-31', cost: 0.13 }, { product: 102, place: 'Shop', units: 20, date: '2026-09-01', cost: 2.3 }] },
  { at: '2026-12-31 11:00', by: 'admin', act: 'move', name: 'masks to the warehouse', product: 103, from: 'Shop', to: 'Warehouse', units: 5 },
  { at: '2026-12-31 11:10', by: 'admin', act: 'undo', of: 'masks to the warehouse' },
  { at: '2026-12-31 11:30', by: 'clerk', act: 'sell', name: 'S20', lines: [{ product: 106, units: 3 }, { product: 102, units: 1 }], delivery: { fee: 1.5, paidBy: 'shop', courier: 1 }, paid: [['ABA', 7.9, 0]] },
  { at: '2026-12-31 12:00', by: 'clerk', act: 'bringBackGoods', name: 'R7', sale: 'S20', lines: [{ line: 1, units: 3, to: 'shelf' }, { line: 2, units: 1, to: 'shelf' }], refund: 'USD' },
  { at: '2026-12-31 12:30', by: 'admin', act: 'cancel', name: 'S3 cancelled', sale: 'S3' },
  { at: '2026-12-31 14:00', by: 'clerk', act: 'expense', name: 'ice', khr: 5000, day: '2026-12-31' },
  { at: '2026-12-31 23:58', by: 'clerk', act: 'sell', name: 'S21', lines: [{ product: 101, units: 2 }], paid: [['Cash', 26, 0]] },
  { at: '2026-12-31 23:59', by: 'clerk', act: 'closeShift', name: 'shift 4', usd: 161, khr: 485000 },

  // Friday 1 January 2027
  { at: '2027-01-01 00:02', by: 'clerk', act: 'openShift', name: 'shift 5', usd: 100, khr: 400000 },
  { at: '2027-01-01 00:03', by: 'clerk', act: 'sell', name: 'S22', lines: [{ product: 102, units: 1 }], paid: [['Cash', 5, 0]], change: [0, 1000] },
  { at: '2027-01-01 00:10', by: 'clerk', act: 'bringBackGoods', name: 'R8', sale: 'S21', lines: [{ line: 1, units: 1, to: 'broken' }], refund: 'USD' },
  { at: '2027-01-01 08:00', by: 'admin', act: 'cancel', name: 'S21 cancelled', sale: 'S21' },
  { at: '2027-01-01 09:00', by: 'admin', act: 'cancelTogether', name: 'two cancelled', sales: ['S13', 'S18'] },
  { at: '2027-01-01 09:10', by: 'admin', act: 'undo', of: 'two cancelled' },
  { at: '2027-01-01 12:00', by: 'admin', act: 'remove', name: 'broken masks', product: 103, place: 'Shop', date: '2026-09-20', units: 2, why: 'Broken' },
  { at: '2027-01-01 13:00', by: 'admin', act: 'count', name: 'count 2', place: 'Warehouse', lines: [{ product: 104, dates: { '2026-09-01': [60, 57], '2026-12-31': [100, 100] } }] },
  { at: '2027-01-01 13:10', by: 'admin', act: 'approveCount', count: 'count 2', why: { 104: 'Lost' } },
  { at: '2027-01-01 15:00', by: 'admin', act: 'correctPayment', name: 'S22 by bank', sale: 'S22', paid: [['ABA', 4.75, 0]] },
  { at: '2027-01-01 21:00', by: 'clerk', act: 'closeShift', name: 'shift 5', usd: 90, khr: 399000 },

  // Saturday 2 January 2027
  { at: '2027-01-02 08:00', by: 'clerk', act: 'openShift', name: 'shift 6', usd: 100, khr: 400000 },
  { at: '2027-01-02 09:00', by: 'admin', act: 'sell', name: 'S23', member: MEMBER_ONE, lines: [{ product: 106, units: 12, wholesale: true }, { product: 103, units: 1, price: 3.333 }, { product: 105, units: 3, percentOff: 12.5 }], discount: 0.33, paid: [['Cash', 72.13, 0]] },
  { at: '2027-01-02 09:30', by: 'clerk', act: 'sell', name: 'S24', lines: [{ product: 103, units: 4 }], paid: [['Cash', 15, 0]], change: [0, 1100] },
  { at: '2027-01-02 09:40', by: 'clerk', act: 'bringBackGoods', name: 'R9', sale: 'S24', lines: [{ line: 1, units: 2, to: 'shelf' }], refund: 'USD' },
  { at: '2027-01-02 10:00', by: 'admin', act: 'cancelReturn', name: 'R2 cancelled', back: 'R2' },
  { at: '2027-01-02 11:00', by: 'clerk', act: 'expense', name: 'rent', usd: 45, day: '2027-01-01' },
]

// ---------------------------------------------------------------- doing one act over the real addresses
const ACTION = { shelf: 'restock', broken: 'damaged', nothing: 'none' }
const REASON = { Broken: 'Broken', Lost: 'Missing', Count: 'Correction' }

/** A shop with the settings the diary starts from. `ids` keeps what the server gave: sale, line, return, shift and history numbers. */
function beginBooks(shop) {
  shop.configure({ rate: 4100, changeRate: 4000, points: true, switches: ['ic_simple', 'ic_fix_stock', 'ic_wired', 'ic_lot_counts'] })
  shop.addTwins()
  shop.resetKeys()
  shop.diary = { sale: new Map(), back: new Map(), shift: new Map(), history: new Map(), count: new Map(), moved: new Map(), came: new Map(), fee: new Map() }
}
const lastId = (shop, table) => Number(shop.world.row(`SELECT COALESCE(MAX(id),0) AS n FROM ${table}`).n)
const batchOf = (shop, product, date, cost = null) => shop.world.row('SELECT id FROM product_batches WHERE variant_product_id=? AND substr(received_at,1,10)=? AND (? IS NULL OR unit_cost_usd=?) ORDER BY is_active DESC, id LIMIT 1', product, date, cost, cost)?.id // goods of one date may lie there at two costs
const tender = (paid) => (paid || []).map(([method, usd, khr]) => ({ method, amount_usd: usd, amount_khr: khr }))
const handed = (change) => (change ? { change_is_actual: true, change_usd: change[0], change_khr: change[1] } : {})
const lineItem = (line) => ({ product: line.product, quantity: line.units, ...(line.price != null ? { price: line.price } : {}), ...(line.wholesale ? { wholesale: true } : {}),
  ...(line.percentOff ? { discount: { type: 'percent', value: line.percentOff } } : line.amountOff ? { discount: { type: 'fixed', value: line.amountOff } } : {}) })

const bulkUpdate = (shop, name, action) => { const { id } = shop.diary.sale.get(name); return shop.call('POST', '/api/sales/bulk-update', { client_request_id: shop.key('bulkupd'), items: [{ id, expected_updated_at: shop.saleRow(id).updated_at }], action }) }

const DO = {
  openShift: (shop, a) => shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: a.usd, opening_float_khr: a.khr }),
  closeShift: (shop, a) => { const id = shop.diary.shift.get(a.name); return shop.call('POST', '/api/shifts/close', { shift_id: id, branch_id: SHOP, expected_revision: shop.world.row('SELECT revision AS n FROM shift_sessions WHERE id=?', id).n, closing_counted_usd: a.usd, closing_counted_khr: a.khr, additional_cash_usd: a.addedUsd ?? 0, additional_cash_khr: a.addedKhr ?? 0, client_request_id: `books-${shop.key('shift-close')}` }) },
  promotion: (shop, a) => shop.call('POST', '/api/promotions/rules', { title: a.name, rule_type: a.kind ?? 'percent_off', percent_off: a.percent ?? 0, save_usd: a.usd ?? 0, min_quantity: a.units ?? 1, min_spend_usd: a.spend ?? 0, scope_type: 'products', product_ids: [a.product], starts_at: a.from, ends_at: a.to, is_active: true, client_request_id: shop.key('promo') }),
  sell(shop, a) {
    const extra = { ...handed(a.change), ...(a.discount ? { discount_usd: a.discount } : {}), ...(a.tax ? { tax_usd: a.tax } : {}), ...(a.points ? { membership_points_redeemed: a.points, membership_discount_usd: a.points / 10 } : {}),
      ...(a.delivery ? { is_delivery: true, delivery_contact_id: COURIER.id, delivery_fee_usd: a.delivery.fee, delivery_fee_paid_by: a.delivery.paidBy === 'shop' ? 'store' : 'customer', delivery_actual_cost_usd: a.delivery.courier } : {}) }
    const request = shop.saleRequest({ items: a.lines.map((line) => ({ ...lineItem(line), ...(line.date ? { batch: batchOf(shop, line.product, line.date) } : {}) })), status: a.notPaid ? 'awaiting_payment' : 'completed', payment: tender(a.paid), customer: a.member, extra })
    a.lines.forEach((line, i) => { if (line.promotion) request.items[i].pricing_source = 'promotion' })
    return shop.reviewed('POST', '/api/sales', request)
  },
  expense: (shop, a) => shop.expense({ label: a.name, amount_usd: a.usd ?? 0, amount_khr: a.khr ?? 0, fee_date: a.day }),
  stockIn: (shop, a) => shop.stockIn(a.lines.map((line) => ({ product: line.product, branch: PLACE[line.place], quantity: line.units, date: line.date, cost: line.cost }))),
  remove: (shop, a) => shop.adjust({ productId: a.product, branchId: PLACE[a.place], type: 'remove', quantity: a.units, stock_reason: REASON[a.why], reason: a.name, ...(a.date ? { batchId: batchOf(shop, a.product, a.date) } : {}), ...(a.kept ? { conditionTag: 'broken' } : {}) }),
  add: (shop, a) => shop.adjust({ productId: a.product, branchId: PLACE[a.place], type: 'add', quantity: a.units, receivedDate: a.date, unitCostUsd: a.cost, supplierName: 'Supplier One', paymentStatus: 'paid', stock_reason: undefined, reason: a.name }),
  set: (shop, a) => { const batch = batchOf(shop, a.product, a.date), place = PLACE[a.place]; return shop.adjust({ productId: a.product, branchId: place, type: 'set', setScope: 'lot', batchId: batch, quantity: a.to, expectedLotQuantity: shop.lot(batch, place), expectedBranchQuantity: shop.stock(a.product, place), stock_reason: REASON[a.why], reason: a.name }) },
  move: (shop, a) => shop.transfer({ product: a.product, from: PLACE[a.from], to: PLACE[a.to], quantity: a.units, ...(a.date ? { batch: batchOf(shop, a.product, a.date, a.cost) } : {}) }),
  taxSetting: (shop, a) => shop.call('POST', '/api/settings', { tax_enabled: a.on ? 'true' : 'false' }),
  async rate(shop, a) { const answer = await shop.call('POST', '/api/settings', { exchange_rate: String(a.main), change_exchange_rate: String(a.change) }); shop.rate = a.main; return answer },
  pay(shop, a) { const sale = shop.diary.sale.get(a.sale); return shop.settle(sale.id, tender([...sale.paid, ...a.paid]), handed(a.change)) },
  cancel: (shop, a) => shop.cancel(shop.diary.sale.get(a.sale).id),
  cancelTogether: (shop, a) => shop.bulkStatus(a.sales.map((name) => shop.diary.sale.get(name).id), 'cancelled'),
  bringBackSale: (shop, a) => shop.bringBack(shop.diary.sale.get(a.sale).id),
  correct(shop, a) {
    const { id, lines } = shop.diary.sale.get(a.sale), item = lines[a.line - 1]
    if (a.more) return shop.amend(id, { kind: 'line_quantity_increased', sale_item_id: item, quantity: a.more })
    if (a.fewer) return shop.amend(id, { kind: 'line_quantity_decreased', sale_item_id: item, quantity: a.fewer })
    if (a.percentOff) return shop.amend(id, { kind: 'line_updated', sale_item_id: item, manual_discount_type: 'percent', manual_discount_value: a.percentOff })
    return shop.amend(id, { kind: 'line_updated', sale_item_id: item, selling_price_input_usd: a.price })
  },
  addLines: (shop, a) => shop.addItems(shop.diary.sale.get(a.sale).id, a.lines.map(lineItem)),
  removeLine(shop, a) { const { id, lines } = shop.diary.sale.get(a.sale); return shop.amend(id, { kind: 'line_removed', sale_item_id: lines[a.line - 1] }) },
  replaceLine(shop, a) { const { id, lines } = shop.diary.sale.get(a.sale); return shop.replaceLine(id, lines[a.line - 1], lineItem(a.with)) },
  addDelivery: (shop, a) => shop.amend(shop.diary.sale.get(a.sale).id, { kind: 'delivery_added', delivery_contact_id: COURIER.id, delivery_fee_usd: a.fee, delivery_actual_cost_usd: a.courier }),
  deliveryFee: (shop, a) => shop.amend(shop.diary.sale.get(a.sale).id, { kind: 'delivery_fee_changed', delivery_fee_usd: a.fee }),
  courierCost: (shop, a) => shop.amend(shop.diary.sale.get(a.sale).id, { kind: 'delivery_actual_cost_changed', delivery_actual_cost_usd: a.courier }),
  changeMember: (shop, a) => bulkUpdate(shop, a.sale, { kind: 'customer', source_id: a.from, target_id: a.to }),
  changeMethod: (shop, a) => bulkUpdate(shop, a.sale, { kind: 'payment_method', source: a.from, target: a.to }),
  async correctPayment(shop, a) {
    const { id } = shop.diary.sale.get(a.sale), opened = await shop.status(id, 'awaiting_payment')
    return opened.status === 200 ? shop.settle(id, tender(a.paid), { replace_existing_payment: true, ...handed(a.change) }) : opened
  },
  count: (shop, a) => shop.count(PLACE[a.place], a.lines.map((line) => {
    const dates = Object.entries(line.dates), sum = (i) => dates.reduce((n, [, pair]) => n + pair[i], 0)
    return { productId: line.product, seenQuantity: sum(0), countedQuantity: sum(1), lots: dates.map(([date, [seen, counted]]) => ({ batchId: batchOf(shop, line.product, date), scope: 'lot', seen, counted })), note: a.name, ...(line.why ? { stock_reason: REASON[line.why] } : {}) }
  })),
  async approveCount(shop, a) {
    const { id, products } = shop.diary.count.get(a.count), requestId = shop.key('approve'), choices = Object.entries(a.why || {}).map(([product, why]) => ({ productId: Number(product), stock_reason: REASON[why], note: a.count }))
    let answer
    do answer = await shop.call('POST', `/api/inventory-checks/sessions/${id}/approval`, { decision: 'approve', productIds: products, requestId, choices }); while (answer.status === 200 && answer.json?.approval?.applying)
    return answer
  },
  merge: (shop, a) => shop.call('POST', '/api/products/possible-duplicates/merge', { keepId: a.keep, mergeId: a.gone, stock: 'merge' }),
  async undo(shop, a) { let answer; for (const id of [...shop.diary.history.get(a.of)].reverse()) { answer = await shop.step(id, 'undo'); if (answer.status !== 200) break } return answer },
  async redo(shop, a) { let answer; for (const id of shop.diary.history.get(a.of)) { answer = await shop.step(id, 'redo'); if (answer.status !== 200) break } return answer },
  takeBack: (shop, a) => shop.revertMovement(shop.diary.moved.get(a.of)),
  cancelReturn(shop, a) {
    const id = shop.diary.back.get(a.back)
    if (!a.takenBack) return shop.returnStatus(id, 'completed', 'cancelled')
    const row = shop.world.row('SELECT status,return_type,updated_at FROM returns WHERE id=?', id) // an exchange: the goods the customer took were brought back first
    return shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('rb'), field: 'status', source: 'completed', target: 'cancelled', items: [{ id, expected_status: row.status, expected_method: row.return_type, expected_updated_at: row.updated_at, replacement: { return_ids: [shop.diary.back.get(a.takenBack)] } }] })
  },
  correctDelivery(shop, a) {
    const id = shop.diary.came.get(a.of)[a.line - 1], { world } = shop, line = world.row('SELECT batch_id,quantity FROM inventory_movements WHERE id=?', id)
    return shop.call('POST', `/api/inventory/stock-in-lines/${id}/edit`, { client_request_id: shop.key('line-edit'), reason: a.name, quantity: a.units, unit_cost_usd: a.cost, received_date: a.date, expected_quantity: line.quantity, expected_batch_id: line.batch_id,
      expected_batch_revision: Number(world.row("SELECT revision AS n FROM stock_session_revisions WHERE entity_type='batch' AND entity_key=?", String(line.batch_id))?.n ?? 0) })
  },
  clear: (shop, a) => shop.call('POST', '/api/inventory/clear', { client_request_id: shop.key('clear'), stock_reason: REASON[a.why], reason: a.name, products: a.products.map((id) => ({ productId: id, shown: shop.stock(id, SHOP) + shop.stock(id, STORE) })) }),
  moveTogether: (shop, a) => shop.transferBulk({ from: PLACE[a.from], to: PLACE[a.to], items: a.lines.map((line) => ({ product: line.product, quantity: line.units })) }),
  deleteExpense: (shop, a) => shop.call('DELETE', `/api/fees/${shop.diary.fee.get(a.of)}`),
  exchange(shop, a) {
    const { id, lines } = shop.diary.sale.get(a.sale)
    return shop.returnItems(id, a.lines.map((line) => ({ item: lines[line.line - 1], quantity: line.units, action: ACTION[line.to] })), { reason: a.name, refund_currency: a.refund === 'KHR' ? 'KHR' : 'USD',
      replacements: a.takes.map((line) => ({ product: line.product, quantity: line.units })), payment: () => ({ details: tender(a.paid), change_currency: a.refund === 'KHR' ? 'KHR' : 'USD' }) })
  },
  bringBackGoods(shop, a) {
    const { id, lines } = shop.diary.sale.get(a.sale)
    return shop.returnItems(id, a.lines.map((line) => ({ item: lines[line.line - 1], quantity: line.units, action: ACTION[line.to] })), { refund_currency: a.refund === 'KHR' ? 'KHR' : 'USD', reason: a.name })
  },
}

/** The lines of a sale keep the place they were written in; a line that was replaced gives its place to the new one, an added line comes last. */
function keepPlaces(before, now, a) {
  const added = now.filter((id) => !before.includes(id)), kept = before.map((id) => (now.includes(id) ? id : a.act === 'replaceLine' ? added.shift() : null))
  return [...kept, ...added]
}

/** Does one act and checks that the shop took it (or refused it, for an act marked `refused`). Remembers only the numbers the server gave. */
async function perform(shop, a) {
  const { diary, world } = shop, history = lastId(shop, 'action_history'), movements = lastId(shop, 'inventory_movements')
  if (a.at) shop.at(a.at)
  shop.as = a.by ?? 'admin'
  const answer = await DO[a.act](shop, a)
  shop.as = 'admin'
  const taken = answer.status >= 200 && answer.status < 300
  if (taken === Boolean(a.refused)) throw new Error(`${a.at} ${a.act} ${a.name ?? ''}: ${answer.status} ${answer.text.slice(0, 500)}`)
  if (!taken) return answer
  if (a.name) diary.history.set(a.name, world.rows('SELECT id FROM action_history WHERE id>? ORDER BY id', history).map((row) => row.id))
  if (a.act === 'stockIn') diary.came.set(a.name, world.rows("SELECT id FROM inventory_movements WHERE id>? AND movement_type='add' ORDER BY id", movements).map((row) => row.id))
  if (a.act === 'expense') diary.fee.set(a.name, lastId(shop, 'fees'))
  if (a.act === 'add' || a.act === 'remove') diary.moved.set(a.name, lastId(shop, 'inventory_movements'))
  if (a.act === 'count') diary.count.set(a.name, { id: answer.json.item.id, products: a.lines.map((line) => line.product) })
  if (diary.sale.has(a.sale)) diary.sale.get(a.sale).lines = keepPlaces(diary.sale.get(a.sale).lines, shop.saleItems(diary.sale.get(a.sale).id).map((row) => row.id), a)
  if (a.act === 'exchange') { const id = lastId(shop, 'sales'); diary.back.set(a.name, lastId(shop, 'returns')); diary.sale.set(a.name, { id, lines: shop.saleItems(id).map((row) => row.id) }) }
  if (a.act === 'sell') { const id = lastId(shop, 'sales'); diary.sale.set(a.name, { id, lines: shop.saleItems(id).map((row) => row.id), paid: a.paid ?? [] }) }
  if (a.act === 'openShift') diary.shift.set(a.name, answer.json.shift.id)
  if (a.act === 'bringBackGoods') diary.back.set(a.name, lastId(shop, 'returns'))
  return answer
}

// ---------------------------------------------------------------- the books: what every figure must be, from the diary alone
// Money is kept in whole ten-thousandths of a dollar and in whole riel. Nothing here reads the shop, its answers or its code.
const u4 = (usd) => Math.round(usd * 1e4)
const nearest = (amount, parts = 1) => Math.floor((2 * amount + parts) / (2 * parts)) // half goes up
const toCents = (amount) => nearest(amount, 100) * 100 // displayed-money-nearest-cent: what is asked for and shown is the nearest cent
const priceUp = (amount) => Math.ceil(amount / 100) * 100 // displayed-money-nearest-cent: a selling price goes up to the next cent
const hundreds = (riel) => Math.floor(riel / 100 + 1e-9) * 100 // owner-answers-21-oct: riel given back goes down to the next 100
const dayOf = (at) => at.slice(0, 10) // project_date_conventions: the business day is the Cambodia day, and the diary is written in Cambodia time
const sum = (list, of = (x) => x) => list.reduce((n, x) => n + of(x), 0)

function openBooks(choices = {}) {
  const choose = Object.fromEntries([...OPEN.map((question) => [question.id, choices[question.id] ?? question.taken]), ...READINGS.map((reading) => [reading.id, choices[reading.id] ?? false])])
  const products = new Map([...PRODUCTS, ...TWINS].map((p) => [p.id, { id: p.id, price: priceUp(u4(p.usd)), wholesale: priceUp(u4(p.wholesale ?? 0)), live: true }]))
  const parcels = [] // goods received together: product, received date, unit cost, units per place, in the order they came
  const shelf = new Map() // broken goods kept apart: product -> units
  const sales = new Map(), backs = new Map(), shifts = new Map(), promotions = [], losses = [], expenses = [], done = new Map(), flow = []
  const takings = [] // what customers paid and were given back, by any method, when it happened: { at, sale, what, usd, khr }
  const cash = [] // everything that goes through the drawer: { at, shift, usd, khr, kind, sale }
  let rate = 4100, changeRate = 4000, open = null, now = null, doing = null

  // ------------------------------------------------ goods
  const parcel = (product, date, cost, place, units) => {
    const same = parcels.find((p) => p.product === product && p.date === date && p.cost === cost)
    const into = same ?? { product, date, cost, order: parcels.length, units: { Shop: 0, Warehouse: 0 } }
    if (!same) parcels.push(into)
    into.units[place] += units
    return into
  }
  for (const p of [...PRODUCTS, ...TWINS]) for (const [, branch, date, units, cost] of p.lots) parcel(p.id, date, u4(cost), branch === SHOP ? 'Shop' : 'Warehouse', units)
  const held = (product, place, date) => parcels.filter((p) => p.product === product && p.units[place] > 0 && (!date || p.date === date)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order))
  const shift = (moves, sign = 1) => { for (const m of moves) m.parcel.units[m.place] += sign * m.units; return moves }
  const note = (kind, product, units) => flow.push({ kind, product, units, day: dayOf(now), at: now })
  /** Takes units off the shelf, oldest received date first (owner-answers-12-oct item 4: the deduction is first in, first out). */
  function take(product, place, units, date, cost) {
    const moves = []
    for (const p of held(product, place, date).filter((x) => cost == null || x.cost === u4(cost))) { const n = Math.min(p.units[place], units); if (n > 0) { moves.push({ parcel: p, place, units: -n }); units -= n } }
    if (units > 0) throw new Error(`the diary takes ${units} more of ${product} from the ${place} than there are`)
    return shift(moves)
  }
  /** What one unit of a product costs now: the average of what is on hand in both branches, each unit at the cost of its received date, up to the next 1/10,000 (product-child-row-model, 25 Sep 2026). */
  function costNow(product) {
    const on = parcels.filter((p) => p.product === product && p.cost > 0).map((p) => [p.units.Shop + p.units.Warehouse, p.cost]).filter(([n]) => n > 0)
    if (!on.length) return [...parcels].filter((p) => p.product === product).sort((a, b) => (a.date < b.date ? 1 : -1))[0].cost
    const units = sum(on, ([n]) => n), worth = sum(on, ([n, cost]) => n * cost)
    return choose.averageRounds === 'up' ? Math.ceil(worth / units - 1e-9) : nearest(worth, units)
  }

  // ------------------------------------------------ one sale
  const promotionOn = (product, day) => promotions.find((p) => p.product === product && p.from <= day && day <= p.to)
  /** Prices of one line. An amount off is per unit; a percentage is taken of the whole line; both are kept to 1/10,000 (displayed-money-nearest-cent item 3). */
  function price(line) {
    const p = products.get(line.product), rule = line.promotion ? promotionOn(line.product, dayOf(line.at)) : null
    const base = line.price != null ? priceUp(u4(line.price)) : line.wholesale ? p.wholesale : line.base ?? p.price
    line.base = base
    line.listed = base * line.units
    line.promoted = rule ? PROMOTED[rule.kind](rule, line) : 0
    line.off = line.percentOff ? nearest((line.listed - line.promoted) * line.percentOff * 100, 10000) : line.amountOff ? u4(line.amountOff) * line.units : 0
    line.total = line.listed - line.promoted - line.off
    return line
  }
  function newLine(from) {
    const line = price({ ...from, at: now, back: [], from: [] })
    line.cost = costNow(line.product) // the cost of a product at the moment of the sale stays with the line
    line.from = take(line.product, 'Shop', line.units, line.date)
    if (choose.soldCost === 'date') line.cost = nearest(sum(line.from, (m) => -m.units * m.parcel.cost), line.units)
    note('sold', line.product, -line.units)
    return line
  }
  const inSale = (sale) => sale.lines.filter(Boolean)
  const goodsOf = (sale) => sum(inSale(sale), (line) => line.total)
  /** What the customer owes for the sale: goods less discounts, tax, and a delivery fee the customer pays; to the nearest cent. */
  function totals(sale) {
    const goods = goodsOf(sale), fee = sale.delivery && sale.delivery.paidBy === 'customer' ? sale.delivery.fee : 0 // shop-paid-delivery-cancels-out: a fee the shop pays is no money at all
    const exact = goods - sale.discount - sale.pointsOff + sale.tax + fee
    return { goods, fee, exact, payable: toCents(exact) }
  }
  /** The part of the sale that came back, to the cent: goods with their share of every discount, and the tax that was paid on them. All goods back is everything but the delivery fee. */
  function backWorth(sale, gone = null) {
    const { goods, fee, payable } = totals(sale), lines = inSale(sale), units = (line) => line.returned ?? 0
    if (!goods || lines.every((line) => !units(line))) return { all: 0, tax: 0 }
    if (lines.every((line) => units(line) === line.units)) return { all: payable - fee, tax: sale.tax }
    const part = sum(lines, (line) => (line.total * units(line)) / line.units) / goods, net = goods - sale.discount - sale.pointsOff
    return { all: toCents(nearest((net + sale.tax) * part)), tax: nearest(sale.tax * part), exact: nearest(net * part) }
  }
  const inUsd = (paid, atRate) => sum(paid, ([, usd, khr]) => u4(usd) + (khr * 1e4) / atRate)
  const standing = (sale) => [...backs.values()].filter((back) => back.sale === sale && !back.cancelled)
  const refunded = (sale) => sum(standing(sale), (back) => back.usd)
  /** Not paid: what the sale costs less what came back and what was paid; half a cent short is paid (paid-within-half-cent, unpaid-returns-and-riel-refunds). */
  function owed(sale) {
    if (sale.cancelled || !sale.notPaid) return 0
    const left = missing(sale)
    return left <= 50 ? 0 : Math.round(left)
  }
  /** `settled`: what was to be paid for the sale when it was last paid in full (goods brought back before that lowered it). That much was taken and kept, whatever went back as change. */
  const costsNow = (sale) => totals(sale).payable - sum(standing(sale), (back) => back.lowered)
  const missing = (sale) => (sale.settled == null ? totals(sale).payable - refunded(sale) - inUsd(sale.paid, sale.rate) : totals(sale).payable - covering(sale) - sum(standing(sale), (back) => back.lowered))
  const covering = (sale) => (sale.settled != null && choose.raisedLater ? totals(sale).payable : sale.settled == null || choose.changeCovers ? Math.max(sale.settled ?? 0, inUsd(sale.paid, sale.rate)) : sale.settled)
  /** A sale is either not paid or completed (owner-answers-24-oct): raised above what was taken it is not paid for the rest, lowered to it it is paid again. */
  const followTotal = (sale) => { if (sale.settled != null && !sale.cancelled) sale.notPaid = !choose.raisedLater && missing(sale) > 50 }
  /** What the shop took for a sale above what it costs now: money that is the customer's. Change in riel counts at the rate for change; five cents, because it is rounded to notes. */
  function tooMuch(sale) {
    const over = sum(takings.filter((row) => row.sale === sale && row.what !== 'refund'), (row) => row.usd + (row.khr * 1e4) / (row.rate ?? sale.rate)) - costsNow(sale)
    return sale.cancelled || over <= 500 ? 0 : Math.round(over)
  }

  // ------------------------------------------------ the drawer
  const box = (kind, usd, khr, more = {}) => { if (usd || khr) cash.push({ at: now, shift: open, by: doing, kind, usd, khr, ...more }) }
  const takeMoney = (sale, paid, change) => {
    for (const [method, usd, khr] of paid) takings.push({ at: now, sale, what: method, usd: u4(usd), khr })
    if (change) takings.push({ at: now, sale, what: 'change', rate: changeRate, usd: -u4(change[0]), khr: -change[1] })
    const [usd, khr] = [1, 2].map((i) => sum(paid.filter((row) => row[0] === 'Cash'), (row) => row[i]))
    box('sales', u4(usd) - u4(change?.[0] ?? 0), khr - (change?.[1] ?? 0), { sale })
  }
  /** A payment that was written down wrong was never taken: its rows go, the right ones are written. */
  const forgetMoney = (sale) => { for (const list of [cash, takings]) for (const row of list.filter((r) => r.sale === sale && (r.kind === 'sales' || (r.what && r.what !== 'refund')))) list.splice(list.indexOf(row), 1) }
  /** What the drawer of a shift must hold. shift-additional-cash: money put in is added; owner-answers-20-nov: a refund counts in the shift that paid it. */
  function drawerOf(name) {
    const s = shifts.get(name), rows = cash.filter((row) => row.shift === name)
    const add = (kinds) => { const these = rows.filter((row) => kinds.includes(row.kind)); return { usd: sum(these, (row) => row.usd), khr: sum(these, (row) => row.khr) } }
    const taken = add(['sales', 'handedBack']), refunds = add(['refund']), spent = add(['expense']), courier = add(['courier'])
    const expected = { usd: s.opening.usd + s.added.usd + taken.usd + refunds.usd + spent.usd + courier.usd, khr: s.opening.khr + s.added.khr + taken.khr + refunds.khr + spent.khr + courier.khr }
    const minus = (m) => ({ usd: -m.usd || 0, khr: -m.khr || 0 })
    return { opening: s.opening, added: s.added, cashIn: taken, refunds: minus(refunds), expenses: minus(spent), courier: minus(courier), expected, counted: s.counted, difference: s.counted && { usd: s.counted.usd - expected.usd, khr: s.counted.khr - expected.khr } }
  }

  // ------------------------------------------------ the acts
  const saleOf = (name) => { const sale = sales.get(name); if (!sale) throw new Error(`the diary has no sale ${name}`); return sale }
  function newSale(a, lines, more = {}) {
    const sale = { name: a.name, shift: open, at: now, day: dayOf(now), cashier: a.by, member: a.member ?? null, rate, discount: u4(a.discount ?? 0), points: a.points ?? 0, pointsOff: u4((a.points ?? 0) / 10), tax: u4(a.tax ?? 0),
      delivery: a.delivery ? { fee: u4(a.delivery.fee), paidBy: a.delivery.paidBy, courier: u4(a.delivery.courier) } : null, notPaid: Boolean(a.notPaid), paid: [...(a.paid ?? [])], change: a.change ?? null, cancelled: null, ...more }
    sale.lines = lines.map(newLine)
    sales.set(a.name, sale)
    if (sale.paid.length) takeMoney(sale, sale.paid, sale.change)
    if (sale.paid.length && !sale.notPaid) sale.settled = totals(sale).payable
    if (sale.delivery) box('courier', -sale.delivery.courier, 0, { sale })
    return sale
  }
  /** The parcels a line gives back: the ones drawn last go back first (OPEN: datesBack). */
  function giveBack(line, units) {
    const out = [], order = choose.datesBack === 'last' ? [...line.from].reverse() : line.from
    for (const m of order) { const n = Math.min(-m.units - (m.back ?? 0), units); if (n > 0) { m.back = (m.back ?? 0) + n; units -= n; out.push({ parcel: m.parcel, place: 'Shop', units: n, drawn: m }) } }
    return shift(out)
  }
  const outOf = (line) => sum(line.from, (m) => -m.units - (m.back ?? 0))
  function goodsBack(a) {
    const sale = saleOf(a.sale), before = backWorth(sale), back = { name: a.name, shift: open, sale, at: now, day: dayOf(now), lines: [], cancelled: null, currency: a.refund ?? 'USD' }
    for (const { line: place, units, to } of a.lines) {
      const line = sale.lines[place - 1]
      line.returned = (line.returned ?? 0) + units
      const row = { line, units, to, moves: [] }
      if (to === 'shelf') { row.moves = giveBack(line, units); note('returned', line.product, units) }
      else { for (const m of [...line.from].reverse()) { const n = Math.min(-m.units - (m.back ?? 0), units - sum(row.moves, (x) => x.units)); if (n > 0) { m.back = (m.back ?? 0) + n; row.moves.push({ units: n, drawn: m }) } } if (to === 'broken') shelf.set(line.product, (shelf.get(line.product) ?? 0) + units) }
      back.lines.push(row)
    }
    const after = backWorth(sale)
    const owedBefore = owed(sale)
    back.usd = after.all - before.all; back.tax = after.tax - before.tax
    back.lowered = Math.min(owedBefore, back.usd) // unpaid-returns: on a sale that is not paid the debt goes down first, only the rest is money
    const money = back.usd - back.lowered
    back.khr = back.currency === 'KHR' ? hundreds((money * sale.rate) / 1e4) : 0 // exchange-rate-changes-are-prospective: the rate of the sale, not of today
    back.cash = back.currency === 'KHR' ? { usd: 0, khr: back.khr } : { usd: money, khr: 0 }
    box('refund', -back.cash.usd, -back.cash.khr, { sale })
    if (money) takings.push({ at: now, sale, what: 'refund', back, usd: -back.cash.usd, khr: -back.cash.khr })
    backs.set(a.name, back)
    return back
  }
  function stopSale(sale) {
    sale.cancelled = { at: now, shift: open, moves: [] }
    for (const line of inSale(sale)) { const units = outOf(line); if (units) { sale.cancelled.moves.push(...giveBack(line, units)); note('returned', line.product, units) } }
    if (choose.cancelledCourier === 'comes back') for (const row of cash.filter((r) => r.sale === sale && r.kind === 'courier' && r.shift === open)) { cash.splice(cash.indexOf(row), 1); sale.cancelled.courier = row }
    // The cash of a sale cancelled in its own shift goes back: what the sale cost, less what refunds had given; change given in the other currency stays given. A shift that is over keeps its figures.
    const mine = cash.filter((row) => row.sale === sale && row.kind === 'sales' && row.shift === open)
    sale.cancelled.rows = []
    if (!mine.length || choose.cancelInShift === 'nothing') return
    const usd = sum(mine, (row) => row.usd), khr = sum(mine, (row) => row.khr), given = sum(standing(sale), (back) => back.cash.usd + (back.cash.khr * 1e4) / sale.rate)
    const cross = usd < 0 || khr < 0 || given
    const cost = Math.max(0, Math.min(usd + (khr * 1e4) / sale.rate, totals(sale).payable) - given) // never more than the sale cost: change in riel is rounded
    const row = { at: now, shift: open, by: doing, kind: 'handedBack', sale, usd: cross ? -toCents(cost) : -usd, khr: cross ? 0 : -khr }
    cash.push(row); sale.cancelled.rows.push(row)
  }
  function restoreSale(sale) {
    for (const m of sale.cancelled.moves) { m.parcel.units.Shop -= m.units; m.drawn.back -= m.units; note('sold', m.parcel.product, -m.units) }
    for (const row of sale.cancelled.rows) cash.splice(cash.indexOf(row), 1)
    if (sale.cancelled.courier) cash.push(sale.cancelled.courier)
    sale.cancelled = null
  }
  /** What an Undo of a payment, a method or a customer gives back. */
  const remember = (sale) => ({ member: sale.member, paid: [...sale.paid], change: sale.change, notPaid: sale.notPaid, settled: sale.settled, cash: cash.filter((r) => r.sale === sale), takings: takings.filter((r) => r.sale === sale) })
  function recall(sale, was) {
    for (const [list, rows] of [[cash, was.cash], [takings, was.takings]]) { for (const row of list.filter((r) => r.sale === sale)) list.splice(list.indexOf(row), 1); list.push(...rows) }
    Object.assign(sale, { member: was.member, paid: was.paid, change: was.change, notPaid: was.notPaid, settled: was.settled })
  }
  function loss(a, product, place, moves, why, name) {
    const units = -sum(moves, (m) => m.units)
    // stock-removal-losses: goods that are gone count at cost; owner-answers-14-oct: at the cost that was recorded for them, so at the cost of their received date. A count that was wrong is no loss.
    if (units > 0 && why !== 'Count') losses.push({ name, at: now, day: dayOf(now), product, place, units, why, usd: sum(moves, (m) => -m.units * m.parcel.cost) })
  }

  const WRITE = {
    openShift(a) { shifts.set(a.name, { name: a.name, from: now, to: null, opening: { usd: u4(a.usd), khr: a.khr }, added: { usd: 0, khr: 0 }, counted: null }); open = a.name },
    closeShift(a) { Object.assign(shifts.get(a.name), { to: now, added: { usd: u4(a.addedUsd ?? 0), khr: a.addedKhr ?? 0 }, counted: { usd: u4(a.usd), khr: a.khr } }); open = null },
    promotion(a) { promotions.push({ kind: 'percent_off', ...a, usd: u4(a.usd ?? 0) }) },
    taxSetting() {},
    rate(a) { rate = a.main; changeRate = a.change },
    sell(a) { newSale(a, a.lines) },
    pay(a) { const sale = saleOf(a.sale), before = remember(sale); sale.paid.push(...a.paid); sale.change = a.change ?? null; sale.notPaid = false; sale.settled = costsNow(sale); const today = sale.shift === open; if (choose.laterChange) sale.change = a.change = null; takeMoney(sale, a.paid, a.change); if (!today && choose.laterMoney) cash.pop(); return { before } }, // owner-answers-21-oct: the shift that takes the money
    correctPayment(a) { const sale = saleOf(a.sale); forgetMoney(sale); sale.paid = [...a.paid]; sale.change = a.change ?? null; sale.settled = costsNow(sale); takeMoney(sale, a.paid, a.change) },
    changeMethod(a) { const sale = saleOf(a.sale), before = remember(sale), old = sale.paid; sale.paid = old.map((row) => (row[0] === a.from ? [a.to, ...row.slice(1)] : row)); forgetMoney(sale); takeMoney(sale, sale.paid, sale.change); return { before } },
    changeMember(a) { const sale = saleOf(a.sale), before = remember(sale); sale.member = a.to; return { before } },
    correct(a) {
      const line = saleOf(a.sale).lines[a.line - 1]
      if (a.price != null) line.price = a.price
      if (a.percentOff) { line.percentOff = a.percentOff; line.amountOff = 0 }
      if (a.more) { line.from.push(...take(line.product, 'Shop', a.more, line.date)); line.units += a.more; note('sold', line.product, -a.more) }
      if (a.fewer) { const back = giveBack(line, a.fewer); for (const m of back) { m.drawn.units += m.units; m.drawn.back -= m.units } line.units -= a.fewer; note('returned', line.product, a.fewer) }
      price(line)
    },
    addLines(a) { const { lines } = saleOf(a.sale), from = lines.length; lines.push(...a.lines.map(newLine)); return { from } },
    removeLine(a) { const sale = saleOf(a.sale), line = sale.lines[a.line - 1]; note('returned', line.product, outOf(line)); giveBack(line, outOf(line)); sale.lines[a.line - 1] = null },
    replaceLine(a) { const sale = saleOf(a.sale), line = sale.lines[a.line - 1]; note('returned', line.product, outOf(line)); giveBack(line, outOf(line)); sale.lines[a.line - 1] = newLine(a.with) },
    addDelivery(a) { const sale = saleOf(a.sale); sale.delivery = { fee: u4(a.fee), paidBy: 'customer', courier: u4(a.courier) }; box('courier', -sale.delivery.courier, 0, { sale }) },
    deliveryFee(a) { saleOf(a.sale).delivery.fee = u4(a.fee) },
    courierCost(a) { const { delivery } = saleOf(a.sale), more = u4(a.courier) - delivery.courier; delivery.courier = u4(a.courier); if (choose.laterCourier === 'today') box('courier', -more, 0, { sale: saleOf(a.sale) }) },
    cancel(a) { stopSale(saleOf(a.sale)) },
    cancelTogether(a) { for (const name of a.sales) stopSale(saleOf(name)) },
    bringBackSale(a) { restoreSale(saleOf(a.sale)) },
    deleteExpense(a) { const row = expenses.find((r) => r.name === a.of); expenses.splice(expenses.indexOf(row), 1); const paid = cash.find((r) => r.by === a.of && r.kind === 'expense'); cash.splice(cash.indexOf(paid), 1) },
    clear(a) { const moves = []; for (const id of a.products) for (const place of ['Shop', 'Warehouse']) { const units = sum(held(id, place), (p) => p.units[place]); if (units) { const out = take(id, place, units); moves.push(...out); loss(a, id, place, out, a.why, a.name); note(a.why, id, -units) } } return { moves } },
    moveTogether(a) { return { moves: a.lines.flatMap((line) => WRITE.move({ ...a, ...line }).moves) } },
    bringBackGoods(a) { goodsBack(a) },
    exchange(a) {
      // returns-flow-conventions item 3: what the customer takes instead is a sale of its own, made now; owner-answers-22-oct: only the difference is paid.
      const back = goodsBack(a), sale = newSale({ name: a.name, by: a.by, member: back.sale.member }, a.takes, { rate: back.sale.rate }) // decided: the return and the sale that comes out of it have one rate
      const cost = totals(sale).payable, paid = sum(a.paid ?? [], (row) => u4(row[1]))
      takings.push({ at: now, sale, what: 'Cash', usd: cost, khr: 0 })
      sale.paid = [['Cash', cost / 1e4, 0]]; sale.exchangeOf = back; sale.settled = cost
      box('sales', cost, 0, { sale })
      if (cost - back.usd + back.lowered !== paid - (a.refund ? back.usd - cost : 0)) throw new Error(`${a.name}: the diary pays ${paid / 1e4} for a difference of ${(cost - back.usd) / 1e4}`)
    },
    cancelReturn(a) {
      const back = backs.get(a.back)
      back.cancelled = { at: now }
      for (const row of back.lines) {
        row.line.returned -= row.units
        for (const m of row.moves) { m.drawn.back -= m.units; if (m.parcel) m.parcel.units.Shop -= m.units }
        if (row.to === 'broken') shelf.set(row.line.product, shelf.get(row.line.product) - row.units)
        if (row.to === 'shelf') note('sold', row.line.product, -row.units)
      }
      const taken = [...sales.values()].find((sale) => sale.exchangeOf === back)
      if (taken) { // the credit of the goods that came back was never money: the goods taken for it are not paid to that part (owner-answers-22-oct item 6)
        const credit = back.usd - back.lowered, own = (list, what) => list.find((r) => r.sale === taken && what(r))
        taken.paid = [['Cash', (totals(taken).payable - credit) / 1e4, 0]]; taken.notPaid = true; taken.settled = null
        own(cash, (r) => r.kind === 'sales').usd -= credit; own(takings, (r) => r.what === 'Cash').usd -= credit
        for (const later of standing(taken)) { const less = Math.min(credit, later.cash.usd); later.lowered += less; later.cash.usd -= less; own(cash, (r) => r.kind === 'refund').usd += less; own(takings, (r) => r.what === 'refund').usd += less }
        const paidOut = cash.find((r) => r.sale === back.sale && r.kind === 'refund' && r.by === back.name)
        cash.splice(cash.indexOf(paidOut), 1)
        return
      }
      if (open === back.shift || !choose.returnCancelledLater) box('refund', back.cash.usd, back.cash.khr, { sale: back.sale }) // owner-answers-27-oct item 10: in the drawer of today, not of the old day
    },
    expense(a) { expenses.push({ name: a.name, day: a.day, at: now, usd: u4(a.usd ?? 0), khr: a.khr ?? 0 }); box('expense', -u4(a.usd ?? 0), -(a.khr ?? 0)) },
    stockIn(a) { return { moves: a.lines.map((line) => { note('received', line.product, line.units); return { parcel: parcel(line.product, line.date, u4(line.cost), line.place, line.units), place: line.place, units: line.units } }) } },
    add(a) { return WRITE.stockIn({ lines: [a] }) },
    // owner-answers-5-oct: a delivery that was written down wrong is put right; fewer units are no loss.
    correctDelivery(a) {
      const was = done.get(a.of).lines[a.line - 1], old = done.get(a.of).moves[a.line - 1]
      if (old.parcel.units[old.place] < was.units) throw new Error(`${a.name}: some of these units have left`)
      note('received', was.product, a.units - was.units)
      return { moves: [...shift([{ parcel: old.parcel, place: old.place, units: -was.units }]), { parcel: parcel(was.product, a.date, u4(a.cost), old.place, a.units), place: old.place, units: a.units }] }
    },
    remove(a) {
      const moves = take(a.product, a.place, a.units, a.date)
      if (a.kept) shelf.set(a.product, (shelf.get(a.product) ?? 0) + a.units) // broken-damaged-child-row-rule: kept as broken is not a loss
      else loss(a, a.product, a.place, moves, a.why, a.name)
      note(a.why, a.product, -a.units)
      return { moves }
    },
    set(a) {
      const have = sum(held(a.product, a.place, a.date), (p) => p.units[a.place])
      if (a.to < have) { const moves = take(a.product, a.place, have - a.to, a.date); loss(a, a.product, a.place, moves, a.why, a.name); note(a.why, a.product, a.to - have); return { moves } }
      const into = held(a.product, a.place, a.date).at(-1); note('Count', a.product, a.to - have)
      return { moves: shift([{ parcel: into, place: a.place, units: a.to - have }]) }
    },
    move(a) {
      const out = take(a.product, a.from, a.units, a.date, a.cost)
      return { moves: [...out, ...shift(out.map((m) => ({ parcel: m.parcel, place: a.to, units: -m.units })))] }
    },
    count(a) { return { counted: a } },
    // A count changes the stock when it is approved, by the difference between what was counted and what was seen.
    approveCount(a) {
      const { counted } = done.get(a.count), moves = []
      for (const line of counted.lines) for (const [date, [seen, found]] of Object.entries(line.dates)) {
        if (found < seen) { const out = take(line.product, counted.place, seen - found, date); moves.push(...out); loss(a, line.product, counted.place, out, a.why[line.product], a.name ?? a.count); note(a.why[line.product], line.product, found - seen) }
        if (found > seen) { moves.push(...shift([{ parcel: held(line.product, counted.place, date).at(-1), place: counted.place, units: found - seen }])); note('Count', line.product, found - seen) }
      }
      return { moves }
    },
    /** owner-answers-5-oct and 16-nov: one product stays, with the higher price; its goods keep their received dates, and goods of one date become one parcel at the average cost of their units. */
    merge(a) {
      const keep = products.get(a.keep), gone = products.get(a.gone), units = sum(parcels.filter((x) => x.product === a.gone), (x) => x.units.Shop + x.units.Warehouse)
      note('merged', a.keep, units); note('merged', a.gone, -units)
      const undo = { keep: { ...keep }, gone: { ...gone }, parcels: parcels.map((p) => [p, { ...p, units: { ...p.units } }]), shelf: new Map(shelf) }
      gone.live = false
      keep.price = Math.max(keep.price, gone.price); keep.wholesale = Math.max(keep.wholesale, gone.wholesale) // 0 is no wholesale price
      for (const p of parcels.filter((x) => x.product === a.gone)) {
        const same = parcels.find((x) => x.product === a.keep && x.date === p.date)
        if (!same) { p.product = a.keep; continue }
        const [n, m] = [same, p].map((x) => x.units.Shop + x.units.Warehouse)
        if (n + m) same.cost = choose.averageRounds === 'up' ? Math.ceil((n * same.cost + m * p.cost) / (n + m) - 1e-9) : nearest(n * same.cost + m * p.cost, n + m)
        for (const place of ['Shop', 'Warehouse']) { same.units[place] += p.units[place]; p.units[place] = 0 }
      }
      if (shelf.has(a.gone)) { shelf.set(a.keep, (shelf.get(a.keep) ?? 0) + shelf.get(a.gone)); shelf.delete(a.gone) }
      return { undo }
    },
    undo(a) {
      const was = done.get(a.of)
      if (was.act === 'cancelTogether') { for (const name of was.sales) restoreSale(saleOf(name)); return }
      if (was.undo) { // straight after the merge: both products and their goods as they were
        Object.assign(products.get(was.keep), was.undo.keep); Object.assign(products.get(was.gone), was.undo.gone)
        for (const [p, old] of was.undo.parcels) Object.assign(p, old, { units: old.units })
        shelf.clear(); for (const [id, n] of was.undo.shelf) shelf.set(id, n)
        return
      }
      if (was.act === 'addLines') { const { lines } = saleOf(was.sale); for (const line of lines.splice(was.from)) { note('returned', line.product, outOf(line)); giveBack(line, outOf(line)) } return }
      if (was.before) { was.after = remember(saleOf(was.sale)); recall(saleOf(was.sale), was.before); return }
      shift(was.moves, -1)
      if (was.kept) shelf.set(was.product, shelf.get(was.product) - was.units)
      was.lost = losses.filter((row) => row.name === a.of); for (const row of was.lost) losses.splice(losses.indexOf(row), 1)
      if (!was.act.startsWith('move')) for (const m of was.moves) note('undone', m.parcel.product, -m.units)
    },
    redo(a) { const was = done.get(a.of); shift(was.moves); losses.push(...was.lost); if (!was.act.startsWith('move')) for (const m of was.moves) note('undone', m.parcel.product, m.units) },
    takeBack(a) { WRITE.undo(a) }, // owner-answers-30-sep item 3: a change that is taken back leaves the reports as if it had not been made
  }
  function write(act) {
    if (act.refused) return
    const a = { ...act }
    doing = a.name ?? `${a.act} ${a.sale ?? ''}`.trim()
    if (a.at) now = a.at.length === 16 ? `${a.at}:00` : a.at
    const kept = WRITE[a.act](a) ?? {}
    for (const sale of sales.values()) followTotal(sale)
    if (a.name && !['openShift', 'closeShift'].includes(a.act)) done.set(a.name, { ...a, ...kept, kept: a.kept })
  }

  // ------------------------------------------------ the figures
  /** Every money figure of a period (`from`, `to`: Cambodia days, both included) or of a shift (its name). `only`: the part of one sale, return, loss or expense.
   *  `cashier`, `member` (null: nobody's), `way` (how it was paid) and `hour` pick sales. */
  function figures({ from = '0000', to = '9999', cashier, branch, shift: name, member, way, hour, only } = {}) {
    const span = name ? shifts.get(name) : null, asked = (row) => !only || row.name === only
    const within = (at) => (span ? at >= span.from && (!span.to || at <= span.to) : dayOf(at) >= from && dayOf(at) <= to)
    const here = branch !== 'Warehouse' // canonical-branch-model: only the Shop sells
    // canonical-revenue-definition: a sale belongs to the day it was made; its refunds follow it to that day; a cancelled sale is in nothing; a sale that is not paid counts.
    const wanted = here ? [...sales.values()].filter((sale) => asked(sale) && within(sale.at) && (!cashier || sale.cashier === cashier) && (member === undefined || sale.member === member) && (!way || wayOf(sale) === way) && (!hour || sale.at.slice(11, 13) === hour)) : []
    const mine = wanted.filter((sale) => !sale.cancelled)
    const of = (what) => sum(mine, what)
    const f = { sales: mine.length, notPaidSales: mine.filter((sale) => sale.notPaid).length }
    f.listed = of((sale) => sum(inSale(sale), (line) => line.listed)) // before any discount
    f.promotions = of((sale) => sum(inSale(sale), (line) => line.promoted)); f.lineDiscounts = of((sale) => sum(inSale(sale), (line) => line.off))
    f.itemDiscounts = f.promotions + f.lineDiscounts
    f.beforeDiscounts = f.listed // what the goods would have brought at their prices
    f.discounts = f.itemDiscounts + of((sale) => sale.discount + sale.pointsOff)
    f.goods = of(goodsOf) // at the prices on the lines
    if (choose.grossAfterLines) f.beforeDiscounts = f.goods
    f.saleDiscounts = of((sale) => sale.discount); f.pointsDiscounts = of((sale) => sale.pointsOff)
    f.tax = of((sale) => sale.tax - (choose.taxShown === 'left' ? backWorth(sale).tax : 0)) // tax is owed onward and never revenue; the tax of goods that came back went back with them
    f.charged = of((sale) => totals(sale).payable)
    f.delivery = of((sale) => totals(sale).fee); f.courier = of((sale) => sale.delivery?.courier ?? 0) // shop-paid-delivery-cancels-out: only the courier cost is a cost
    f.shopPaidDelivery = of((sale) => (sale.delivery?.paidBy === 'shop' ? sale.delivery.fee : 0))
    const net = (sale) => (choose.centsOfRounding === 'in' ? totals(sale).payable - sale.tax - totals(sale).fee : goodsOf(sale) - sale.discount - sale.pointsOff)
    const less = (sale) => backWorth(sale).exact || refunded(sale) - sum(standing(sale), (back) => back.tax) // 13 Oct 2026: a report takes the exact refund off, only what is paid out is rounded
    f.netSales = of(net); f.refunds = of(less); f.refundsWithTax = of(refunded)
    const revenue = (sale) => net(sale) - less(sale)
    f.revenue = of(revenue); f.notPaidRevenue = sum(mine.filter((sale) => sale.notPaid), revenue)
    // Goods that came back to the shelf take their cost back; broken goods and goods that did not come back leave it in the profit, once.
    const cost = (sale) => sum(inSale(sale), (line) => line.cost * (line.units - sum(standing(sale), (back) => sum(back.lines.filter((row) => row.line === line && row.to === 'shelf'), (row) => row.units))))
    f.cost = of(cost); f.grossProfit = f.revenue - f.cost
    f.notPaidCost = sum(mine.filter((sale) => sale.notPaid), cost)
    const unpaid = mine.filter((sale) => sale.notPaid)
    f.notPaidGoods = sum(unpaid, goodsOf); f.notPaidDelivery = sum(unpaid, (sale) => totals(sale).fee); f.notPaidCourier = sum(unpaid, (sale) => sale.delivery?.courier ?? 0)
    f.notPaidItemDiscounts = sum(unpaid, (sale) => sum(inSale(sale), (line) => line.promoted + line.off))
    f.notPaidProfit = f.notPaidRevenue - f.notPaidCost + f.notPaidDelivery - f.notPaidCourier
    // 20 Oct 2026: on a page in cents, profit without the unpaid sales and their part add up to the profit.
    f.notPaidProfitInCents = toCents(f.revenue - f.cost + f.delivery - f.courier) - toCents(f.revenue - f.cost + f.delivery - f.courier - f.notPaidProfit)
    f.returnedCost = sum(mine, (sale) => sum(inSale(sale), (line) => line.cost * line.units)) - f.cost
    f.cancelled = wanted.length - mine.length
    f.shiftSales = choose.shiftSales === 'with' ? wanted.length : mine.length
    f.deliveries = mine.filter((sale) => sale.delivery).length
    f.profit = f.grossProfit + f.delivery - f.courier
    const lost = losses.filter((row) => asked(row) && within(row.at) && (!branch || row.place === branch) && (!span || choose.shiftLosses === 'every branch' || row.place === 'Shop') && !cashier)
    for (const why of ['Broken', 'Lost']) { f[why.toLowerCase()] = sum(lost.filter((row) => row.why === why), (row) => row.usd); f[`${why.toLowerCase()}Units`] = sum(lost.filter((row) => row.why === why), (row) => row.units) }
    f.losses = f.broken + f.lost; f.lossUnits = f.brokenUnits + f.lostUnits
    f.revenueAfterLosses = f.revenue - f.losses; f.profitAfterLosses = f.profit - f.losses // stock-removal-losses item 2: both views beside each other
    // An expense belongs to the day written on it; in a shift it is the money that left the drawer then. Dollars and riel are never mixed (money-exchange-rates-and-rounding).
    const spent = here && !cashier ? expenses.filter((row) => asked(row) && (span ? within(row.at) : row.day >= from && row.day <= to)) : []
    f.expenses = { count: spent.length, usd: sum(spent, (row) => row.usd), khr: sum(spent, (row) => row.khr) }
    f.owed = of(owed); f.tooMuch = of(tooMuch)
    f.owedBy = Object.fromEntries([MEMBER_ONE, MEMBER_TWO].map((member) => [member, sum(mine.filter((sale) => sale.member === member), owed)]))
    // What the sales of the period brought in: paid less change and less money given back, in dollars at the rate of each sale.
    const kept = (sale) => Math.min(covering(sale), totals(sale).payable) - sum(standing(sale), (back) => back.usd - back.lowered)
    f.collected = Math.round(of(kept))
    // The money itself on the day it changed hands, dollars and riel apart (owner-answers-27-oct item 16); the money of a cancelled sale was handed back.
    f.received = {}
    for (const row of takings) if (here && asked(row.sale) && !row.sale.cancelled && !row.back?.cancelled && (choose.laterMoney ? mine.includes(row.sale) : within(row.at)) && (!cashier || row.sale.cashier === cashier)) { const r = (f.received[row.what] ??= { usd: 0, khr: 0 }); r.usd += row.usd; r.khr += row.khr }
    if (choose.collectedDay === 'paid') f.collected = Math.round(sum(takings.filter((row) => here && asked(row.sale) && !row.sale.cancelled && !row.back?.cancelled && within(row.at) && (!cashier || row.sale.cashier === cashier)), (row) => row.usd + (row.khr * 1e4) / row.sale.rate))
    f.byMethod = {}
    for (const sale of mine) for (const [method, share] of methodShares(sale)) { const m = (f.byMethod[method] ??= { sales: 0, revenue: 0, collected: 0 }); m.sales += 1; m.collected += Math.round(kept(sale) * share); m.revenue += Math.round(revenue(sale) * share) }
    f.byWay = {}
    for (const sale of mine) { const w = (f.byWay[wayOf(sale)] ??= { sales: 0, revenue: 0, collected: 0, charged: 0 }); w.sales += 1; w.revenue += revenue(sale); w.collected += Math.round(kept(sale)); w.charged += totals(sale).payable }
    // Returns belong to the day the goods came back.
    const gone = here ? [...backs.values()].filter((back) => asked(back) && !back.cancelled && within(back.at) && (choose.returnsOfCancelled === 'counted' || !back.sale.cancelled)) : []
    f.returns = { count: gone.length, usd: sum(gone, (back) => back.usd), lowered: sum(gone, (back) => back.lowered), cashUsd: sum(gone, (back) => back.cash.usd), cashKhr: sum(gone, (back) => back.cash.khr), units: sum(gone, (back) => sum(back.lines, (row) => row.units)) }
    f.units = {}
    for (const row of flow) if (within(row.at)) { const p = (f.units[row.product] ??= { in: 0, out: 0 }); if (row.units > 0) p.in += row.units; else p.out -= row.units }
    f.byProduct = {}
    for (const sale of mine) for (const line of inSale(sale)) {
      const p = (f.byProduct[line.product] ??= { sales: 0, sold: 0, back: 0, goods: 0, cost: 0 }), off = choose.productsAfterReturns === 'yes'
      const shelved = sum(standing(sale), (back) => sum(back.lines.filter((row) => row.line === line && row.to === 'shelf'), (row) => row.units))
      p.sales += 1; p.sold += line.units; p.back += line.returned ?? 0
      p.goods += off ? nearest(line.total * (line.units - (line.returned ?? 0)), line.units) : line.total
      p.cost += line.cost * (line.units - (off ? shelved : 0))
    }
    return f
  }
  // The way a sale was paid, as its methods in the order they were given ('Cash + ABA'); a sale nobody paid for has none.
  const wayOf = (sale) => [...new Set(sale.paid.map((row) => row[0]))].join(' + ') || 'unknown'
  const methodShares = (sale) => { const total = inUsd(sale.paid, sale.rate), by = new Map(); if (!sale.paid.length) return []; for (const row of sale.paid) by.set(row[0], (by.get(row[0]) ?? 0) + inUsd([row], sale.rate) / total); return [...by] }

  /** Units of a product, per received date, in a branch or in both. */
  function stock({ product, branch } = {}) {
    const out = {}
    for (const p of parcels) if (p.product === product) { const n = branch ? p.units[branch] : p.units.Shop + p.units.Warehouse; if (n) out[p.date] = (out[p.date] ?? 0) + n }
    return out
  }
  const stockValue = ({ branch } = {}) => {
    const on = (p) => (branch ? p.units[branch] : p.units.Shop + p.units.Warehouse)
    const average = (product) => sum(parcels.filter((p) => p.product === product), on) * costNow(product)
    return { units: sum(parcels, on), cost: choose.stockValue === 'dates' ? sum(parcels, (p) => on(p) * p.cost) : sum([...new Set(parcels.map((p) => p.product))], average), selling: sum(parcels, (p) => on(p) * products.get(p.product).price) }
  }
  /** What makes up a drawer: the act, dollars and riel. */
  const drawerRows = (name) => cash.filter((row) => row.shift === name).map((row) => ({ act: row.by, kind: row.kind, usd: row.usd, khr: row.khr }))
  /** Points: one for each dollar the member paid and kept, on sales that are Completed; used points go off; a cancelled sale gives back both. */
  function points(member) {
    let earned = 0, used = 0
    for (const sale of sales.values()) if (sale.member === member && !sale.cancelled) {
      used += sale.points
      if (!sale.notPaid) earned += (totals(sale).payable - refunded(sale) - (choose.pointsOn === 'goods' ? sale.tax - sum(standing(sale), (b) => b.tax) + totals(sale).fee : 0)) / 1e4
    }
    return { earned, used, balance: earned - used }
  }
  return { write, figures, stock, stockValue, points, drawer: drawerOf, drawerRows, costNow, totals: (name) => totals(sales.get(name)), sales, backs, shifts, losses, products, shelf, owed: (name) => owed(sales.get(name)), tooMuch: (name) => tooMuch(sales.get(name)), backWorth: (name) => backWorth(sales.get(name)), choose, parcels, rate: () => ({ rate, changeRate }) }
}
/** What a promotion takes off a line of its product: a part of the price or an amount, for each unit, for the line, or for one unit of every full group ("buy 2, get the next for less"). */
const partOf = (amount, percent) => nearest(amount * percent * 100, 10000)
const PROMOTED = {
  percent_off: (rule, line) => partOf(line.listed, rule.percent),
  fixed_off: (rule, line) => rule.usd * line.units,
  quantity_save: (rule, line) => (line.units >= rule.units ? rule.usd : 0),
  quantity_percent: (rule, line) => (line.units >= rule.units ? partOf(line.listed, rule.percent) : 0),
  spend_save: (rule, line) => (line.listed >= u4(rule.spend) ? rule.usd : 0),
  next_item: (rule, line) => { const groups = Math.floor(line.units / (rule.units + 1)); return rule.percent ? groups * partOf(line.listed / line.units, rule.percent) : groups * rule.usd },
}
/** The books of a whole diary. */
function books(acts = ACTS, choices) { const own = openBooks(choices); for (const a of acts) own.write(a); return own }

module.exports = { OPEN, READINGS, ACTS, beginBooks, perform, openBooks, books, PLACE }
