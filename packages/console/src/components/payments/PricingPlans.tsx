import { useState, useEffect, useRef } from 'react';
import useGraffiticodeAuth from '@graffiticode/auth-react';
import { paymentsGet, paymentsPost } from '../../utils/payments-client';
import { PlanId, BillingInterval, usePlanDisplay } from '@/utils/plans';
import PlanCard from './PlanCard';
import { useStripePromise } from '../../lib/stripe';
import { runSavedCardPurchase } from '../../lib/saved-card-client';

// One attempt key per confirmed purchase (plan, interval and card). Kept across
// retries of that attempt so the server can recognize them; dropped once the
// attempt ends.
function newAttemptKey(): string {
  return `att_${crypto.randomUUID().replace(/-/g, '')}`;
}

interface PricingPlansProps {
  onSubscriptionChange?: () => void;
}

interface SubscriptionState {
  hasActiveSubscription: boolean;
  currentUserPlan: PlanId;
  currentBillingInterval: BillingInterval;
  renewalDate: string | null;
  cancelAtPeriodEnd: boolean;
  hasPaymentMethod: boolean;
}

const defaultSubState: SubscriptionState = {
  hasActiveSubscription: false,
  currentUserPlan: 'demo',
  currentBillingInterval: 'monthly',
  renewalDate: null,
  cancelAtPeriodEnd: false,
  hasPaymentMethod: false,
};

