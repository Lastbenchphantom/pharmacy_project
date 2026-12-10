import { useEffect, useMemo, useState } from 'react'
import { getSalesReport } from '../api'

const KEY = 'apollo-admin-token'
const money = (n) => `৳${Number(n || 0).toFixed(2)}`
const dateText = (date) => date.toISOString().slice(0, 10)
const today = dateText(new Date())
const thirtyDaysAgo = (() => { const d = new Date(); d.setUTCDate(d.getUTCDate() - 29); return dateText(d) })()

export default function ReportsPage() {
  const [token] = useState(() => localStorage.getItem(KEY))
  const [from, setFrom] = useState(thirtyDaysAgo)
  const [to, setTo] = useState(today)
  const [report, setReport] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const load = async (event) => {
    event?.preventDefault()
    if (from > to) return setError('The start date must be on or before the end date.')
    setLoading(true); setError('')
    try { setReport(await getSalesReport(token, { from, to })) }
    catch (e) { setError(e.message) } finally { setLoading(false) }
  }

  useEffect(() => {
    if (!token) return undefined
    let live = true
    getSalesReport(token, { from, to })
      .then((data) => { if (live) setReport(data) })
      .catch((e) => { if (live) setError(e.message) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [token])

  const maxDailyRevenue = useMemo(() => Math.max(1, ...(report?.daily || []).map((x) => Number(x.revenue || 0))), [report])

  if (!token) return <main className="grid min-h-screen place-items-center"><a href="/admin">Admin sign in required — sign in</a></main>

  const summary = report?.summary || {}
  return <main className="min-h-screen bg-[#f4f9fc] p-5 text-[#172b3d] dark:bg-[#101d2b] dark:text-white">
    <div className="mx-auto max-w-7xl">
      <header className="flex flex-wrap items-center justify-between gap-4"><div><a href="/admin" className="font-bold text-[#2f80c0]">← Admin</a><h1 className="mt-2 text-4xl font-extrabold">Sales reports</h1><p className="text-sm text-[#607487]">Revenue, daily sales, payment methods and best-selling medicines.</p></div><a href="/admin/sales" className="rounded-xl border bg-white px-4 py-2 dark:bg-slate-800">Open POS</a></header>
      <form onSubmit={load} className="mt-6 flex flex-wrap items-end gap-3 rounded-2xl bg-white p-4 shadow-sm dark:bg-[#172b3d]"><label className="text-xs font-bold">From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="mt-1 block rounded-lg border p-2 text-slate-900" /></label><label className="text-xs font-bold">To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="mt-1 block rounded-lg border p-2 text-slate-900" /></label><button disabled={loading} className="rounded-lg bg-blue-600 px-5 py-2.5 font-bold text-white disabled:opacity-50">{loading ? 'Loading…' : 'Apply range'}</button></form>
      {error && <p className="mt-4 rounded-xl bg-red-50 p-3 text-red-700">{error}</p>}
      {report && <>
        <div className="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <article className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><p className="text-xs font-bold uppercase text-[#607487]">Revenue</p><p className="mt-2 text-3xl font-extrabold">{money(summary.revenue)}</p></article>
          <article className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><p className="text-xs font-bold uppercase text-[#607487]">Completed sales</p><p className="mt-2 text-3xl font-extrabold">{summary.salesCount || 0}</p></article>
          <article className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><p className="text-xs font-bold uppercase text-[#607487]">Average sale</p><p className="mt-2 text-3xl font-extrabold">{money(summary.averageSale)}</p></article>
          <article className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><p className="text-xs font-bold uppercase text-[#607487]">Discounts given</p><p className="mt-2 text-3xl font-extrabold">{money(summary.discounts)}</p></article>
        </div>
        <div className="mt-6 grid gap-5 lg:grid-cols-[1.2fr_.8fr]">
          <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Daily revenue</h2><div className="mt-4 space-y-3">{(report.daily || []).map((day) => <div key={day.date} className="grid grid-cols-[90px_1fr_100px] items-center gap-3 text-sm"><span className="text-slate-500">{day.date}</span><div className="h-3 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700"><div className="h-full rounded-full bg-[#2f80c0]" style={{ width: `${Math.max(2, Number(day.revenue || 0) / maxDailyRevenue * 100)}%` }} /></div><b className="text-right">{money(day.revenue)}</b></div>)}{!report.daily?.length && <p className="text-sm text-slate-500">No sales in this date range.</p>}</div></section>
          <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Payment methods</h2><div className="mt-4 space-y-3">{(report.payments || []).map((p) => <div key={p.paymentMethod} className="flex items-center justify-between gap-3 border-b pb-3 dark:border-slate-700"><div><b>{String(p.paymentMethod).replaceAll('_', ' ')}</b><p className="text-xs text-slate-500">{p.salesCount} sale(s)</p></div><strong>{money(p.revenue)}</strong></div>)}{!report.payments?.length && <p className="text-sm text-slate-500">No payment records.</p>}</div></section>
        </div>
        <section className="mt-6 rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Top-selling medicines</h2><div className="mt-4 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr className="border-b text-xs uppercase text-slate-500"><th className="p-2">Medicine</th><th className="p-2 text-right">Units sold</th><th className="p-2 text-right">Revenue</th></tr></thead><tbody>{(report.topMedicines || []).map((item) => <tr key={item.medicineId} className="border-b dark:border-slate-700"><td className="p-2">{item.medicineName}</td><td className="p-2 text-right">{item.quantitySold}</td><td className="p-2 text-right font-bold">{money(item.revenue)}</td></tr>)}{!report.topMedicines?.length && <tr><td colSpan="3" className="p-3 text-slate-500">No product sales in this date range.</td></tr>}</tbody></table></div></section>
      </>}
    </div>
  </main>
}
