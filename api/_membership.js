// Shared rules for CycleCPE calendar-year memberships.
//   - A paid membership covers one calendar year (Eastern Time) at the full annual price.
//   - It renews every January 1. Nothing is ever prorated.
// Files that start with "_" are not public endpoints on Vercel.

export const IS_LIVE = (process.env.STRIPE_SECRET_KEY || '').startsWith('sk_live');

// Plans that can be bought or switched to today.
export const PLAN_TO_PRICE = IS_LIVE
  ? {
      PLUS: 'price_1UQ4iyHLYDiifWD0nUD0UD0b', // $99/yr (live)
      COMPLETE: 'price_1UQ4isHLYDiifWD0gECGf3UV', // $129/yr (live)
    }
  : {
      PLUS: 'price_1UPkG8HLYDiifWD0pUkgcorp', // $99/yr (test)
      COMPLETE: 'price_1UPkKXHLYDiifWD01rgtclTB', // $129/yr (test)
    };

// Every price that has ever mapped to a plan, including legacy ones.
export const PRICE_TO_PLAN = {
  'price_1UG2LzHLYDiifWD02VO6IRh5': 'ESSENTIALS',
  'price_1UG2KVHLYDiifWD0WY1Pc06G': 'PLUS', // old $129 price (legacy subscribers)
  'price_1UPkG8HLYDiifWD0pUkgcorp': 'PLUS', // $99 price (test mode)
  'price_1UG2L4HLYDiifWD089k4TUxW': 'COMPLETE', // old $179 price (legacy subscribers)
  'price_1UPkKXHLYDiifWD01rgtclTB': 'COMPLETE', // $129 price (test mode)
  'price_1UQ4iyHLYDiifWD0nUD0UD0b': 'PLUS', // LIVE $99 price
  'price_1UQ4isHLYDiifWD0gECGf3UV': 'COMPLETE', // LIVE $129 price
};

export const PLAN_LABELS = { FREE: 'Free', ESSENTIALS: 'EA Essentials', PLUS: 'EA Plus', COMPLETE: 'EA Complete' };
export const PLAN_RANK = { FREE: 0, ESSENTIALS: 1, PLUS: 2, COMPLETE: 3 };
export const TERMS_VERSION = '2027-01';

export const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

// The calendar year it is right now in Eastern Time.
export function easternYear(date = new Date()) {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(date));
}

// Midnight Eastern on January 1 after the given membership year, as a Stripe timestamp.
// Eastern Time is always UTC-5 on January 1.
export function renewalTimestamp(membershipYear) {
  return Date.UTC(membershipYear + 1, 0, 1, 5, 0, 0) / 1000;
}

export function longDate(unixSeconds) {
  return new Date(unixSeconds * 1000).toLocaleDateString('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: 'long', day: 'numeric',
  });
}

// Newer Stripe API versions moved current_period_end onto the subscription item.
export function periodEnd(subscription) {
  return subscription.current_period_end ?? subscription.items?.data?.[0]?.current_period_end ?? null;
}

// Renewal on January 1 means access runs through December 31.
export const lastAccessDate = (subscription) => longDate(periodEnd(subscription) - 1);

// The plan a member can use today. After a downgrade, Stripe already holds the lower price for
// the next renewal, but the member keeps the higher plan until the period they paid for ends.
export function accessPlan(subscription) {
  const { access_plan: plan, access_until: until } = subscription.metadata || {};
  if (plan && until === String(periodEnd(subscription))) return plan;
  return PRICE_TO_PLAN[subscription.items.data[0]?.price?.id];
}

// Finds the membership subscription for an email. Members whose renewal date was moved to
// January 1, 2028 show as "trialing" in Stripe, so that status counts as a paid membership.
export async function findMembership(stripe, email) {
  const customers = await stripe.customers.list({ email: email.toLowerCase(), limit: 100 });
  let pastDue = null;
  for (const customer of customers.data) {
    const subs = await stripe.subscriptions.list({ customer: customer.id, status: 'all', limit: 100 });
    for (const subscription of subs.data) {
      if (!PRICE_TO_PLAN[subscription.items.data[0]?.price?.id]) continue;
      if (subscription.status === 'active' || subscription.status === 'trialing') return { customer, subscription };
      if (subscription.status === 'past_due' || subscription.status === 'unpaid') pastDue = pastDue || { customer, subscription };
    }
  }
  return pastDue || { customer: customers.data[0] || null, subscription: null };
}

const SIGNATURE = '<p>— The CycleCPE Team<br>CycleCPE LLC · 7000 Palmetto Park Rd, Ste 210, Boca Raton, FL 33433</p>';

// Sends one email. Returns true only if SendGrid accepted it.
export async function sendEmail({ to, subject, html, fromName = 'CycleCPE', signature = true }) {
  try {
    const recipients = Array.from(new Set(to.filter(Boolean).map((e) => e.toLowerCase())));
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: recipients.map((email) => ({ email })) }],
        from: { email: 'info@cyclecpe.com', name: fromName },
        subject,
        content: [{
          type: 'text/html',
          value: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1a1a1a;">${html}${signature ? SIGNATURE : ''}</div>`,
        }],
      }),
    });
    if (!res.ok) { console.error('SendGrid error:', subject, await res.text()); return false; }
    return true;
  } catch (err) {
    console.error('SendGrid exception:', subject, err);
    return false;
  }
}

export const alertAdmin = (subject, message) =>
  sendEmail({ to: ['info@cyclecpe.com'], subject: `⚠️ CycleCPE Alert: ${subject}`, html: `<p>${message}</p>`, fromName: 'CycleCPE Alerts', signature: false });

export const HOW_TO_CANCEL =
  'To stop the renewal, log in at <a href="https://cyclecpe.com">cyclecpe.com</a>, open the Practitioner Tool tab, go to Part 2 (Subscription &amp; Membership Management) and choose Free, or email info@cyclecpe.com, before January 1. You keep full access through December 31.';
