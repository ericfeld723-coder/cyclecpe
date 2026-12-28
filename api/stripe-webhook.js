import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import {
  PLAN_TO_PRICE, PRICE_TO_PLAN, PLAN_LABELS, dollars, easternYear, renewalTimestamp, accessPlan, findMembership, sendEmail, alertAdmin, HOW_TO_CANCEL,
} from './_membership.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export const config = { api: { bodyParser: false } };

function buffer(readable) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    readable.on('data', (c) => chunks.push(c));
    readable.on('end', () => resolve(Buffer.concat(chunks)));
    readable.on('error', reject);
  });
}

async function setPlanForEmail(email, plan) {
  if (!email || !plan) return false;
  const { error } = await supabase.from('practitioner_plans').upsert({
    email: email.toLowerCase(),
    plan,
    updated_at: new Date().toISOString(),
  });
  if (error) console.error('Supabase plan upsert error:', error);
  else console.log(`Plan updated: ${email} -> ${plan}`);
  return !error;
}

const PLAN_NAMES = { ESSENTIALS: 'EA Essentials ($79/year)', PLUS: 'EA Plus ($99/year)', COMPLETE: 'EA Complete ($129/year)' };

// Sends a plan confirmation email — separate from Stripe's own payment receipt — covering
// any path that lands on a paid plan (new subscription, upgrade, or downgrade).
// Sends a quick internal alert straight to info@cyclecpe.com for events that need human
// attention — a failed payment or an issued refund — rather than leaving these to be
// discovered only by someone happening to check Stripe or Supabase later.
async function sendAdminAlertEmail(subject, message) {
  try {
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: 'info@cyclecpe.com' }] }],
        from: { email: 'info@cyclecpe.com', name: 'CycleCPE Alerts' },
        subject: `⚠️ CycleCPE Alert: ${subject}`,
        content: [{ type: 'text/html', value: `<p>${message}</p>` }],
      }),
    });
    if (!res.ok) console.error('sendAdminAlertEmail SendGrid error:', await res.text());
  } catch (err) {
    console.error('sendAdminAlertEmail exception:', err);
  }
}

