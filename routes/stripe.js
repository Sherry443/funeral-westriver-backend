// ─── routes/stripe.js ────────────────────────────────────────────────────
// Install: npm install stripe
// .env variables required:
//   STRIPE_SECRET_KEY=sk_live_...   (or sk_test_... for testing)
//   STRIPE_WEBHOOK_SECRET=whsec_... (from Stripe Dashboard → Webhooks)

const express = require('express')
const router = express.Router()
const mongoose = require('mongoose')
const { v4: uuidv4 } = require('uuid')

// ── LAZY LOAD STRIPE ─────────────────────────────────────────────────────
// Do NOT initialize stripe at top-level — dotenv may not have loaded yet
// when this module is first require()'d. Call getStripe() inside handlers.
function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) {
    throw new Error('STRIPE_SECRET_KEY is not set in your .env file')
  }
  return require('stripe')(process.env.STRIPE_SECRET_KEY)
}

const getCase = () => mongoose.model('Case')

function getFrontendUrl() {
  return process.env.FRONTEND_URL || 'http://localhost:3000'
}

function calcOrderTotal(order) {
  const {
    selectedPackage,
    casket,
    vault,
    keepsakes,
    keepsakeData,
    services,
    serviceQuestions,
  } = order || {}

  let baseTotal = selectedPackage?.price || 0
  if (casket) baseTotal += casket.price || 0
  if (vault) baseTotal += vault.price || 0
  if (vault) baseTotal += 500 // vault setup fee

  // Keepsakes qty map + keepsakeData for price lookup
  if (keepsakes && typeof keepsakes === 'object' && !Array.isArray(keepsakes)) {
    Object.entries(keepsakes).forEach(([id, qty]) => {
      const data = (keepsakeData || []).find(k => String(k.id || k._id) === String(id))
      if (data && qty > 0) baseTotal += (data.price || 0) * qty
    })
  }

  // Services based on questions
  if (Array.isArray(serviceQuestions) && services) {
    serviceQuestions.forEach(q => {
      const answer = services[q.id]
      if (q.type === 'radio' && answer) {
        const opt = q.options?.find(o => o.value === answer)
        if (opt && opt.price > 0) baseTotal += opt.price
      }
      if (q.type === 'counter' && answer > 0) {
        baseTotal += answer * (q.pricePerUnit || 0)
      }
      if (q.type === 'checkbox' && Array.isArray(answer)) {
        answer.forEach(val => {
          const opt = q.options?.find(o => o.value === val)
          if (opt && opt.price > 0) baseTotal += opt.price
        })
      }
    })
  }

  const tax = baseTotal * 0.062
  const processingFee = baseTotal * 0.032
  const total = baseTotal + tax + processingFee

  return {
    baseTotal,
    tax,
    processingFee,
    total,
    totalCents: Math.round(total * 100),
  }
}

async function createStripeCaseDraft(order, { total }) {
  const Case = getCase()

  const today = new Date().toISOString().split('T')[0]
  const year = new Date().getFullYear().toString().slice(-2)
  const count = await Case.countDocuments({ caseId: new RegExp(`^${year}-`) })
  const num = String(count + 1).padStart(4, '0')

  const details = order?.details || {}

  const c = await Case.create({
    id: uuidv4().slice(0, 8),
    caseId: `${year}-${num}`,
    type: 'At-need',
    serviceType: order?.selectedPackage?.name || '',
    decedent: `${details?.deceasedFirst || ''} ${details?.deceasedLast || ''}`.trim(),
    dateOfDeath: today,
    createdAtDate: today,
    pickupLocation: details?.facilityName
      ? `${details.facilityName}, ${details.city || ''}, ${details.state || ''} ${details.zip || ''}`.trim()
      : '',
    paymentStatus: 'Unpaid',
    balanceDue: total,
    totalPaid: 0,
    informant: `${details?.yourFirst || ''} ${details?.yourLast || ''}`.trim(),
    informantPhone: '',
    caseManager: 'Dean Moncur',
    funeralDirector: 'Dean Moncur',
    stage: 'Customer',
    paymentMethod: 'stripe',
    orderDetails: order,
    orderTotal: total,
  })

  return c
}

