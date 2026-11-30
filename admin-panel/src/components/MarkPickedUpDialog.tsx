import { useEffect, useRef, useState } from 'react'
import { api, type Order } from '../api'
import { useData } from '../data'
import { useToast } from '../toast'
import { money, orderFare } from '../format'
import { IconBox, IconX } from './icons'

const REASONS = [
  'Customer could not share pickup OTP',
  'Rider app stuck / OTP not working',
  'Sender confirmed handover on call',
]

// Rider pickup point par pahunch ke parcel le chuka par app me pickup confirm nahi
// ho paya (OTP nahi mila, app atak gaya, network) — admin yahan se order
// picked_up mark karta hai. Paise ka koi hisaab nahi hota; rider ki screen live
// delivery step par chali jaati hai aur delivery OTP wala flow normal chalta hai.
export default function MarkPickedUpDialog({ order, onClose }: { order: Order; onClose: () => void }) {
  const { updateOrder } = useData()
  const toast = useToast()
  const [preset, setPreset] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const noteRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    // Capture phase + stop — warna peeche wala drawer bhi Esc par band ho jaata
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopImmediatePropagation(); if (!busy) onClose() } }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, onClose])

  const reason = [preset, note.trim()].filter(Boolean).join(' — ')
  const canSubmit = reason.length >= 3

  const submit = async () => {
    setBusy(true)
    setErr(null)
    try {
      const updated = await api.markPickedUp(order._id, reason)
      updateOrder(updated)
      toast({ tone: 'success', title: 'Order ' + (order.orderId || '') + ' marked picked up', body: 'The rider’s app moves to the delivery step.' })
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Something went wrong')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-root" onMouseDown={() => !busy && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="pickup-title" onMouseDown={e => e.stopPropagation()}>
        <header className="modal-head">
          <span className="modal-icon good"><IconBox /></span>
          <div>
            <h2 id="pickup-title">Mark as picked up</h2>
            <p className="muted small">Use this only when the rider has the parcel but could not confirm pickup in the app.</p>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy} aria-label="Close"><IconX /></button>
        </header>

        <div className="modal-body">
          <div className="person modal-person">
            <div className="person-main">
              <div className="strong mono">{order.orderId || order._id}</div>
              <div className="muted small">
                Rider: {order.rider?.name ?? '—'}{order.rider?.phone ? ' · ' + order.rider.phone : ''} · {order.paymentMethod ?? 'COD'} · {money(orderFare(order))}
              </div>
            </div>
          </div>

          <div className="callout callout-warn">
            The pickup OTP check is skipped. No money moves now — the delivery still needs the customer’s <strong>delivery OTP</strong> as usual. This cannot be undone.
          </div>

          <div className="label">Reason</div>
          <div className="chips">
            {REASONS.map(r => (
              <button key={r} type="button" className={'chip' + (preset === r ? ' on' : '')} onClick={() => { setPreset(p => (p === r ? '' : r)); noteRef.current?.focus() }}>{r}</button>
            ))}
          </div>

          <label className="label" htmlFor="pickup-note">Details (optional if a reason is picked)</label>
          <textarea id="pickup-note" ref={noteRef} className="input textarea" rows={3} maxLength={250} value={note}
            onChange={e => setNote(e.target.value)}
            placeholder="e.g. Rider called support, sender confirmed parcel handed over" />

          {err && <div className="form-error" role="alert">{err}</div>}
        </div>

        <footer className="modal-foot">
          <span className="muted small">Recorded in the order’s activity log.</span>
          <div className="modal-actions">
            <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="btn btn-primary" onClick={submit} disabled={busy || !canSubmit}>
              {busy ? <><span className="btn-spinner" /> Saving…</> : 'Mark picked up'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
