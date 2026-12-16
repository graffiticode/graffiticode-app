import { NextApiRequest, NextApiResponse } from 'next';
import Stripe from 'stripe';
import { getFirestore } from '@graffiticode-app/core/utils/db/index';
import { initFreeAccess } from '@graffiticode-app/core/lib/subscription-sync';
import { STRIPE_API_VERSION, stripeBasePriceId, stripeMeterPriceId, getPlan, defaultOverageCapUsd, type PlanId, type BillingInterval } from '@graffiticode-app/core/lib/plans-config';
import { emitEvent, actor } from '@graffiticode-app/core/lib/funnel-events';
import { requireUser } from '../../../lib/api-auth';
import { withInstallation } from "../../../lib/with-installation";
import { CustomerLockBusy, LeaseLost, firestoreCustomerLock } from '../../../lib/billing-customer-lock';
import { createReservedCheckoutSession } from '../../../lib/billing-purchase';

// Initialize Stripe only if secret key is available
let stripe: Stripe | null = null;
if (process.env.STRIPE_SECRET_KEY) {
  stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
    apiVersion: STRIPE_API_VERSION,
  });
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const auth = await requireUser(req);
    if (!auth) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const userId = auth.uid;
    const { planId, interval, overageLimitUsd } = req.body;

    // uid omitted deliberately: these uids are wallet addresses, and the
    // privacy contract keeps them out of the logs (see hashUid in funnel-events).
    console.log('Create checkout session request:', { planId, interval, overageLimitUsd });

    if (!planId || !interval) {
      return res.status(400).json({ error: 'Missing required parameters' });
    }

    // Bronze is monthly only and starts with an overage spend cap.
    const planConfig = getPlan(planId);
    const isPayAsYouGoEnrollment = planConfig.hardCap && planConfig.overageRatePerItem != null;
    const effectiveInterval: BillingInterval = isPayAsYouGoEnrollment
      ? 'monthly'
      : (interval as BillingInterval);

    // No cap sent means the plan's default overage cap.
    let enrollmentCapUsd: number | null = null;
    if (isPayAsYouGoEnrollment) {
      const usd = overageLimitUsd == null || overageLimitUsd === ''
        ? defaultOverageCapUsd(planId)
        : Number(overageLimitUsd);
      if (usd == null || !Number.isFinite(usd) || usd <= 0) {
        return res.status(400).json({
          error: 'Invalid monthly spend cap',
          details: 'Pass overageLimitUsd as a positive dollar amount, or omit it for the default.',
        });
      }
      enrollmentCapUsd = usd;
    }

    // Validate Stripe configuration
    if (!stripe) {
      console.error('STRIPE_SECRET_KEY is not configured');
      return res.status(500).json({ error: 'Payment system not configured. Please contact support.' });
    }

    // Get or create Stripe customer for user
    const db = getFirestore();
    const userDoc = await db.collection('users').doc(userId).get();

    if (!userDoc.exists) {
      return res.status(404).json({ error: 'User not found' });
    }

    const userData = userDoc.data();
    let stripeCustomerId = userData?.stripeCustomerId;

    // Verify if existing customer ID is valid in current mode
    if (stripeCustomerId) {
      try {
        await stripe.customers.retrieve(stripeCustomerId);
      } catch (error: any) {
        if (error.code === 'resource_missing') {
          console.log(`Customer ${stripeCustomerId} doesn't exist in current Stripe mode, creating new...`);
          stripeCustomerId = null;
          // Clear the invalid customer ID
          await db.collection('users').doc(userId).update({
            stripeCustomerId: null
          });
        } else {
          throw error;
        }
      }
    }

    // Create Stripe customer if doesn't exist
    if (!stripeCustomerId) {
      const customer = await stripe.customers.create({
        metadata: {
          userId: userId,
        },
        email: userData?.email,
        name: userData?.name,
      });

      stripeCustomerId = customer.id;

      // Save Stripe customer ID to user document
      await db.collection('users').doc(userId).update({
        stripeCustomerId,
      });
      // A customer exists before any payment: the account starts Free, and only a
      // verified subscription makes it paid (subscription-sync.ts).
      await initFreeAccess(userId);
    }

    // Get the appropriate price ID
    const priceId = stripeBasePriceId(planId as PlanId, effectiveInterval);

    console.log('Price ID mapping:', { planId, interval: effectiveInterval, priceId });

    // Check if price IDs are still placeholders
    if (!priceId || priceId === 'undefined' || priceId.includes('TEST_')) {
      console.error('Price IDs not configured. Please create products in Stripe TEST dashboard first.');
      return res.status(503).json({
        error: 'Payment system configuration incomplete',
        details: 'Stripe products have not been created yet. Please create Pro and Max products in your Stripe TEST dashboard and update the price IDs in .env.local',
        instruction: 'Go to https://dashboard.stripe.com/test/products to create products',
        currentPriceId: priceId
      });
    }

    if (!priceId.startsWith('price_')) {
      console.error('Invalid price ID format:', { planId, interval, priceId });
      return res.status(400).json({
        error: 'Invalid price configuration',
        details: 'Price ID must start with "price_"'
      });
    }

    // Get customer's default payment method if exists
    let defaultPaymentMethod = null;
    if (stripeCustomerId) {
      const customer = await stripe.customers.retrieve(stripeCustomerId) as Stripe.Customer;
      defaultPaymentMethod = customer.invoice_settings?.default_payment_method;
    }

    // Subscription line items: the flat base price (billed in advance) plus,
    // when the tier has one, its metered overage price (billed in arrears). The
    // metered line carries no quantity — usage is reported via meter events.
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
      { price: priceId, quantity: 1 },
    ];
    const meterPriceId = stripeMeterPriceId(planId as PlanId);
    if (isPayAsYouGoEnrollment && !meterPriceId) {
      return res.status(500).json({ error: 'Monthly Bronze overage pricing is not configured.' });
    }
    if (meterPriceId) {
      lineItems.push({ price: meterPriceId });
    }

    // Create checkout session for NEW subscriptions only
    const sessionConfig: Stripe.Checkout.SessionCreateParams = {
      customer: stripeCustomerId,
      payment_method_types: ['card'],
      line_items: lineItems,
      mode: 'subscription',
      success_url: `${process.env.NEXT_PUBLIC_URL}/billing?session_id={CHECKOUT_SESSION_ID}&success=true`,
      cancel_url: `${process.env.NEXT_PUBLIC_URL}/billing?canceled=true`,
      // Allow modifying quantities, promo codes, etc
      allow_promotion_codes: true,
      billing_address_collection: 'auto',
      // Save the payment method for future invoices.
      payment_method_collection: 'always',
      metadata: {
        userId,
        planId,
        interval: effectiveInterval,
      },
      // Carried on the SUBSCRIPTION, not the session: customer.subscription.created
      // is where the plan (and now the cap) is written, and a session that is
      // never completed must leave no trace.
      subscription_data: {
        metadata: {
          userId,
          planId,
          ...(enrollmentCapUsd != null ? { overageLimitUsd: String(enrollmentCapUsd) } : {}),
        },
      },
    };

    if (isPayAsYouGoEnrollment && planConfig.basePriceMonthly === 0) {
      // Keep free enrollments on calendar months. Usage is counted per billing period, so
      // an anchor that drifted with the enrollment date would silently move
      // everyone's reset day off the 1st and make usage reports incomparable.
      sessionConfig.subscription_data!.billing_cycle_anchor_config = { day_of_month: 1 };
      // The base price is $0; a proration line for it would only be noise.
      sessionConfig.subscription_data!.proration_behavior = 'none';
    }

    // If customer has a saved payment method, configure to use it
    if (defaultPaymentMethod) {
      console.log('Customer has default payment method:', defaultPaymentMethod);

      // Tell Stripe to use saved payment methods
      sessionConfig.payment_method_collection = 'if_required';
      sessionConfig.customer_update = {
        address: 'auto',
      };
    }

    // One purchase in flight per customer: the session is created as the
    // customer's reservation, after any earlier session or saved-card attempt
    // is recovered (billing-purchase.ts). A live subscription is refused here,
    // under the same lease, rather than from a read made before it.
    let outcome;
    try {
      outcome = await createReservedCheckoutSession(stripe, firestoreCustomerLock(db), stripeCustomerId, () => sessionConfig);
    } catch (e) {
      if (e instanceof CustomerLockBusy || e instanceof LeaseLost) {
        return res.status(409).json({ busy: true, error: 'Another billing change is in progress. Please try again in a moment.' });
      }
      throw e;
    }
    if (outcome.kind === 'has_subscription') {
      // Stripe Checkout cannot properly handle subscription upgrades/downgrades with prorations
      return res.status(400).json({
        error: 'Cannot change subscription through checkout',
        message: 'To upgrade or downgrade your plan, please add a payment method in the Payment Methods tab first.',
        requiresPaymentMethod: true,
      });
    }
    if (outcome.kind === 'processing') {
      return res.status(409).json({
        pendingSubscription: true,
        error: 'A payment for your subscription is still being processed. Please refresh in a moment.',
      });
    }
    const session = outcome.session;

    // Intent, not a plan change — a session that's never completed is an
    // abandoned checkout, which is why the digest reports this separately from
    // plan_changed rather than as a second revenue line.
    emitEvent('checkout_started', { ...actor({ uid: userId }), to: planId, interval });

    return res.status(200).json({
      checkoutUrl: session.url
    });
  } catch (error) {
    console.error('Error creating checkout session:', error);
    return res.status(500).json({
      error: 'Failed to create checkout session',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
}

export default withInstallation(handler);