// ─────────────────────────────────────────────────────────────────────────
// POST /api/stripe/create-payment-intent
// Creates a PaymentIntent on Stripe and returns only the clientSecret.
// Frontend uses this to confirm card payment via Stripe Elements.
// Raw card data NEVER touches your server.
// ─────────────────────────────────────────────────────────────────────────
router.post('/create-payment-intent', async (req, res) => {
  try {
    const stripe = getStripe()
    const { amount, currency = 'usd', metadata = {} } = req.body

    // Basic server-side validation
    if (!amount || typeof amount !== 'number' || amount < 50) {
      return res.status(400).json({ error: 'Invalid amount. Must be at least $0.50.' })
    }

    const paymentIntent = await stripe.paymentIntents.create({
      amount,                    // in cents — e.g. $1,234.56 → 123456
      currency,
      automatic_payment_methods: { enabled: true },
      metadata: {
        decedent:  metadata.decedent  || '',
        informant: metadata.informant || '',
        email:     metadata.email     || '',
        source:    'west-river-funeral-online-order',
      },
    })

    // Return ONLY the clientSecret — never the full PaymentIntent object
    res.json({ clientSecret: paymentIntent.client_secret })

  } catch (err) {
    console.error('Stripe create-payment-intent error:', err.message)
    res.status(500).json({ error: err.message || 'Stripe error. Please try again.' })
  }
})

// ─────────────────────────────────────────────────────────────────────────
// POST /api/stripe/checkout-session
// Uses Stripe Checkout (hosted page) to avoid changing your custom UI.
// Returns { url } to redirect the browser to Stripe.
// ─────────────────────────────────────────────────────────────────────────
router.post('/checkout-session', async (req, res) => {
  try {
    const stripe = getStripe()
    const order = req.body || {}
    const { total, totalCents } = calcOrderTotal(order)

    if (!totalCents || totalCents < 50) {
      return res.status(400).json({ error: 'Invalid total amount.' })
    }

    // Create a draft case before redirect so admin can see it,
    // and we can mark it Paid after payment completes.
    const draft = await createStripeCaseDraft(order, { total })

    const frontendUrl = getFrontendUrl()
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: totalCents,
            product_data: {
              name: 'Funeral order payment',
              description: `Case ${draft.caseId}`,
            },
          },
        },
      ],
      success_url: `${frontendUrl}/order?stripe_success=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${frontendUrl}/order?stripe_cancel=1&case_id=${encodeURIComponent(draft.caseId)}`,
      metadata: {
        caseId: draft.caseId,
      },
    })

    await getCase().findByIdAndUpdate(draft._id, { stripeSessionId: session.id }, { new: true })

    res.json({ url: session.url })
  } catch (err) {
    console.error('Stripe checkout-session error:', err.message)
    res.status(500).json({ error: err.message || 'Stripe error. Please try again.' })
  }
})

// ─────────────────────────────────────────────────────────────────────────
// POST /api/stripe/confirm-checkout
// Called by frontend after redirect back from Stripe success_url.
// Verifies session paid and updates the case.
// ─────────────────────────────────────────────────────────────────────────
router.post('/confirm-checkout', async (req, res) => {
  try {
    const stripe = getStripe()
    const { session_id } = req.body || {}
    if (!session_id) return res.status(400).json({ error: 'Missing session_id' })

    const session = await stripe.checkout.sessions.retrieve(session_id, { expand: ['payment_intent'] })
    if (!session) return res.status(404).json({ error: 'Session not found' })

    const Case = getCase()
    const c = await Case.findOne({ stripeSessionId: session.id })
    if (!c) return res.status(404).json({ error: 'Case not found for this session' })

    const paid = session.payment_status === 'paid'
    const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id

    if (paid) {
      const amount = (session.amount_total || 0) / 100
      await Case.updateOne(
        { _id: c._id },
        {
          paymentStatus: 'Paid',
          totalPaid: amount,
          balanceDue: 0,
          paymentIntentId: paymentIntentId || c.paymentIntentId,
        }
      )
      return res.json({ success: true, caseId: c.caseId })
    }

    res.status(400).json({ error: 'Payment not completed.' })
  } catch (err) {
    console.error('Stripe confirm-checkout error:', err.message)
    res.status(500).json({ error: err.message || 'Stripe error. Please try again.' })
  }
})

