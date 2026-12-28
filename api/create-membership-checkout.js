import Stripe from 'stripe';
import { getAuthedEmail, rateLimit, clientIp } from './_auth.js';
import { PLAN_TO_PRICE, PLAN_LABELS, TERMS_VERSION, dollars, easternYear, findMembership } from './_membership.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const ALLOWED_ORIGINS = ['https://cyclecpe.com', 'https://www.cyclecpe.com', 'https://cyclecpe.vercel.app'];

// Starts a membership purchase. Stripe charges the full annual price once, today. When that
// payment succeeds, stripe-webhook.js creates the subscription that renews on January 1.
export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  const email = await getAuthedEmail(req);
  if (!email) return res.status(401).json({ error: 'Please log in again to purchase a plan.' });
  if (!rateLimit('checkout:' + email, 10, 60 * 60 * 1000) || !rateLimit('checkoutip:' + clientIp(req), 30, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
  }

  const { plan, agreeRenewal, agreeTerms } = req.body || {};
  if (!Object.hasOwn(PLAN_TO_PRICE, String(plan))) return res.status(400).json({ error: 'Please choose EA Plus or EA Complete.' });
  if (agreeRenewal !== true || agreeTerms !== true) {
    return res.status(400).json({ error: 'Please check both boxes to continue.' });
  }

  try {
    const found = await findMembership(stripe, email);
    if (found.subscription) {
      const pastDue = ['past_due', 'unpaid'].includes(found.subscription.status);
      return res.status(409).json({
        error: pastDue
          ? 'Your membership has an unpaid renewal. Please update your card in the Stripe billing portal, or email info@cyclecpe.com.'
          : 'You already have a paid membership. Refresh the page and use "Change your plan" instead.',
      });
    }

    const customer = found.customer || (await stripe.customers.create({ email }));
    const price = await stripe.prices.retrieve(PLAN_TO_PRICE[plan]);
    const year = easternYear();
    const amount = dollars(price.unit_amount);
    const label = PLAN_LABELS[plan];
    const metadata = {
      kind: 'membership', plan, account_email: email, membership_year: String(year),
      terms_version: TERMS_VERSION, consented_at: new Date().toISOString(),
    };

    const sameSite = origin && (ALLOWED_ORIGINS.includes(origin) || new URL(origin).host === req.headers.host);
    const site = sameSite ? origin : 'https://cyclecpe.com';

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer: customer.id,
      payment_method_types: ['card'],
      line_items: [{
        quantity: 1,
        price_data: {
          currency: price.currency,
          unit_amount: price.unit_amount,
          product_data: {
            name: `${label} — ${year} Membership`,
            description: `Access through December 31, ${year}. Renews January 1, ${year + 1} at ${amount} per year unless canceled.`,
          },
        },
      }],
      payment_intent_data: {
        setup_future_usage: 'off_session', // saves the card for the January 1 renewal
        description: `${label} — ${year} Membership`,
        receipt_email: email,
        metadata,
      },
      metadata,
      custom_text: {
        submit: {
          message: `You will be charged ${amount} today for access through December 31, ${year}. Your card will then be charged ${amount} on January 1, ${year + 1}, and every January 1 after that, until you cancel. Cancel anytime before January 1 in your account. All sales are final; no refunds.`,
        },
      },
      success_url: `${site}/?plan_success=${plan}`,
      cancel_url: `${site}/`,
      expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
    });

    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error('create-membership-checkout error:', err);
    return res.status(500).json({ error: 'We could not start checkout. Please try again, or email info@cyclecpe.com.' });
  }
}