export default function PricingPlans({ onSubscriptionChange }: PricingPlansProps) {
  const { plans, isUpgrade } = usePlanDisplay();
  const { user } = useGraffiticodeAuth();
  const [billingInterval, setBillingInterval] = useState<BillingInterval>('monthly');
  const [selectedPlan, setSelectedPlan] = useState<string | null>(null);
  const [processing, setProcessing] = useState(false);
  const [highlightedPlan, setHighlightedPlan] = useState<string>('pro');
  const [pendingCancelPlan, setPendingCancelPlan] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sub, setSub] = useState<SubscriptionState>(defaultSubState);
  const stripePromise = useStripePromise();
  const attempt = useRef<{ key: string; planId: string; interval: string; cardId: string } | null>(null);

  useEffect(() => {
    if (user) fetchUserData();
  }, [user]);

  const fetchUserData = async () => {
    try {
      const [subscriptionResponse, methodsResponse] = await Promise.all([
        paymentsGet(user, 'subscription'),
        paymentsGet(user, 'methods')
      ]);

      const subscription = subscriptionResponse.data;
      const plan: PlanId = subscription.plan || 'demo';
      const effectiveInterval: BillingInterval = subscription.scheduledInterval || subscription.interval || 'monthly';
      const methods = methodsResponse.data.paymentMethods || [];

      setSub({
        hasActiveSubscription: subscription.hasActiveSubscription || false,
        currentUserPlan: plan,
        currentBillingInterval: effectiveInterval,
        renewalDate: subscription.currentBillingPeriod?.end || null,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd || false,
        hasPaymentMethod: methods.length > 0,
      });

      // Annual billing is hidden from the page for now; always present monthly.
      setBillingInterval('monthly');
      setHighlightedPlan(
        subscription.hasActiveSubscription && plan !== 'demo' ? plan : 'pro'
      );
    } catch (error) {
      console.error('Error fetching user data:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleCancelClick = async (planId: string) => {
    if (pendingCancelPlan !== planId) {
      setPendingCancelPlan(planId);
      return;
    }

    setProcessing(true);
    setSelectedPlan(planId);

    try {
      const response = await paymentsPost(user, 'cancel-subscription', {
        immediately: false
      });

      if (response.data.success) {
        setPendingCancelPlan(null);
        await fetchUserData();
        onSubscriptionChange?.();
      }
    } catch (error: any) {
      console.error('Error canceling subscription:', error);
      const errorMessage = error.response?.data?.details || error.response?.data?.error || 'Failed to cancel subscription. Please try again.';
      alert(errorMessage);
      setPendingCancelPlan(null);
    } finally {
      setProcessing(false);
      setSelectedPlan(null);
    }
  };

  const cancelToDemo = async () => {
    setProcessing(true);
    setSelectedPlan('demo');
    try {
      const response = await paymentsPost(user, 'cancel-subscription', {
        immediately: true
      });
      if (response.data.success) {
        await fetchUserData();
        onSubscriptionChange?.();
      }
    } catch (error: any) {
      console.error('Error canceling subscription:', error);
      alert('Failed to cancel subscription. Please try again.');
    } finally {
      setProcessing(false);
      setSelectedPlan(null);
    }
  };

  const quickSubscribe = async (planId: string, wouldBeUpgrade: boolean) => {
    if (wouldBeUpgrade) {
      const isPlanUpgrade = isUpgrade(sub.currentUserPlan, planId as PlanId);
      const targetName = plans.find((p) => p.id === planId)?.name || planId;
      let message: string;
      if (sub.currentUserPlan === 'starter' && isPlanUpgrade) {
        // Starter migration: switch now, no immediate charge, billed at renewal.
        message = `Upgrade to ${targetName}? Your plan changes immediately at no extra charge now — you'll be billed the ${targetName} price at your next renewal.`;
      } else if (isPlanUpgrade) {
        message = `Upgrade to ${targetName}? You'll receive credit for the unused portion of your current plan and be charged immediately.`;
      } else {
        message = `Switch to annual billing? You'll receive credit for the unused portion of your current plan and be charged immediately.`;
      }
      if (!confirm(message)) {
        setProcessing(false);
        setSelectedPlan(null);
        return true; // handled
      }
    }

    try {
      const quickResponse = await paymentsPost(user, 'quick-subscribe', {
        planId,
        interval: billingInterval
      });

      if (quickResponse.data.success) {
        await fetchUserData();
        setProcessing(false);
        setSelectedPlan(null);
        onSubscriptionChange?.();
        return true;
      }
      // requiresAction — fall through
      return false;
    } catch (quickError: any) {
      if (quickError.response?.data?.requiresCheckout) {
        console.log('Quick subscribe not available, using checkout...');
        return false;
      }
      throw quickError;
    }
  };

  // Returning customer (no live subscription) with a card on file: charge that
  // card after the user confirms it, instead of collecting it again through
  // Checkout. Returns false only when the server says there's no usable card,
  // in which case nothing was created and Checkout is the right path.
  const subscribeWithSavedCard = async (planId: string): Promise<boolean> => {
    const preview = await paymentsPost(user, 'quick-subscribe', { planId, interval: billingInterval, preview: true })
      .catch((e: any) => {
        if (e.response?.data?.requiresCheckout) return null;
        throw e;
      });
    const card = preview?.data?.savedCard;
    if (!card) return false;

    const plan = plans.find((p) => p.id === planId);
    const amount = plan ? (billingInterval === 'annual' ? plan.annualPrice : plan.monthlyPrice) : null;
    const price = amount != null ? ` for $${amount}/${billingInterval === 'annual' ? 'year' : 'month'}` : '';
    const brand = card.brand.charAt(0).toUpperCase() + card.brand.slice(1);
    if (!confirm(`Subscribe to ${plan?.name ?? planId}${price}? Your ${brand} ending ${card.last4} will be charged now.`)) {
      return true; // handled: the user said no
    }

    const same = attempt.current;
    if (!same || same.planId !== planId || same.interval !== billingInterval || same.cardId !== card.id) {
      attempt.current = { key: newAttemptKey(), planId, interval: billingInterval, cardId: card.id };
    }
    const body = { planId, interval: billingInterval, paymentMethodId: card.id, attemptKey: attempt.current!.key, confirmed: true };
    const stripe = stripePromise ? await stripePromise : null;

    await runSavedCardPurchase({
      // Every HTTP answer is data here; only a missing response rejects (and
      // keeps the attempt key, so a retry resumes the same attempt).
      post: (b) => paymentsPost(user, 'quick-subscribe', b).then(
        (r) => ({ status: r.status, data: r.data }),
        (e: any) => {
          if (e?.response) return { status: e.response.status, data: e.response.data };
          throw e;
        },
      ),
      confirmCardPayment: stripe ? (secret) => stripe.confirmCardPayment(secret) : null,
      confirm: (m) => window.confirm(m),
      alert: (m) => window.alert(m),
      startCheckout: () => startCheckout(planId),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    }, body, () => { attempt.current = null; });
    await fetchUserData();
    onSubscriptionChange?.();
    return true;
  };

  const startCheckout = async (planId: string) => {
    console.log('Falling back to Stripe Checkout:', { planId, interval: billingInterval });
    const response = await paymentsPost(user, 'create-checkout-session', {
      planId,
      interval: billingInterval
    });
    if (response.data.checkoutUrl) {
      window.location.href = response.data.checkoutUrl;
    }
  };

  const handleError = (error: any) => {
    console.error('Error creating subscription:', error);
    console.error('Error details:', error.response?.data);

    if (error.response?.data?.requiresPaymentMethod) {
      alert(error.response.data.message || 'To change your plan or billing interval, please add a payment method in the Payment Methods tab first.');
    } else if (error.response?.data?.error) {
      alert(error.response.data.error + (error.response.data.details ? '\n\n' + error.response.data.details : ''));
    } else if (error.response?.data?.message) {
      alert(error.response.data.message);
    } else {
      alert('Failed to process your request. Please try again.');
    }

    setProcessing(false);
    setSelectedPlan(null);
  };

  const handleSubscribe = async (planId: string) => {
    const plan = plans.find((candidate) => candidate.id === planId);
    if (plan?.isFree && !sub.hasActiveSubscription) return;
    if (plan?.isFree && sub.hasActiveSubscription) {
      // On Bronze already: the only "subscription" is the pay-as-you-go
      // enrollment, so cancelling drops them back to the included-items cap
      // rather than changing tier. Confirm it, since the button next to it
      // ("Current Plan") reads like a no-op.
      if (sub.currentUserPlan === 'demo' &&
          !window.confirm('Turn off pay-as-you-go? You\'ll keep your included items each month, but new items will stop once you reach them.')) {
        return;
      }
      await cancelToDemo();
      return;
    }

    setSelectedPlan(planId);
    setProcessing(true);

    const isChangingInterval = sub.hasActiveSubscription && planId === sub.currentUserPlan && billingInterval !== sub.currentBillingInterval;
    const wouldBeUpgrade = isUpgrade(sub.currentUserPlan, planId as PlanId) ||
      (isChangingInterval && sub.currentBillingInterval === 'monthly' && billingInterval === 'annual');

    try {
      // Any live subscription — including a Bronze pay-as-you-go enrollment —
      // means a card is on file and Checkout will refuse the change ("cannot
      // change subscription through checkout"). Prorated in-place updates are
      // what quick-subscribe exists for, so route every subscriber through it.
      if (sub.hasActiveSubscription) {
        console.log('Attempting quick subscribe:', { isChangingInterval, wouldBeUpgrade, planId, interval: billingInterval });
        const handled = await quickSubscribe(planId, wouldBeUpgrade);
        if (handled) return;
        // Checkout refuses customers who already have a subscription, so it
        // can't complete an in-place change; don't send them there.
        alert('This change couldn’t be completed. Please refresh the page and try again.');
        setProcessing(false);
        setSelectedPlan(null);
        return;
      }

      if (sub.hasPaymentMethod && await subscribeWithSavedCard(planId)) {
        setProcessing(false);
        setSelectedPlan(null);
        return;
      }

      await startCheckout(planId);
    } catch (error: any) {
      handleError(error);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center items-center py-12">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-gray-600"></div>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {/* Pricing Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {plans.map((plan) => (
          <PlanCard
            key={plan.id}
            plan={plan}
            billingInterval={billingInterval}
            currentUserPlan={sub.currentUserPlan}
            currentBillingInterval={sub.currentBillingInterval}
            hasActiveSubscription={sub.hasActiveSubscription}
            cancelAtPeriodEnd={sub.cancelAtPeriodEnd}
            renewalDate={sub.renewalDate}
            highlightedPlan={highlightedPlan}
            pendingCancelPlan={pendingCancelPlan}
            processing={processing}
            selectedPlan={selectedPlan}
            onHighlight={setHighlightedPlan}
            onResetPendingCancel={() => setPendingCancelPlan(null)}
            onCancelClick={handleCancelClick}
            onSubscribe={handleSubscribe}
          />
        ))}
      </div>
    </div>
  );
}