// ─────────────────────────────────────────────────────────────────────────
// POST /api/stripe/webhook
// Stripe calls this URL when payment events happen.
// IMPORTANT: This route must use express.raw() — set in server.js BEFORE
// express.json() for this path:
//   app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }))
//
// Stripe Dashboard → Developers → Webhooks → Add endpoint:
//   URL:    https://yourdomain.com/api/stripe/webhook
//   Events: payment_intent.succeeded, payment_intent.payment_failed
// ─────────────────────────────────────────────────────────────────────────
router.post('/webhook', async (req, res) => {
  const sig = req.headers['stripe-signature']

  // STRIPE_WEBHOOK_SECRET must be set — get it from Stripe Dashboard
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    console.warn('⚠️  STRIPE_WEBHOOK_SECRET not set — skipping signature verification')
    return res.status(400).send('Webhook secret not configured.')
  }

  let event
  try {
    const stripe = getStripe()
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    )
  } catch (err) {
    console.error('❌ Webhook signature verification failed:', err.message)
    return res.status(400).send(`Webhook Error: ${err.message}`)
  }

  // ── Handle Stripe events ─────────────────────────────────────────────
  try {
    switch (event.type) {

      case 'checkout.session.completed': {
        const session = event.data.object
        const Case = getCase()
        const paymentIntentId = session.payment_intent
        const amount = (session.amount_total || 0) / 100

        const updated = await Case.findOneAndUpdate(
          { stripeSessionId: session.id },
          {
            paymentStatus: 'Paid',
            totalPaid: amount,
            balanceDue: 0,
            paymentIntentId: paymentIntentId || '',
          },
          { new: true }
        )

        if (updated) console.log(`Case ${updated.caseId} marked as Paid via checkout.session.completed`)
        else console.warn(`No case found for stripeSessionId: ${session.id}`)
        break
      }

      case 'payment_intent.succeeded': {
        const pi = event.data.object
        console.log(`✅ Payment succeeded: ${pi.id}  $${(pi.amount_received / 100).toFixed(2)}`)

        // Update the case in MongoDB — find by paymentIntentId stored during order creation
        const Case = getCase()
        const updated = await Case.findOneAndUpdate(
          { paymentIntentId: pi.id },
          {
            paymentStatus: 'Paid',
            totalPaid:     pi.amount_received / 100,
            balanceDue:    0,
          },
          { new: true }
        )

        if (updated) {
          console.log(`📋 Case ${updated.caseId} marked as Paid via webhook`)
        } else {
          // Order might not exist yet (race condition) — log but don't fail
          console.warn(`⚠️  No case found for paymentIntentId: ${pi.id}`)
        }
        break
      }

      case 'payment_intent.payment_failed': {
        const pi = event.data.object
        const reason = pi.last_payment_error?.message || 'Unknown reason'
        console.log(`❌ Payment failed: ${pi.id}  Reason: ${reason}`)

        // Optionally mark case as failed so admin can follow up
        const Case = getCase()
        await Case.findOneAndUpdate(
          { paymentIntentId: pi.id },
          { paymentStatus: 'Unpaid' },
          { new: true }
        )
        break
      }

      case 'charge.refunded': {
        const charge = event.data.object
        console.log(`↩️  Charge refunded: ${charge.id}  $${(charge.amount_refunded / 100).toFixed(2)}`)
        // Optional: update case paymentStatus to 'Refunded'
        break
      }

      default:
        // Silently ignore unhandled events — Stripe sends many event types
        break
    }
  } catch (handlerErr) {
    // Don't return 500 — that would make Stripe retry and spam your logs
    console.error('Webhook handler error:', handlerErr.message)
  }

  // Always respond 200 quickly — Stripe expects a fast acknowledgement
  res.json({ received: true })
})

module.exports = router