import { useCallback, useEffect, useMemo, useState } from 'react'
import { createSale, getCustomers, getMedicines, getSales, getSale } from '../api'

const TOKEN_KEY = 'apollo-admin-token'
const money = (n) => `৳${Number(n || 0).toFixed(2)}`

export default function SalesPage() {
  const [token] = useState(() => localStorage.getItem(TOKEN_KEY))
  const [search, setSearch] = useState('')
  const [matches, setMatches] = useState([])
  const [cart, setCart] = useState([])
  const [sales, setSales] = useState([])
  const [customers, setCustomers] = useState([])
  const [invoice, setInvoice] = useState(null)
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [discount, setDiscount] = useState('0')
  const [tax, setTax] = useState('0')
  const [payment, setPayment] = useState('CASH')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const subtotal = useMemo(() => cart.reduce((sum, x) => sum + x.qty * x.price, 0), [cart])
  const d = Number(discount) || 0
  const t = Number(tax) || 0

  const refresh = useCallback(async () => {
    const [s, c] = await Promise.all([getSales(token, { limit: 20 }), getCustomers(token, { limit: 12 })])
    setSales(s.items || [])
    setCustomers(c.items || [])
  }, [token])

  useEffect(() => {
    if (!token) return undefined
    let live = true
    Promise.all([getSales(token, { limit: 20 }), getCustomers(token, { limit: 12 })])
      .then(([s, c]) => {
        if (!live) return
        setSales(s.items || [])
        setCustomers(c.items || [])
      })
      .catch((e) => { if (live) setError(e.message) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [token])

  const searchItems = async (e) => {
    e.preventDefault()
    if (search.trim().length < 2) return
    setBusy(true); setError('')
    try { setMatches(await getMedicines({ search: search.trim(), limit: 15 })) }
    catch (e2) { setError(e2.message) } finally { setBusy(false) }
  }

  const add = (m) => {
    const price = Number(m.singlePiecePrice ?? m.sellingPrice ?? 0)
    if (m.isActive === false || m.availableQty <= 0 || price <= 0) return setError('This medicine is inactive, out of stock, or has no selling price.')
    setCart((old) => {
      const found = old.find((x) => x.id === m.id)
      if (found) return old.map((x) => x.id === m.id ? { ...x, qty: Math.min(x.qty + 1, x.stock) } : x)
      return [...old, { id: m.id, name: m.brandName, stock: Number(m.availableQty), price, qty: 1 }]
    })
    setError('')
  }

  const checkout = async () => {
    if (!cart.length) return setError('Add at least one medicine.')
    if (phone.trim() && !name.trim()) return setError('Customer name is required with a phone number.')
    if (d < 0 || d > subtotal || t < 0 || !Number.isFinite(d + t)) return setError('Check discount and tax.')
    setBusy(true); setError('')
    try {
      const result = await createSale(token, { items: cart.map((x) => ({ medicineId: x.id, quantity: x.qty })), customerName: name, customerPhone: phone, customerEmail: email, discount: d, tax: t, paymentMethod: payment })
      setInvoice(result); setCart([]); setName(''); setPhone(''); setEmail(''); setDiscount('0'); setTax('0')
      await refresh()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  const openSale = async (id) => {
    try { setInvoice(await getSale(token, id)); setError('') } catch (e) { setError(e.message) }
  }

  if (!token) return <main className="grid min-h-screen place-items-center"><a href="/admin">Admin sign in required — sign in</a></main>

  return <main className="min-h-screen bg-[#f4f9fc] p-5 text-[#172b3d] dark:bg-[#101d2b] dark:text-white">
    <style>{'@media print { body * { visibility:hidden!important } #sale-invoice,#sale-invoice * { visibility:visible!important } #sale-invoice { position:absolute; inset:0; background:white!important; color:black!important } .no-print { display:none!important } }'}</style>
    <div className="mx-auto max-w-7xl">
      <header className="no-print flex flex-wrap items-center justify-between gap-4"><div><a href="/admin" className="font-bold text-[#2f80c0]">← Admin</a><h1 className="mt-2 text-4xl font-extrabold">Point of Sale</h1><p className="text-sm text-[#607487]">FEFO batch deduction, customer records and printable invoices.</p></div><a href="/admin/stock-history" className="rounded-xl border bg-white px-4 py-2 dark:bg-slate-800">Stock history</a></header>
      {error && <p className="no-print my-4 rounded-xl bg-red-50 p-3 text-red-700">{error}</p>}
      {invoice ? <section id="sale-invoice" className="mt-6 rounded-2xl bg-white p-6 text-slate-900">
        <div className="flex justify-between gap-3"><div><b className="text-blue-700">APOLLO PHARMACY</b><h2 className="mt-2 text-3xl font-bold">Sales invoice</h2><p>{invoice.invoiceNumber}</p></div><div className="no-print flex gap-2"><button onClick={() => window.print()} className="rounded-lg bg-blue-600 px-4 py-2 text-white">Print</button><button onClick={() => setInvoice(null)} className="rounded-lg border px-4 py-2">New sale</button></div></div>
        <p className="mt-5">Customer: {invoice.customerName} · {invoice.customerPhone || 'Walk-in'}</p><p>Date: {invoice.createdAt ? new Date(invoice.createdAt).toLocaleString() : '—'}</p>
        <table className="mt-5 w-full text-sm"><thead><tr className="border-b"><th className="py-2 text-left">Medicine</th><th>Batch</th><th>Qty</th><th>Price</th><th>Total</th></tr></thead><tbody>{(invoice.items || []).map((x) => <tr key={x.id} className="border-b"><td className="py-2">{x.medicineName}</td><td>{x.batchNumber || '—'}</td><td>{x.quantity}</td><td>{money(x.unitPrice)}</td><td>{money(x.lineTotal)}</td></tr>)}</tbody></table>
        <div className="ml-auto mt-5 max-w-xs space-y-2 text-right"><p>Subtotal: {money(invoice.subtotal)}</p><p>Discount: -{money(invoice.discount)}</p><p>Tax: {money(invoice.tax)}</p><p className="border-t pt-2 text-xl font-bold">Total: {money(invoice.total)}</p></div>
      </section> : <div className="no-print mt-6 grid gap-5 lg:grid-cols-2">
        <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Search medicines</h2><form onSubmit={searchItems} className="mt-3 flex gap-2"><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Medicine name or scan barcode…" className="min-w-0 flex-1 rounded-lg border p-3 text-slate-900" /><button className="rounded-lg bg-blue-600 px-4 text-white">{busy ? '…' : 'Search'}</button></form><div className="mt-4 grid gap-2 sm:grid-cols-2">{matches.map((m) => <article key={m.id} className="flex items-center justify-between gap-2 rounded-xl border p-3 dark:border-slate-600"><div><b>{m.brandName}</b><p className="text-xs text-slate-500">{m.strength} · {money(m.singlePiecePrice)} · Stock {m.availableQty}</p></div><button onClick={() => add(m)} className="rounded bg-blue-50 px-3 py-2 text-xs font-bold text-blue-800">Add</button></article>)}</div></section>
        <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Cart and checkout</h2><div className="mt-3 space-y-2">{cart.map((x) => <div key={x.id} className="flex items-center justify-between gap-2 border-b py-2"><div><b>{x.name}</b><p className="text-xs text-slate-500">{money(x.price)} each</p></div><input type="number" min="1" max={x.stock} value={x.qty} onChange={(e) => setCart((old) => old.map((i) => i.id === x.id ? { ...i, qty: Math.max(1, Math.min(i.stock, Number(e.target.value) || 1)) } : i))} className="w-16 rounded border p-2 text-slate-900" /><button onClick={() => setCart((old) => old.filter((i) => i.id !== x.id))} className="text-red-600">×</button></div>)}</div>
          <div className="mt-4 grid gap-2 sm:grid-cols-2"><input placeholder="Customer name" value={name} onChange={(e) => setName(e.target.value)} className="rounded border p-2 text-slate-900" /><input placeholder="Phone" value={phone} onChange={(e) => setPhone(e.target.value)} className="rounded border p-2 text-slate-900" /><input placeholder="Email (optional)" value={email} onChange={(e) => setEmail(e.target.value)} className="rounded border p-2 text-slate-900 sm:col-span-2" /><input aria-label="Discount" type="number" min="0" step="0.01" value={discount} onChange={(e) => setDiscount(e.target.value)} className="rounded border p-2 text-slate-900" /><input aria-label="Tax" type="number" min="0" step="0.01" value={tax} onChange={(e) => setTax(e.target.value)} className="rounded border p-2 text-slate-900" /><select value={payment} onChange={(e) => setPayment(e.target.value)} className="rounded border p-2 text-slate-900 sm:col-span-2"><option value="CASH">Cash</option><option value="CARD">Card</option><option value="MOBILE_BANKING">Mobile banking</option><option value="BANK_TRANSFER">Bank transfer</option></select></div>
          <div className="mt-4 space-y-1 text-right text-sm"><p>Subtotal: {money(subtotal)}</p><p>Discount: -{money(d)}</p><p>Tax: {money(t)}</p><b className="text-lg">Total: {money(subtotal - d + t)}</b></div><button disabled={busy || !cart.length} onClick={checkout} className="mt-4 w-full rounded-lg bg-blue-600 p-3 font-bold text-white disabled:opacity-50">Complete sale</button>
        </section>
      </div>}
      <section className="no-print mt-7 rounded-2xl bg-white p-5 dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Recent sales</h2><div className="mt-3 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr className="border-b"><th className="p-2">Invoice</th><th>Customer</th><th>Date</th><th>Total</th><th /></tr></thead><tbody>{sales.map((s) => <tr key={s.id} className="border-b dark:border-slate-700"><td className="p-2">{s.invoiceNumber}</td><td>{s.customerName}</td><td>{new Date(s.createdAt).toLocaleDateString()}</td><td>{money(s.total)}</td><td><button onClick={() => openSale(s.id)} className="font-bold text-blue-600">View</button></td></tr>)}{!loading && !sales.length && <tr><td colSpan="5" className="p-3">No sales recorded yet.</td></tr>}</tbody></table></div></section>
      <section className="no-print mt-7 rounded-2xl bg-white p-5 dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Customer directory</h2><p className="mt-1 text-sm text-slate-500">Customers are saved automatically when you enter a phone number at checkout.</p><div className="mt-3 grid gap-2 sm:grid-cols-3 lg:grid-cols-4">{customers.map((c) => <article key={c.id} className="rounded-xl border p-3 dark:border-slate-600"><b>{c.name}</b><p className="text-xs text-slate-500">{c.phone || c.email}</p><p className="mt-2 text-xs">{c.saleCount} sales · {money(c.totalSpent)}</p></article>)}</div></section>
    </div>
  </main>
}