async function sendPlanConfirmationEmail(email, plan) {
  if (!email || !PLAN_NAMES[plan]) return;
  try {
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1a1a1a;">
        <p>Hi there,</p>
        <p>This confirms your CycleCPE membership is now active on the <strong>${PLAN_NAMES[plan]}</strong> plan.</p>
        <p>You can review or change your plan anytime from the Practitioner Tool tab in your CycleCPE account.</p>
        <p>Questions? Reach us anytime at info@cyclecpe.com.</p>
        <p>— The CycleCPE Team<br>CycleCPE LLC · 7000 Palmetto Park Rd, Ste 210, Boca Raton, FL 33433</p>
      </div>`;

    const uniqueRecipients = Array.from(new Set([email.toLowerCase(), 'info@cyclecpe.com']));

    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [{ to: uniqueRecipients.map((e) => ({ email: e })) }],
        from: { email: 'info@cyclecpe.com', name: 'CycleCPE' },
        subject: `Your CycleCPE Plan Confirmation — ${PLAN_NAMES[plan]}`,
        content: [{ type: 'text/html', value: html }],
      }),
    });
    if (!res.ok) console.error('sendPlanConfirmationEmail SendGrid error:', await res.text());
  } catch (err) {
    console.error('sendPlanConfirmationEmail exception:', err);
  }
}

const COURSE_TITLES = {"ethics": {"t": "Practicing Under Circular 230", "h": 1}, "s-corp": {"t": "S Corporation Elections, Reasonable Compensation, and Shareholder Basis", "h": 2}, "estate-gift": {"t": "Estate & Gift Tax Planning Under OBBBA", "h": 1}, "biz-incentives": {"t": "Business Cost Recovery & Investment Incentives", "h": 1}, "qrp": {"t": "Qualified Retirement Plan Matters", "h": 1}, "partnership-tax": {"t": "Partnership Taxation Fundamentals", "h": 1}, "like-kind-exchanges": {"t": "Like-Kind Exchanges & Real Estate Taxation", "h": 1}, "digital-assets": {"t": "2026 Digital Assets & Information Reporting Update", "h": 1}, "simple-sep-design": {"t": "SIMPLE & SEP Plan Design for Small Business", "h": 1}, "tax-update": {"t": "2026 Federal Tax Law Update", "h": 2}, "see-prep": {"t": "Special Enrollment Examination Prep", "h": 2}, "aftr": {"t": "Annual Federal Tax Refresher", "h": 6}, "individual-credits-deep-dive": {"t": "2026 Individual Credits & Provisions Deep Dive", "h": 4}, "business-depreciation-update": {"t": "Business Entity & Depreciation Law Update", "h": 4}, "circular-230-case-studies": {"t": "Circular 230 in Practice: Case Studies & Scenarios", "h": 4}, "preparer-penalties-enforcement": {"t": "Preparer Penalties & IRS Enforcement Priorities", "h": 4}, "trust-estate-income-tax": {"t": "Trust & Estate Income Taxation (Form 1041)", "h": 4}, "multistate-nexus": {"t": "Multistate Taxation & Nexus Fundamentals", "h": 4}, "fbar-fatca-reporting": {"t": "International Information Reporting: FBAR & FATCA", "h": 4}, "defined-benefit-plans": {"t": "Defined Benefit & Cash Balance Plan Design", "h": 4}, "ira-rollovers-conversions": {"t": "IRA Rollovers, Conversions, and Beneficiary Planning", "h": 4}, "data-security-safeguards": {"t": "Data Security & Safeguards Obligations for Tax Practices", "h": 4}};

async function sendCoursePurchaseEmail(email, slug, amountCents) {
  if (!email || !slug) return;
  try {
    const course = COURSE_TITLES[slug];
    const title = course ? course.t : slug;
    const hours = course ? `${course.h} CE hour${course.h === 1 ? '' : 's'}` : '';
    const amount = typeof amountCents === 'number' ? `$${(amountCents / 100).toFixed(2)}` : '';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1a1a1a;">
        <p>Hi there,</p>
        <p>Thank you for your purchase. This confirms you now have access to the following CycleCPE course:</p>
        <p style="margin:12px 0;"><strong>${title}</strong>${hours ? `<br>${hours}` : ''}${amount ? `<br>Amount paid: ${amount}` : ''}</p>
        <p>Log in to your CycleCPE account and open the course from the catalog to begin. Once you pass the exam, your certificate is emailed to you automatically and added to your CPE ledger.</p>
        <p>Questions? Reach us anytime at info@cyclecpe.com.</p>
        <p>— The CycleCPE Team<br>CycleCPE LLC · 7000 Palmetto Park Rd, Ste 210, Boca Raton, FL 33433</p>
      </div>`;
    const uniqueRecipients = Array.from(new Set([email.toLowerCase(), 'info@cyclecpe.com']));
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: uniqueRecipients.map((e) => ({ email: e })) }],
        from: { email: 'info@cyclecpe.com', name: 'CycleCPE' },
        subject: `Your CycleCPE Course Purchase — ${title}`,
        content: [{ type: 'text/html', value: html }],
      }),
    });
    if (!res.ok) console.error('sendCoursePurchaseEmail SendGrid error:', await res.text());
  } catch (err) {
    console.error('sendCoursePurchaseEmail exception:', err);
  }
}

async function recordCoursePurchase(email, slug) {
  if (!email || !slug) return;
  const { error } = await supabase.from('course_purchases').upsert({
    email: email.toLowerCase(),
    slug,
    purchased_at: new Date().toISOString(),
  });
  if (error) console.error('Supabase course purchase upsert error:', error);
  else console.log(`Course purchase recorded: ${email} -> ${slug}`);
}

// Ensures one email never ends up with more than one active subscription. Only called
// right after a brand-new subscription is created via checkout — this does NOT touch
// upgrades/downgrades/cancels/resumes on an existing subscription, since those modify the
// same subscription object rather than creating a new one, so they're never affected.
async function enforceSingleSubscriptionPerCustomer(customerId, newSubscriptionId) {
  try {
    const subscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: 'active',
      limit: 100,
    });

    const others = subscriptions.data.filter((s) => s.id !== newSubscriptionId);
    if (!others.length) return;

    for (const old of others) {
      await stripe.subscriptions.cancel(old.id);
      console.log(`Canceled duplicate subscription ${old.id} for customer ${customerId} (kept ${newSubscriptionId})`);
    }
  } catch (err) {
    console.error('enforceSingleSubscriptionPerCustomer error:', err);
  }
}


