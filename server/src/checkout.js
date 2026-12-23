// The payment page: makes the subscription (once), then opens Cashfree's checkout, which comes back to /done.
const options = JSON.parse(document.getElementById('options').textContent)
const form = document.getElementById('start'), pay = document.getElementById('pay'), message = document.getElementById('message')
const say = (text, bad) => { message.hidden = false; message.textContent = text; message.className = bad ? 'bad' : '' }
form.addEventListener('submit', async (e) => {
  e.preventDefault()
  if (!window.Cashfree) { say('The payment window couldn’t load. Check your connection or ad blocker, then try again.', true); return }
  pay.disabled = true; say('Opening Cashfree…')
  try {
    const r = await fetch(location.pathname + '/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: form.phone.value }) })
    const out = await r.json()
    if (!r.ok) { say(out.message, true); pay.disabled = false; return }
    const result = await window.Cashfree({ mode: out.mode }).subscriptionsCheckout({ subsSessionId: out.sessionId, redirectTarget: '_self' })
    if (result && result.error) { say(result.error.message || 'Cashfree couldn’t open the checkout. Try again.', true); pay.disabled = false }
  } catch {
    say('Something went wrong. Nothing was paid; try again.', true); pay.disabled = false
  }
})
