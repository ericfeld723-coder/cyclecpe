import Stripe from 'stripe';
import { PRICE_TO_PLAN, PLAN_LABELS, dollars, longDate, periodEnd, lastAccessDate, accessPlan, sendEmail, alertAdmin, HOW_TO_CANCEL } from './_membership.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const DAY = 24 * 60 * 60;

// Emails each member 30 to 60 days before renewal. Vercel runs it daily November 8-30.
// Each member gets one notice per renewal, because the date is recorded on the subscription,
// so running it again never sends a duplicate.
export default async function handler(req, res) {
  if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const now = Math.floor(Date.now() / 1000);
  let sent = 0;
  const failed = [];

  for (const status of ['active', 'trialing']) {
    for await (const sub of stripe.subscriptions.list({ status, limit: 100, expand: ['data.customer'] })) {
      const price = sub.items.data[0]?.price;
      const plan = PRICE_TO_PLAN[price?.id];
      const end = periodEnd(sub);
      if (!plan || !end || sub.cancel_at_period_end || !sub.customer?.email) continue;
      if (end - now < 30 * DAY || end - now > 60 * DAY) continue;
      if (sub.metadata?.renewal_notice_for === String(end)) continue;

      const credit = Math.min(Math.max(0, -(sub.customer.balance || 0)), price.unit_amount);
      const ok = await sendEmail({
        to: [sub.customer.email],
        subject: `Your CycleCPE membership renews ${longDate(end)}`,
        html: `<p>Hi there,</p><p>Your ${PLAN_LABELS[accessPlan(sub)]} membership runs through <strong>${lastAccessDate(sub)}</strong>. <strong>It will automatically renew on ${longDate(end)}${accessPlan(sub) === plan ? '' : ` as ${PLAN_LABELS[plan]}, the plan you chose,`} for ${dollars(price.unit_amount - credit)}${credit ? ` (${dollars(price.unit_amount)} less your ${dollars(credit)} credit)` : ''} unless you cancel first.</strong> It then renews every January 1 at the annual price.</p><p>You do not need to do anything to keep your membership.</p><p>${HOW_TO_CANCEL} Renewal charges are not refundable.</p>`,
      });
      if (ok) {
        await stripe.subscriptions.update(sub.id, { metadata: { renewal_notice_for: String(end) } });
        sent += 1;
      } else failed.push(sub.customer.email);
    }
  }
  if (failed.length) await alertAdmin('Renewal notices failed', `These members did not get a renewal notice today: ${failed.join(', ')}. It will try again tomorrow through November 30.`);
  return res.status(200).json({ sent, failed: failed.length });
}
