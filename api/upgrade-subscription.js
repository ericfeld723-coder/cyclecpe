import Stripe from 'stripe';
import { getAuthedEmail, rateLimit, clientIp, ADMIN_EMAIL } from './_auth.js';
import {
  PLAN_TO_PRICE, PRICE_TO_PLAN, PLAN_LABELS, PLAN_RANK, dollars, longDate, periodEnd, lastAccessDate, accessPlan,
  findMembership, sendEmail, alertAdmin, HOW_TO_CANCEL,
} from './_membership.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Plan-change rules. The January 1 renewal date never moves and nothing is prorated:
//   Upgrade   -> charge the full price difference now, switch right away.
//   Downgrade -> keep the current plan through December 31; renew at the lower price. No credit.
//   Free      -> stop the renewal; access continues through December 31; no refund.
export default async function handler(req, res) {
  const ALLOWED_ORIGINS = ['https://cyclecpe.com', 'https://www.cyclecpe.com', 'https://cyclecpe.vercel.app'];
  if (req.headers.origin && ALLOWED_ORIGINS.includes(req.headers.origin)) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  // Only a logged-in user may change a plan, and only their own (the admin may change any).
  const authedEmail = await getAuthedEmail(req);
  if (!authedEmail) return res.status(401).json({ error: 'Please log in again to change your plan.' });
  if (!rateLimit('plan:' + authedEmail, 10, 60 * 60 * 1000) || !rateLimit('planip:' + clientIp(req), 30, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many plan changes. Please try again later.' });
  }

  const { newPlan, requestId } = req.body || {};
  const email = String(req.body?.email || '').toLowerCase();
  if (email && authedEmail !== email && authedEmail !== ADMIN_EMAIL) {
    return res.status(403).json({ error: 'You can only change your own plan.' });
  }
  if (!email || !newPlan || (newPlan !== 'FREE' && !Object.hasOwn(PLAN_TO_PRICE, String(newPlan)))) {
    return res.status(400).json({ error: 'A valid email and newPlan (FREE, PLUS, or COMPLETE) are required.' });
  }
  // One ID per confirmed change, so a double-click can never charge twice.
  const changeId = /^[\w-]{8,64}$/.test(String(requestId || '')) ? requestId : `srv-${Date.now()}`;

  try {
    const { customer, subscription } = await findMembership(stripe, email);
    if (!subscription) {
      return res.status(404).json({ error: 'No active membership found for this account. Please purchase a plan first.' });
    }
    if (['past_due', 'unpaid'].includes(subscription.status) && newPlan !== 'FREE') {
      return res.status(409).json({ error: 'Your membership has an unpaid renewal. Please update your card in the Stripe billing portal first.' });
    }

    const item = subscription.items.data[0];
    const currentPlan = accessPlan(subscription); // what they can use today
    const renewalPlan = PRICE_TO_PLAN[item.price.id]; // what they renew as
    const lastDay = lastAccessDate(subscription);
    const renewsOn = longDate(periodEnd(subscription));
    const ending = subscription.cancel_at_period_end;

    if (newPlan === 'FREE') {
      if (!ending) {
        await stripe.subscriptions.update(subscription.id, { cancel_at_period_end: true });
        await sendEmail({
          to: [email, 'info@cyclecpe.com'],
          subject: 'Your CycleCPE membership will not renew',
          html: `<p>Hi there,</p><p>Your ${PLAN_LABELS[currentPlan]} membership is set to end on <strong>${lastDay}</strong>. You keep full access until then, and you will not be charged again. After that your account switches to the Free plan, and your certificates and ledger remain available.</p><p>As stated in our Terms of Service, membership fees are not refunded.</p><p>Changed your mind? Choose your plan again in the Practitioner Tool tab before that date.</p>`,
        });
      }
      return res.status(200).json({
        message: `Your membership will not renew. You keep full access through ${lastDay}, then your account switches to Free. No refund is issued.`,
        endsAt: new Date(periodEnd(subscription) * 1000).toISOString(),
      });
    }

    // Choosing the plan they already renew as: nothing to do, or turn renewal back on.
    if (newPlan === renewalPlan) {
      if (!ending) {
        return res.status(200).json({
          message: currentPlan === renewalPlan
            ? 'You are already on this plan. No change needed.'
            : `This change is already scheduled. You keep ${PLAN_LABELS[currentPlan]} through ${lastDay} and renew as ${PLAN_LABELS[renewalPlan]} on ${renewsOn}.`,
        });
      }
      await stripe.subscriptions.update(subscription.id, { cancel_at_period_end: false });
      return finish({
        subject: 'Your CycleCPE membership will renew',
        text: `Automatic renewal is back on. Your membership renews on ${renewsOn} as ${PLAN_LABELS[renewalPlan]} at ${dollars(item.price.unit_amount)} per year.`,
      });
    }

    const newPrice = await stripe.prices.retrieve(PLAN_TO_PRICE[newPlan]);

    // Changing their mind about a scheduled downgrade. They already paid for this plan, so no charge.
    if (newPlan === currentPlan) {
      await stripe.subscriptions.update(subscription.id, {
        items: [{ id: item.id, price: newPrice.id }], proration_behavior: 'none', cancel_at_period_end: false,
        metadata: { access_plan: '', access_until: '' },
      });
      return finish({
        subject: `Your CycleCPE plan stays ${PLAN_LABELS[newPlan]}`,
        text: `Your scheduled downgrade is canceled and nothing was charged today. Your ${PLAN_LABELS[newPlan]} membership renews on ${renewsOn} at ${dollars(newPrice.unit_amount)} per year.`,
      });
    }

    // Downgrade: Stripe will bill the lower price at renewal. accessPlan() keeps the current plan until then.
    if (PLAN_RANK[newPlan] < PLAN_RANK[currentPlan]) {
      if (ending) {
        return res.status(409).json({ error: `Your membership is already set to end on ${lastDay}, so there is nothing to downgrade. Turn renewal back on first if you want to renew on a lower plan.` });
      }
      await stripe.subscriptions.update(subscription.id, {
        items: [{ id: item.id, price: newPrice.id }], proration_behavior: 'none',
        metadata: { access_plan: currentPlan, access_until: String(periodEnd(subscription)) },
      });
      return finish({
        subject: `Your CycleCPE plan will change on ${renewsOn}`,
        text: `You keep ${PLAN_LABELS[currentPlan]} through ${lastDay}. On ${renewsOn} your membership renews as ${PLAN_LABELS[newPlan]} at ${dollars(newPrice.unit_amount)} per year. No refund or credit applies to the current year.`,
      });
    }

    // Upgrade: collect the difference first. The plan changes only if the payment succeeds.
    const difference = Math.max(0, newPrice.unit_amount - item.price.unit_amount);
    if (difference > 0) {
      const paid = await chargeDifference({ customer, subscription, amount: difference, currency: newPrice.currency, newPlan, changeId });
      if (!paid) {
        return res.status(402).json({ error: 'Your card was declined, so your plan was not changed. Update your card in the Stripe billing portal and try again.' });
      }
    }
    try {
      await stripe.subscriptions.update(
        subscription.id,
        { items: [{ id: item.id, price: newPrice.id }], proration_behavior: 'none', metadata: { access_plan: '', access_until: '' } },
        { idempotencyKey: `${changeId}-swap` }
      );
    } catch (err) {
      if (!difference) throw err;
      await alertAdmin('Upgrade needs attention', `${email} paid ${dollars(difference)} to upgrade to ${PLAN_LABELS[newPlan]}, but the plan switch failed: ${err.message}. Please switch subscription ${subscription.id} by hand in Stripe with no proration.`);
      return res.status(500).json({ error: 'Your payment went through, but we could not finish the switch. Our team has been alerted and will complete it for you. Please do not pay again.' });
    }
    return finish({
      subject: `Your CycleCPE plan is now ${PLAN_LABELS[newPlan]}`,
      text: `You are now on ${PLAN_LABELS[newPlan]}. We charged ${dollars(difference)}, the difference between the two plans. ${ending
        ? `Your membership is still set to end on ${lastDay} and will not renew.`
        : `Your renewal date has not changed: ${renewsOn}, at ${dollars(newPrice.unit_amount)} per year.`}`,
      renews: !ending,
    });

    // Emails the member the same message they see on screen.
    async function finish({ subject, text, renews = true }) {
      await sendEmail({
        to: [email, 'info@cyclecpe.com'],
        subject,
        html: `<p>Hi there,</p><p>${text}</p>${renews ? `<p>${HOW_TO_CANCEL}</p>` : ''}`,
      });
      return res.status(200).json({ message: text });
    }
  } catch (err) {
    console.error('upgrade-subscription error:', err);
    return res.status(500).json({ error: 'We could not change your plan. Please try again, or email info@cyclecpe.com.' });
  }
}

// Bills one flat amount to the member's saved card.
async function chargeDifference({ customer, subscription, amount, currency, newPlan, changeId }) {
  const invoice = await stripe.invoices.create(
    {
      customer: customer.id,
      collection_method: 'charge_automatically',
      auto_advance: false, // no automatic retries if the card is declined
      pending_invoice_items_behavior: 'exclude',
      ...(subscription.default_payment_method ? { default_payment_method: idOf(subscription.default_payment_method) } : {}),
      metadata: { kind: 'plan_upgrade', subscription: subscription.id, new_plan: newPlan },
    },
    { idempotencyKey: `${changeId}-invoice` }
  );
  await stripe.invoiceItems.create(
    { customer: customer.id, invoice: invoice.id, amount, currency, description: `Upgrade to ${PLAN_LABELS[newPlan]} (price difference)` },
    { idempotencyKey: `${changeId}-item` }
  );
  try {
    const finalized = await stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: false });
    if (finalized.status === 'paid') return true;
    const result = await stripe.invoices.pay(invoice.id, { off_session: true });
    if (result.status === 'paid') return true;
  } catch (err) {
    console.error('Upgrade charge failed:', err.message);
  }
  const latest = await stripe.invoices.retrieve(invoice.id);
  if (latest.status === 'paid') return true;
  if (latest.status === 'open') await stripe.invoices.voidInvoice(invoice.id);
  return false;
}

const idOf = (ref) => (typeof ref === 'string' ? ref : ref.id);
