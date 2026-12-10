import { useEffect, useMemo, useState } from 'react'
import {
  createPurchaseOrder, createSupplier, getMedicines, getPurchaseOrder,
  getPurchaseOrders, getSuppliers, receivePurchaseOrder, updatePurchaseOrderStatus,
  updateSupplier,
} from '../api'

const TOKEN_KEY = 'apollo-admin-token'
const money = (value) => `৳${Number(value || 0).toFixed(2)}`

export default function PurchasingPage() {
  const [token] = useState(() => localStorage.getItem(TOKEN_KEY))
  const [suppliers, setSuppliers] = useState([])
  const [orders, setOrders] = useState([])
  const [selectedOrder, setSelectedOrder] = useState(null)
  const [supplierForm, setSupplierForm] = useState({ name: '', contactName: '', phone: '', email: '', address: '', notes: '' })
  const [supplierBusy, setSupplierBusy] = useState(false)
  const [medicineSearch, setMedicineSearch] = useState('')
  const [medicineMatches, setMedicineMatches] = useState([])
  const [supplierId, setSupplierId] = useState('')
  const [expectedDate, setExpectedDate] = useState('')
  const [poNotes, setPoNotes] = useState('')
  const [poItems, setPoItems] = useState([])
  const [orderBusy, setOrderBusy] = useState(false)
  const [receiveLines, setReceiveLines] = useState([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  const poSubtotal = useMemo(() => poItems.reduce((sum, item) => sum + Number(item.orderedQty || 0) * Number(item.unitCost || 0), 0), [poItems])

  const refresh = async () => {
    const [s, p] = await Promise.all([getSuppliers(token, { limit: 100 }), getPurchaseOrders(token, { limit: 30 })])
    setSuppliers(s.items || [])
    setOrders(p.items || [])
    if (!supplierId && s.items?.length) setSupplierId(s.items[0].id)
  }

  useEffect(() => {
    if (!token) return undefined
    let live = true
    Promise.all([getSuppliers(token, { limit: 100 }), getPurchaseOrders(token, { limit: 30 })])
      .then(([s, p]) => {
        if (!live) return
        setSuppliers(s.items || [])
        setOrders(p.items || [])
        if (s.items?.length) setSupplierId(s.items[0].id)
      })
      .catch((e) => { if (live) setError(e.message) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [token])

  const saveSupplier = async (event) => {
    event.preventDefault()
    setSupplierBusy(true); setError('')
    try {
      const supplier = await createSupplier(token, supplierForm)
      setSupplierForm({ name: '', contactName: '', phone: '', email: '', address: '', notes: '' })
      await refresh()
      setSupplierId(supplier.id)
    } catch (e) { setError(e.message) } finally { setSupplierBusy(false) }
  }

  const searchMedicines = async (event) => {
    event.preventDefault()
    if (medicineSearch.trim().length < 2) return
    try { setMedicineMatches(await getMedicines({ search: medicineSearch.trim(), limit: 12 })) }
    catch (e) { setError(e.message) }
  }

  const addMedicine = (medicine) => {
    if (medicine.isActive === false) return setError('Inactive medicines cannot be ordered.')
    setPoItems((old) => old.some((x) => x.medicineId === medicine.id) ? old : [...old, {
      medicineId: medicine.id, medicineName: medicine.brandName, strength: medicine.strength,
      dosageForm: medicine.dosageForm, orderedQty: 1, unitCost: 0,
      sellingPrice: Number(medicine.singlePiecePrice ?? medicine.sellingPrice ?? 0),
    }])
  }

  const updateItem = (id, field, value) => setPoItems((old) => old.map((item) => item.medicineId === id ? { ...item, [field]: value } : item))

  const saveOrder = async () => {
    if (!supplierId || !poItems.length) return setError('Select a supplier and add at least one medicine.')
    setOrderBusy(true); setError('')
    try {
      const order = await createPurchaseOrder(token, {
        supplierId, expectedDate: expectedDate || undefined, notes: poNotes,
        items: poItems.map((item) => ({ medicineId: item.medicineId, orderedQty: Number(item.orderedQty), unitCost: Number(item.unitCost), sellingPrice: item.sellingPrice === '' ? null : Number(item.sellingPrice) })),
      })
      setSelectedOrder(order)
      setPoItems([]); setPoNotes(''); setExpectedDate('')
      await refresh()
    } catch (e) { setError(e.message) } finally { setOrderBusy(false) }
  }

  const openOrder = async (id) => {
    try {
      const order = await getPurchaseOrder(token, id)
      setSelectedOrder(order)
      setReceiveLines((order.items || []).filter((item) => item.orderedQty > item.receivedQty).map((item) => ({
        purchaseOrderItemId: item.id, medicineName: item.medicineName,
        remaining: item.orderedQty - item.receivedQty, quantity: item.orderedQty - item.receivedQty,
        batchNumber: '', expiryDate: '',
      })))
      setError('')
    } catch (e) { setError(e.message) }
  }

  const markOrdered = async () => {
    if (!selectedOrder) return
    try {
      const order = await updatePurchaseOrderStatus(token, selectedOrder.id, 'ORDERED')
      setSelectedOrder(order)
      setReceiveLines((order.items || []).filter((item) => item.orderedQty > item.receivedQty).map((item) => ({
        purchaseOrderItemId: item.id, medicineName: item.medicineName,
        remaining: item.orderedQty - item.receivedQty, quantity: item.orderedQty - item.receivedQty,
        batchNumber: '', expiryDate: '',
      })))
      await refresh()
    } catch (e) { setError(e.message) }
  }

  const cancelOrder = async () => {
    if (!selectedOrder) return
    try { setSelectedOrder(await updatePurchaseOrderStatus(token, selectedOrder.id, 'CANCELLED')); await refresh() }
    catch (e) { setError(e.message) }
  }

  const receive = async () => {
    if (!selectedOrder) return
    const items = receiveLines.filter((line) => Number(line.quantity) > 0).map((line) => ({
      purchaseOrderItemId: line.purchaseOrderItemId, quantity: Number(line.quantity),
      batchNumber: line.batchNumber, expiryDate: line.expiryDate,
    }))
    if (!items.length) return setError('Enter at least one received quantity.')
    if (items.some((item) => !item.expiryDate)) return setError('Every received batch needs an expiry date.')
    setOrderBusy(true); setError('')
    try {
      const order = await receivePurchaseOrder(token, selectedOrder.id, { items })
      setSelectedOrder(order)
      setReceiveLines((order.items || []).filter((item) => item.orderedQty > item.receivedQty).map((item) => ({
        purchaseOrderItemId: item.id, medicineName: item.medicineName,
        remaining: item.orderedQty - item.receivedQty, quantity: item.orderedQty - item.receivedQty,
        batchNumber: '', expiryDate: '',
      })))
      await refresh()
    } catch (e) { setError(e.message) } finally { setOrderBusy(false) }
  }

  if (!token) return <main className="grid min-h-screen place-items-center"><a href="/admin">Admin sign in required — sign in</a></main>

  return <main className="min-h-screen bg-[#f4f9fc] p-5 text-[#172b3d] dark:bg-[#101d2b] dark:text-white">
    <div className="mx-auto max-w-7xl">
      <header className="flex flex-wrap items-center justify-between gap-4"><div><a href="/admin" className="font-bold text-[#2f80c0]">← Admin</a><h1 className="mt-2 text-4xl font-extrabold">Suppliers & Purchasing</h1><p className="text-sm text-[#607487]">Manage suppliers, purchase orders and stock receiving with batch expiry controls.</p></div><a href="/admin/stock-receipt" className="rounded-xl border bg-white px-4 py-2 dark:bg-slate-800">Receipt OCR</a></header>
      {error && <p className="my-4 rounded-xl bg-red-50 p-3 text-red-700">{error}</p>}
      {selectedOrder ? <section className="mt-6 rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]">
        <div className="flex flex-wrap items-start justify-between gap-3"><div><button onClick={() => setSelectedOrder(null)} className="text-sm font-bold text-blue-600">← All purchase orders</button><h2 className="mt-2 text-2xl font-bold">{selectedOrder.orderNumber}</h2><p className="text-sm text-slate-500">{selectedOrder.supplierName} · {selectedOrder.status.replaceAll('_', ' ')}</p></div><div className="flex flex-wrap gap-2">{selectedOrder.status === 'DRAFT' && <button onClick={markOrdered} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-bold text-white">Mark ordered</button>}{selectedOrder.status === 'ORDERED' && <button onClick={cancelOrder} className="rounded-lg border px-4 py-2 text-sm font-bold">Cancel order</button>}</div></div>
        <div className="mt-5 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr className="border-b"><th className="p-2">Medicine</th><th>Ordered</th><th>Received</th><th>Unit cost</th><th>Remaining</th></tr></thead><tbody>{(selectedOrder.items || []).map((item) => <tr key={item.id} className="border-b dark:border-slate-700"><td className="p-2">{item.medicineName} <span className="text-xs text-slate-500">{item.strength}</span></td><td>{item.orderedQty}</td><td>{item.receivedQty}</td><td>{money(item.unitCost)}</td><td>{item.orderedQty - item.receivedQty}</td></tr>)}</tbody></table></div>
        {['ORDERED', 'PARTIALLY_RECEIVED'].includes(selectedOrder.status) && <div className="mt-6"><h3 className="text-lg font-bold">Receive stock</h3><p className="mt-1 text-xs text-slate-500">Enter each delivered quantity, batch number and expiry date. Stock is updated only when you receive these items.</p><div className="mt-3 space-y-3">{receiveLines.map((line) => <div key={line.purchaseOrderItemId} className="grid gap-2 rounded-xl border p-3 dark:border-slate-600 sm:grid-cols-4"><div className="font-semibold">{line.medicineName}<span className="block text-xs text-slate-500">Remaining {line.remaining}</span></div><label className="text-xs">Received qty<input type="number" min="0" max={line.remaining} value={line.quantity} onChange={(e) => setReceiveLines((old) => old.map((x) => x.purchaseOrderItemId === line.purchaseOrderItemId ? { ...x, quantity: Math.max(0, Math.min(x.remaining, Number(e.target.value) || 0)) } : x))} className="mt-1 w-full rounded border p-2 text-slate-900" /></label><label className="text-xs">Batch number<input value={line.batchNumber} onChange={(e) => setReceiveLines((old) => old.map((x) => x.purchaseOrderItemId === line.purchaseOrderItemId ? { ...x, batchNumber: e.target.value } : x))} className="mt-1 w-full rounded border p-2 text-slate-900" /></label><label className="text-xs">Expiry date<input type="date" min={new Date().toISOString().slice(0, 10)} value={line.expiryDate} onChange={(e) => setReceiveLines((old) => old.map((x) => x.purchaseOrderItemId === line.purchaseOrderItemId ? { ...x, expiryDate: e.target.value } : x))} className="mt-1 w-full rounded border p-2 text-slate-900" /></label></div>)}</div><button disabled={orderBusy || !receiveLines.length} onClick={receive} className="mt-4 rounded-lg bg-emerald-700 px-5 py-3 font-bold text-white disabled:opacity-50">{orderBusy ? 'Receiving…' : 'Receive selected stock'}</button></div>}
        {selectedOrder.status === 'RECEIVED' && <p className="mt-5 rounded-lg bg-emerald-50 p-3 text-sm font-semibold text-emerald-800">All ordered quantities have been received.</p>}
      </section> : <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Add supplier</h2><form onSubmit={saveSupplier} className="mt-3 grid gap-2 sm:grid-cols-2"><input required placeholder="Supplier / company name" value={supplierForm.name} onChange={(e) => setSupplierForm((x) => ({ ...x, name: e.target.value }))} className="rounded border p-2 text-slate-900 sm:col-span-2" /><input placeholder="Contact person" value={supplierForm.contactName} onChange={(e) => setSupplierForm((x) => ({ ...x, contactName: e.target.value }))} className="rounded border p-2 text-slate-900" /><input placeholder="Phone" value={supplierForm.phone} onChange={(e) => setSupplierForm((x) => ({ ...x, phone: e.target.value }))} className="rounded border p-2 text-slate-900" /><input type="email" placeholder="Email" value={supplierForm.email} onChange={(e) => setSupplierForm((x) => ({ ...x, email: e.target.value }))} className="rounded border p-2 text-slate-900 sm:col-span-2" /><input placeholder="Address" value={supplierForm.address} onChange={(e) => setSupplierForm((x) => ({ ...x, address: e.target.value }))} className="rounded border p-2 text-slate-900 sm:col-span-2" /><button disabled={supplierBusy} className="rounded-lg bg-blue-600 p-3 font-bold text-white sm:col-span-2">{supplierBusy ? 'Saving…' : 'Save supplier'}</button></form><div className="mt-5 space-y-2">{suppliers.map((s) => <div key={s.id} className="flex items-center justify-between gap-3 border-b py-2 dark:border-slate-700"><div><b>{s.name}</b><p className="text-xs text-slate-500">{s.phone || s.email || 'No contact'} · {s.purchaseOrderCount} orders</p></div><button onClick={() => updateSupplier(token, s.id, { isActive: !s.isActive }).then(refresh).catch((e) => setError(e.message))} className="text-xs font-bold text-blue-600">{s.isActive ? 'Deactivate' : 'Activate'}</button></div>)}</div></section>
        <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Create purchase order</h2><div className="mt-3 grid gap-2"><label className="text-xs font-bold">Supplier<select value={supplierId} onChange={(e) => setSupplierId(e.target.value)} className="mt-1 w-full rounded border p-2 text-slate-900"><option value="">Select supplier</option>{suppliers.filter((s) => s.isActive).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label><label className="text-xs font-bold">Expected delivery<input type="date" value={expectedDate} onChange={(e) => setExpectedDate(e.target.value)} className="mt-1 w-full rounded border p-2 text-slate-900" /></label><form onSubmit={searchMedicines} className="flex gap-2"><input value={medicineSearch} onChange={(e) => setMedicineSearch(e.target.value)} placeholder="Find medicine…" className="min-w-0 flex-1 rounded border p-2 text-slate-900" /><button className="rounded bg-blue-600 px-3 text-white">Search</button></form><div className="flex flex-wrap gap-2">{medicineMatches.map((m) => <button key={m.id} onClick={() => addMedicine(m)} className="rounded-lg border px-3 py-2 text-left text-xs dark:border-slate-600">{m.brandName} · Add</button>)}</div></div><div className="mt-4 space-y-2">{poItems.map((item) => <div key={item.medicineId} className="grid gap-2 rounded-xl border p-3 dark:border-slate-600 sm:grid-cols-3"><b className="sm:col-span-3">{item.medicineName}</b><label className="text-xs">Qty<input type="number" min="1" value={item.orderedQty} onChange={(e) => updateItem(item.medicineId, 'orderedQty', e.target.value)} className="mt-1 w-full rounded border p-2 text-slate-900" /></label><label className="text-xs">Unit cost<input type="number" min="0" step="0.01" value={item.unitCost} onChange={(e) => updateItem(item.medicineId, 'unitCost', e.target.value)} className="mt-1 w-full rounded border p-2 text-slate-900" /></label><label className="text-xs">Selling price<input type="number" min="0" step="0.01" value={item.sellingPrice} onChange={(e) => updateItem(item.medicineId, 'sellingPrice', e.target.value)} className="mt-1 w-full rounded border p-2 text-slate-900" /></label><button onClick={() => setPoItems((old) => old.filter((x) => x.medicineId !== item.medicineId))} className="text-xs font-bold text-red-600 sm:col-span-3">Remove item</button></div>)}</div><label className="mt-3 block text-xs font-bold">Notes<textarea value={poNotes} onChange={(e) => setPoNotes(e.target.value)} className="mt-1 w-full rounded border p-2 text-slate-900" rows="2" /></label><p className="mt-3 text-right font-bold">Order subtotal: {money(poSubtotal)}</p><button disabled={orderBusy || !poItems.length || !supplierId} onClick={saveOrder} className="mt-3 w-full rounded-lg bg-blue-600 p-3 font-bold text-white disabled:opacity-50">Save draft order</button></section>
      </div>}
      {!selectedOrder && <section className="mt-7 rounded-2xl bg-white p-5 shadow-sm dark:bg-[#172b3d]"><h2 className="text-xl font-bold">Purchase orders</h2><div className="mt-3 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr className="border-b"><th className="p-2">Order</th><th>Supplier</th><th>Status</th><th>Items</th><th>Progress</th><th /></tr></thead><tbody>{orders.map((o) => <tr key={o.id} className="border-b dark:border-slate-700"><td className="p-2 font-mono text-xs">{o.orderNumber}</td><td>{o.supplierName}</td><td>{o.status.replaceAll('_', ' ')}</td><td>{o.itemCount}</td><td>{o.receivedQty}/{o.orderedQty}</td><td><button onClick={() => openOrder(o.id)} className="font-bold text-blue-600">Open</button></td></tr>)}{!loading && !orders.length && <tr><td colSpan="6" className="p-3">No purchase orders yet.</td></tr>}</tbody></table></div></section>}
    </div>
  </main>
}
