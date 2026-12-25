'use strict'

;(function (root) {
  const RATE = 4000
  const METHODS = ['cash', 'card', 'khqr']
  const RANGES = ['alltime', 'today', 'yesterday', 'week', 'month30', 'thisweek', 'month', 'thisyear', 'lastmonth']

  const pad = (n) => String(n).padStart(2, '0')
  const group = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const usd = (c) => { const v = (Math.abs(c) / 100).toFixed(2).split('.'); return (c < 0 ? '-$' : '$') + group(v[0]) + '.' + v[1] }
  const riel = (c) => group(Math.round(Math.abs(c) * RATE / 100)) + '.00\u17DB'
  const toCents = (v) => {
    const n = Number(String(v == null ? '' : v).replace(',', '.').trim())
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0
  }

  const ymdOf = (date) => ({ y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() })
  const addDays = (ymd, n) => ymdOf(new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d) + n * 86400000))
  const phnomPenh = (ms) => new Date(ms + 7 * 3600 * 1000)
  const fmtDate = (ymd) => pad(ymd.d) + '/' + pad(ymd.m) + '/' + ymd.y
  const stamp = (ymd, time) => ymd.y + pad(ymd.m) + pad(ymd.d) + '-' + time.replace(/:/g, '')

  const priceOf = (products, pid) => cents(products.find((p) => p.id === pid).price)
  const cents = (v) => Math.round(v * 100)

  const payableAfterPct = (gross, pctValue) => {
    const hundredths = Math.round(Math.min(Math.max(Number(String(pctValue).replace(',', '.')) || 0, 0), 100) * 100)
    return Math.floor((gross * (10000 - hundredths) + 5000) / 10000)
  }

  const discountCents = (gross, disc) => {
    if (!disc || !disc.value) return 0
    const v = toCents(disc.value)
    const raw = disc.type === 'pct' ? gross - payableAfterPct(gross, disc.value) : v
    return Math.max(0, Math.min(gross, raw))
  }

  const unitOf = (l, products) => (l.price != null ? l.price : priceOf(products, l.pid))
  const saleUnit = (l, products) => (l[3] != null ? l[3] : priceOf(products, l[0]))
  const lineDiscBad = (unit, ld) => {
    if (!ld || !ld.value) return false
    const raw = Number(String(ld.value).replace(',', '.'))
    if (!Number.isFinite(raw) || raw <= 0) return false
    return ld.type === 'pct' ? raw > 100 : Math.round(raw * 100) > unit
  }
  const lineOffCents = (l, products) => {
    if (!(l.ld && l.ld.value)) return 0
    const unit = unitOf(l, products)
    if (lineDiscBad(unit, l.ld)) return 0
    return l.qty * Math.min(unit, discountCents(unit, l.ld))
  }

  const offParts = (gross, disc) => {
    const manual = Math.min(gross, discountCents(gross, disc))
    const mem = Math.max(0, (disc && disc.mem) || 0)
    return { manual, mem }
  }
  const POINTS_PER_USD = 1

  const cartTotals = (lines, disc, products) => {
    const gross = lines.reduce((s, l) => s + l.qty * unitOf(l, products) - lineOffCents(l, products), 0)
    const p = offParts(gross, disc)
    const off = p.manual + p.mem
    const fee = Math.max(0, (disc && disc.fee) || 0)
    return { gross, off, mem: p.mem, fee, total: Math.max(0, gross - off) + fee, qty: lines.reduce((s, l) => s + l.qty, 0) }
  }

  const saleTotals = (sale, products) => {
    const gross = sale.lines.reduce((s, l) => s + l[1] * saleUnit(l, products) - (l[2] || 0), 0)
    const p = offParts(gross, sale.disc)
    const off = p.manual + p.mem
    const fee = Math.max(0, sale.fee || 0)
    return { gross, off, mem: p.mem, fee, total: Math.max(0, gross - off) + fee }
  }

  const DAY_FROM = 8 * 3600
  const DAY_TO = 20 * 3600

  const spread = (data, nowSec) => {
    const first = data.sales.filter((s) => s.ago === 0)
    const mins = first.map((s) => Number(s.time.slice(0, 2)) * 60 + Number(s.time.slice(3, 5)))
    const lo = Math.min.apply(null, mins)
    const hi = Math.max.apply(null, mins)
    const fmt = (at) => pad(Math.floor(at / 3600)) + ':' + pad(Math.floor(at % 3600 / 60)) + ':' + pad(at % 60)
    const keep = nowSec >= hi * 60 + 59
    const from = Math.max(DAY_FROM, Math.min(lo * 60, nowSec - 1800))
    const to = Math.min(DAY_TO, nowSec - 30)
    return (s) => {
      const m = Number(s.time.slice(0, 2)) * 60 + Number(s.time.slice(3, 5))
      if (keep) return fmt(m * 60 + 11 + ((m * 7) % 40))
      return fmt(from + Math.floor((m - lo) / Math.max(1, hi - lo) * (to - from)))
    }
  }

  const shopDay = (ms) => {
    const d = phnomPenh(ms)
    const sec = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds()
    if (sec < DAY_FROM + 1800) return { today: ymdOf(phnomPenh(ms - 86400000)), sec: DAY_TO }
    return { today: ymdOf(d), sec }
  }

  const buildSales = (data, today, nowSec) => {
    const live = nowSec != null
    const place = live ? spread(data, Math.max(DAY_FROM + 1800, nowSec)) : null
    return data.sales.map((s, i) => {
      const moved = live && s.ago === 0
      const ymd = addDays(today, -s.ago)
      const time = moved ? place(s) : s.time + ':' + pad(7 + ((i * 11) % 50))
      const totals = saleTotals({ lines: s.lines, disc: s.disc, fee: s.fee }, data.products)
      return Object.assign({}, s, { ymd, time, receipt: stamp(ymd, time), gross: totals.gross, off: totals.off, mem: totals.mem, fee: totals.fee, total: totals.total, own: false })
    })
  }

  const tenderCents = (pay, total) => {
    const usd = pay.usd == null ? total : toCents(pay.usd)
    return usd + Math.round(Number(pay.khr || 0) * 100 / RATE)
  }

  const tenderOf = (pays, total) => {
    let usd = 0
    let khr = 0
    pays.forEach((p, i) => { usd += p.usd == null ? (i === 0 ? total : 0) : toCents(p.usd); khr += Number(p.khr || 0) })
    const paid = usd + Math.round(khr * 100 / RATE)
    const bad = pays.some((p) => p.method === 'cash' && !rielCashValid(p.khr))
    const short = total - paid
    const covers = !bad && (short <= 0 || (khr > 0 && short * RATE / 100 < 100))
    const chg = covers && paid > total ? paid - total : 0
    const chgKhr = Math.round(chg * RATE / 100)
    return { usd, khr, paid, bad, short: Math.max(0, short), covers, chg, chgKhr, cashChgKhr: Math.floor(chgKhr / 100) * 100 }
  }
  const rielCashValid = (khr) => khr === '' || khr == null || (/^\d+$/.test(String(khr)) && Number(khr) % 100 === 0)
  const exactRielTender = (total, isCash) => {
    const khr = Math.round(total * RATE / 100)
    if (!isCash) return khr
    return Math.floor(khr / 100) * 100 || Math.ceil(khr / 100) * 100
  }
  const tenderCovers = (pay, total) => {
    if (pay.method === 'cash' && !rielCashValid(pay.khr)) return false
    const short = total - tenderCents(pay, total)
    if (short <= 0) return true
    return Number(pay.khr || 0) > 0 && short * RATE / 100 < 100
  }

  const discountTooBig =(gross, disc) => {
    if (!disc || !disc.value) return false
    const raw = Number(String(disc.value).replace(',', '.'))
    if (!Number.isFinite(raw) || raw <= 0) return false
    return disc.type === 'pct' ? false : Math.round(raw * 100) > gross
  }

  const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate()
  const rangeOf = (range, today, maxAgo) => {
    if (range === 'alltime') return [0, maxAgo || 0]
    if (range === 'today') return [0, 0]
    if (range === 'yesterday') return [1, 1]
    if (range === 'week') return [0, 6]
    if (range === 'month30') return [0, 29]
    if (range === 'thisweek') return [0, (new Date(Date.UTC(today.y, today.m - 1, today.d)).getUTCDay() + 6) % 7]
    if (range === 'thisyear') return [0, Math.round((Date.UTC(today.y, today.m - 1, today.d) - Date.UTC(today.y, 0, 1)) / 86400000)]
    if (range === 'lastmonth') {
      const py = today.m === 1 ? today.y - 1 : today.y
      const pm = today.m === 1 ? 12 : today.m - 1
      return [today.d, today.d + daysIn(py, pm) - 1]
    }
    return [0, today.d - 1]
  }

  const hourOf = (time) => Number(time.slice(0, 2))

  const methodsOf = (s) => (s.methods && s.methods.length ? s.methods : [s.method])
  const paidOf = (s) => {
    if (!s.pay) return s.status === 'notpaid' ? 0 : s.total
    return Math.min(s.total, (s.pay.usd || 0) + Math.round(Number(s.pay.khr || 0) * 100 / RATE))
  }
  const saleMoney = (s) => {
    const item = s.lines.reduce((t, l) => t + (l[2] || 0), 0)
    const mem = Math.min(s.mem || 0, s.off)
    const store = s.off - mem
    const fee = s.fee || 0
    const net = Math.max(0, s.gross - s.off)
    return { item, mem, store, fee, net, floor: net - (s.gross - s.off), collected: s.status === 'notpaid' ? paidOf(s) : s.total }
  }

  const report = (sales, range, today, costs) => {
    const maxAgo = sales.reduce((t, s) => Math.max(t, s.ago), 0)
    const [from, to] = rangeOf(range, today, maxAgo)
    const rows = sales.filter((s) => s.ago >= from && s.ago <= to)
      .sort((a, b) => (a.ago - b.ago) || (a.time < b.time ? 1 : -1))
    const sum = (f) => rows.reduce((t, s) => t + f(s), 0)
    const itemDisc = sum((s) => saleMoney(s).item)
    const totalSales = sum((s) => s.gross) + itemDisc
    const store = sum((s) => saleMoney(s).store)
    const memberDisc = sum((s) => saleMoney(s).mem)
    const floor = sum((s) => saleMoney(s).floor)
    const net = totalSales - itemDisc - store - memberDisc + floor
    const unpaid = sum((s) => (s.status === 'notpaid' ? saleMoney(s).net : 0))
    const collected = sum((s) => saleMoney(s).collected)
    const owed = sum((s) => (s.status === 'notpaid' ? Math.max(0, s.total - paidOf(s)) : 0))
    const keyOf = (s) => (s.status === 'notpaid' && paidOf(s) === 0 ? 'notpaid' : methodsOf(s).join('+'))
    const methods = METHODS.map((m) => ({ key: m, parts: [m] }))
    rows.forEach((s) => { const k = keyOf(s); if (!methods.some((m) => m.key === k)) methods.push({ key: k, parts: k.split('+') }) })
    if (!methods.some((m) => m.key === 'notpaid')) methods.push({ key: 'notpaid', parts: [] })
    methods.forEach((m) => {
      const mine = rows.filter((s) => keyOf(s) === m.key)
      m.count = mine.length
      m.cents = mine.reduce((t, s) => t + saleMoney(s).net, 0)
      m.collected = mine.reduce((t, s) => t + saleMoney(s).collected, 0)
    })
    const cogs = costs ? sum((s) => s.lines.reduce((t, l) => t + l[1] * (costs[l[0]] || 0), 0)) : 0
    const single = from === to
    const byMonth = to - from > 92
    const slots = []
    const monthKey = (ymd) => ymd.y * 12 + ymd.m
    if (byMonth) {
      for (let k = monthKey(addDays(today, -to)); k <= monthKey(addDays(today, -from)); k += 1) slots.push({ label: pad(((k - 1) % 12) + 1), cents: 0, month: k })
    } else if (single) for (let h = 8; h <= 20; h += 1) slots.push({ label: pad(h), cents: 0, hour: h })
    else for (let a = to; a >= from; a -= 1) slots.push({ label: String(addDays(today, -a).d), cents: 0, ago: a })
    rows.forEach((s) => {
      const slot = byMonth ? slots.find((x) => x.month === monthKey(s.ymd)) : single ? slots.find((x) => x.hour === Math.min(20, Math.max(8, hourOf(s.time)))) : slots.find((x) => x.ago === s.ago)
      if (slot) slot.cents += saleMoney(s).net
    })
    return {
      range, from, to, count: rows.length, rows,
      totalSales, itemDisc, storeDisc: store, memberDisc, floor, net, refunds: 0,
      revenue: net, collected, unpaid, owed, methods, series: slots,
      cogs, deliv: sum((s) => s.fee || 0), profit: net - cogs + sum((s) => s.fee || 0),
      fromDate: addDays(today, -to), toDate: addDays(today, -from)
    }
  }

  const stockNow = (product, sales) => product.stock - sales.filter((s) => s.own).reduce((t, s) => t + s.lines.filter((l) => l[0] === product.id).reduce((q, l) => q + l[1], 0), 0)

  const receiptNo = (now, taken) => {
    const d = phnomPenh(now)
    const base = d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + '-' + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds())
    let no = base
    let n = 1
    while (taken.indexOf(no) !== -1) { n += 1; no = base + '-' + n }
    return no
  }

  const pointsBreakdown = (points) => ({ earned: points, redeemed: 0, rewarded: 0, deducted: 0 })
  const pointsBalance = (p) => Math.max(0, Math.round((p.earned - p.deducted - p.redeemed + p.rewarded) * 100) / 100)
  const pts = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })
  const redeemUnits = (points, want) => Math.max(0, Math.min(Math.floor(Number(want) || 0), Math.floor(points / 100)))
  const pointsAfterSale = (points, units, totalCents, earns) => Math.max(0, Math.round((points - units * 100 + (earns ? totalCents / 100 * POINTS_PER_USD : 0)) * 100) / 100)
  const khrToUsd = (khr) => { const n = Number(khr) || 0; return n ? (n / RATE).toFixed(4) : '' }
  const invoiceOf = (s) => {
    const paid = s.status === 'notpaid' ? paidOf(s) : s.total
    const owed = Math.max(0, s.total - paid)
    return { paid, owed, state: owed > 0 ? 'owed' : paid > s.total ? 'balance' : 'paid' }
  }
  const histNew = () => ({ undo: [], redo: [], seq: 0 })
  const histPush = (hs, e) => { hs.seq += 1; e.id = hs.seq; hs.undo.push(e); hs.redo = []; return e }
  const histMove = (from, to, id) => {
    const i = id == null ? from.length - 1 : from.findIndex((x) => x.id === id)
    if (i < 0) return null
    const e = from.splice(i, 1)[0]
    to.push(e)
    return e
  }
  const histUndo = (hs, id) => histMove(hs.undo, hs.redo, id)
  const histRedo = (hs, id) => histMove(hs.redo, hs.undo, id)
  // How many equal items show. w = widest item. always = the menu has entries of its own.
  const foldCount = (avail, w, gap, moreW, count, always) => {
    if (!count) return 0
    if (!always && count * w + (count - 1) * gap <= avail) return count
    return Math.max(1, Math.min(count, Math.floor((avail - moreW) / (w + gap))))
  }
  // Short texts are tried before anything folds, and a folded row keeps them when more choices then show.
  // The selection is not an input, so choosing never flickers.
  const foldMode = (room, full, short, gap, moreW, always) => {
    const count = full.length
    if (!count) return { short: false, n: 0 }
    const fits = (list) => count * Math.max(...list) + (count - 1) * gap + (always ? moreW + gap : 0) <= room
    if (fits(full)) return { short: false, n: count }
    if (short && fits(short)) return { short: true, n: count }
    const w = Math.max(...full)
    const n = foldCount(room, w, gap, moreW, count, always)
    if (short) {
      const more = foldCount(room, Math.max(...short), gap, moreW, count, always)
      if (more > n) return { short: true, n: more }
    }
    return { short: n === 1 && w > room - moreW - gap, n }
  }
  // Which ones show: the first n, but the selected one always shows, in the last place.
  const foldPick = (count, n, sel) => {
    const out = Array.from({ length: Math.min(n, count) }, (_, i) => i)
    if (sel >= out.length && sel < count) out[out.length - 1] = sel
    return out
  }
  const core = { foldCount, foldMode, foldPick, invoiceOf, histNew, histPush, histUndo, histRedo, redeemUnits, pointsAfterSale, methodsOf, paidOf, saleMoney, khrToUsd, lineDiscBad, unitOf, saleUnit, tenderOf, POINTS_PER_USD, lineOffCents, rielCashValid, exactRielTender, tenderCovers, payableAfterPct, pointsBreakdown, pointsBalance, pts, RATE, METHODS, RANGES, pad, group, usd, riel, toCents, cents, ymdOf, addDays, phnomPenh, fmtDate, stamp, priceOf, discountCents, discountTooBig, tenderCents, shopDay, cartTotals, saleTotals, buildSales, rangeOf, report, stockNow, receiptNo }
  if (typeof module !== 'undefined' && module.exports) module.exports = core
  else root.BOSCore = core
})(typeof window !== 'undefined' ? window : globalThis)