// Course price (in cents) by credit hours; the amount actually paid (before any promo code) must cover the
// course being unlocked, so someone cannot pay for a 1-hour course and unlock a 6-hour one by editing the link.
const COURSE_HOURS = {"ethics": 1, "s-corp": 2, "estate-gift": 1, "biz-incentives": 1, "qrp": 1, "partnership-tax": 1, "like-kind-exchanges": 1, "digital-assets": 1, "simple-sep-design": 1, "tax-update": 2, "see-prep": 2, "aftr": 6, "individual-credits-deep-dive": 4, "business-depreciation-update": 4, "circular-230-case-studies": 4, "preparer-penalties-enforcement": 4, "trust-estate-income-tax": 4, "multistate-nexus": 4, "fbar-fatca-reporting": 4, "defined-benefit-plans": 4, "ira-rollovers-conversions": 4, "data-security-safeguards": 4};
const PRICE_CENTS_BY_HOURS = { 1: 900, 2: 1500, 4: 2500, 6: 3500 };

// A calendar-year membership was just paid in full. Create the subscription that charges the
// full annual price on January 1 and every January 1 after that. Until then Stripe bills $0.
// Throws on failure so Stripe resends the event; every step is safe to repeat.
async function activateMembership(session) {
  const { plan, account_email: email } = session.metadata;
  const existing = await findMembership(stripe, email);

  if (existing.subscription && existing.subscription.metadata?.checkout_session !== session.id) {
    // Paid twice (for example, from two browser tabs). Keep the first membership.
    await alertAdmin('Duplicate membership payment', `${email} paid ${dollars(session.amount_total)} but already has membership ${existing.subscription.id}. No second membership was created. Please refund payment ${session.payment_intent} in Stripe.`);
    return;
  }

  // If the payment lands just after midnight on January 1, the member gets the new year.
  const year = Math.max(Number(session.metadata.membership_year), easternYear());
  const renewsAt = renewalTimestamp(year);

  if (!existing.subscription) {
    const payment = await stripe.paymentIntents.retrieve(session.payment_intent);
    await stripe.subscriptions.create(
      {
        customer: session.customer,
        items: [{ price: PLAN_TO_PRICE[plan] }],
        default_payment_method: payment.payment_method,
        billing_cycle_anchor: renewsAt,
        proration_behavior: 'none',
        off_session: true,
        metadata: { checkout_session: session.id, first_membership_year: String(year), terms_version: session.metadata.terms_version, consented_at: session.metadata.consented_at },
      },
      { idempotencyKey: `membership-${session.id}` }
    );
  }
  if (!(await setPlanForEmail(email, plan))) throw new Error(`Could not save plan for ${email}`);

  const price = dollars(session.amount_total);
  await sendEmail({
    to: [email, 'info@cyclecpe.com'],
    subject: `Your CycleCPE membership is active — ${PLAN_LABELS[plan]}`,
    html: `<p>Hi there,</p>
      <p>Thank you for joining CycleCPE. Your <strong>${PLAN_LABELS[plan]}</strong> membership is active.</p>
      <ul>
        <li><strong>Paid today:</strong> ${price}</li>
        <li><strong>Access through:</strong> December 31, ${year}</li>
        <li><strong>Automatic renewal:</strong> ${price} on January 1, ${year + 1}, and every January 1 after that, until you cancel</li>
        <li><strong>Refunds:</strong> all sales are final, as stated in our Terms of Service</li>
      </ul>
      <p>${HOW_TO_CANCEL}</p>
      <p>Questions? Reach us anytime at info@cyclecpe.com.</p>`,
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const sig = req.headers['stripe-signature'];
  const rawBody = await buffer(req);

  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;

      if (session.metadata?.kind === 'membership') {
        if (session.payment_status !== 'paid') return res.status(200).json({ received: true, skipped: 'not_paid' });
        try {
          await activateMembership(session);
          return res.status(200).json({ received: true });
        } catch (err) {
          console.error('Membership activation error:', err);
          await alertAdmin('Membership activation failed', `${session.metadata.account_email} paid ${dollars(session.amount_total)} but setup failed: ${err.message}. Stripe will retry automatically. Checkout session: ${session.id}`);
          return res.status(500).json({ error: 'activation_failed' });
        }
      }

      const email = session.customer_details?.email;
      const lineItems = await stripe.checkout.sessions.listLineItems(session.id);
      const priceId = lineItems.data[0]?.price?.id;
      const plan = PRICE_TO_PLAN[priceId];

      if (plan) {
        // A membership plan purchase — make sure this is now the ONLY active
        // subscription for this customer before recording the plan.
        if (session.subscription && session.customer) {
          await enforceSingleSubscriptionPerCustomer(session.customer, session.subscription);
        }
        await setPlanForEmail(email, plan);
        await sendPlanConfirmationEmail(email, plan);
      } else if (session.client_reference_id) {
        const slug = session.client_reference_id;
        const needed = PRICE_CENTS_BY_HOURS[COURSE_HOURS[slug]];
        const paid = session.amount_subtotal != null ? session.amount_subtotal : session.amount_total;
        if (!needed || paid < needed) {
          console.error('Course purchase rejected: amount does not cover course', { slug, paid, needed, email });
          return res.status(200).json({ received: true, skipped: 'amount_mismatch' });
        }
        await recordCoursePurchase(email, session.client_reference_id);
        await sendCoursePurchaseEmail(email, session.client_reference_id, session.amount_total);
      }
    }

    if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.created') {
      const subscription = event.data.object;
      const plan = accessPlan(subscription);
      if (plan) {
        const customer = await stripe.customers.retrieve(subscription.customer);
        await setPlanForEmail(customer.email, plan);
      }
    }

    if (event.type === 'customer.subscription.deleted') {
      const subscription = event.data.object;
      const customer = await stripe.customers.retrieve(subscription.customer);
      await setPlanForEmail(customer.email, 'FREE');
    }

    // A charge failed to renew — flag it so it's visible in Supabase, and alert
    // info@cyclecpe.com directly rather than leaving this to be discovered later.
    // A declined upgrade is not a failed renewal: the member keeps their current plan.
    if (event.type === 'invoice.payment_failed' && event.data.object.metadata?.kind !== 'plan_upgrade') {
      const invoice = event.data.object;
      const customer = await stripe.customers.retrieve(invoice.customer);
      await supabase.from('practitioner_plans').upsert({
        email: (customer.email || '').toLowerCase(),
        past_due: true,
        updated_at: new Date().toISOString(),
      });
      await sendAdminAlertEmail(
        'Payment Failed',
        `A payment failed for ${customer.email}. Amount: $${(invoice.amount_due / 100).toFixed(2)}. Stripe will retry automatically per your dunning settings; if it continues failing, this subscription may become past_due or eventually cancel.`
      );
    }

    // Clears the past_due flag once a retried payment actually succeeds.
    if (event.type === 'invoice.payment_succeeded') {
      const invoice = event.data.object;
      if (invoice.billing_reason === 'subscription_cycle' || invoice.billing_reason === 'subscription_update') {
        const customer = await stripe.customers.retrieve(invoice.customer);
        await supabase.from('practitioner_plans').upsert({
          email: (customer.email || '').toLowerCase(),
          past_due: false,
          updated_at: new Date().toISOString(),
        });
      }
    }

    // A charge was refunded. A full refund of a membership ends it, including the January 1
    // renewal. Any other refund (a course, an upgrade difference, a partial or duplicate
    // payment) leaves the member's plan alone.
    if (event.type === 'charge.refunded') {
      const charge = event.data.object;
      if (charge.customer) {
        const customer = await stripe.customers.retrieve(charge.customer);
        const isMembership = charge.metadata?.kind === 'membership' || (charge.description || '').startsWith('Subscription');
        let outcome = 'Their plan was not changed.';
        if (isMembership && charge.refunded && customer.email) {
          const { subscription } = await findMembership(stripe, customer.email);
          const paidWith = subscription?.metadata?.checkout_session;
          let isThisMembership = !!subscription;
          if (paidWith && charge.metadata?.kind === 'membership') {
            const session = await stripe.checkout.sessions.retrieve(paidWith);
            isThisMembership = session.payment_intent === charge.payment_intent;
          }
          if (isThisMembership) {
            await stripe.subscriptions.cancel(subscription.id);
            await setPlanForEmail(customer.email, 'FREE');
            outcome = 'Their membership was canceled and their plan is now FREE.';
          }
        }
        await sendAdminAlertEmail(
          'Refund Issued',
          `A refund of $${(charge.amount_refunded / 100).toFixed(2)} was issued for ${customer.email}. ${outcome}`
        );
      }
    }
  } catch (err) {
    console.error('Webhook handler error:', err);
  }

  return res.status(200).json({ received: true });
}
