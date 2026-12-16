import { useState, useEffect } from 'react';
import { CheckCircleIcon, XCircleIcon, ClockIcon } from '@heroicons/react/24/outline';
import useGraffiticodeAuth from '@graffiticode/auth-react';
import { paymentsGet, paymentsPost } from '../../utils/payments-client';
import { usePlanDisplay } from '@/utils/plans';

interface SubscriptionData {
  status: 'active' | 'canceled' | 'past_due' | 'unpaid' | 'trialing' | 'none';
  plan: 'demo' | 'starter' | 'pro' | 'teams';
  interval: 'monthly' | 'annual' | null;
  hasActiveSubscription?: boolean;
  basePriceUsd?: number | null;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd?: boolean;
  trialEnd?: string;
  nextBillingDate?: string;
  currentBillingPeriod?: {
    start: string;
    end: string;
  };
  access?: { tier: 'paid' | 'free'; reason: string; until: string | null; since?: string | null } | null;
}

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export default function SubscriptionCard() {
  const { planDetails } = usePlanDisplay();
  const { user } = useGraffiticodeAuth();
  const [subscription, setSubscription] = useState<SubscriptionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    if (user) fetchSubscription();
  }, [user]);

  const fetchSubscription = async () => {
    try {
      const response = await paymentsGet(user, 'subscription');
      setSubscription(response.data);
    } catch (error) {
      console.error('Error fetching subscription:', error);
      // Default to demo tier if no subscription found
      setSubscription({
        status: 'none',
        plan: 'demo',
        interval: 'monthly'
      });
    } finally {
      setLoading(false);
    }
  };

  const handleCancelSubscription = async () => {
    setCancelling(true);
    try {
      await paymentsPost(user, 'cancel-subscription');
      await fetchSubscription();
    } catch (error) {
      console.error('Error cancelling subscription:', error);
      alert('Failed to cancel subscription. Please try again.');
    } finally {
      setCancelling(false);
    }
  };

  const handleResumeSubscription = async () => {
    setCancelling(true);
    try {
      const response = await paymentsPost(user, 'resume-subscription');

      // If payment method required, redirect to checkout
      if (response.data.requiresPaymentMethod && response.data.checkoutUrl) {
        window.location.href = response.data.checkoutUrl;
        return;
      }

      await fetchSubscription();
    } catch (error) {
      console.error('Error resuming subscription:', error);
      alert('Failed to resume subscription. Please try again.');
    } finally {
      setCancelling(false);
    }
  };

  if (loading) {
    return (
      <div className="animate-pulse">
        <div className="h-32 bg-gray-200 rounded-none"></div>
      </div>
    );
  }

  if (!subscription) {
    return <div>Error loading subscription data</div>;
  }

  const plan = planDetails[subscription.plan] || planDetails.demo;
  // Free: no paid subscription (none, cancelled, or a legacy $0 Bronze one).
  // Decided by the stored access decision, not by `plan`.
  const isFree = subscription.access
    ? subscription.access.tier === 'free'
    : !subscription.hasActiveSubscription;
  const paymentFailed = !isFree && (subscription.status === 'past_due' || subscription.status === 'unpaid');
  const currentPrice = isFree
    ? 0
    : subscription.basePriceUsd ?? plan.price[subscription.interval ?? 'monthly'];
  const periodEnd = subscription.nextBillingDate || subscription.currentPeriodEnd || null;
  const freeSince = isFree && subscription.access?.reason === 'canceled' ? subscription.access?.since ?? null : null;

  const StatusIcon = isFree ? XCircleIcon : paymentFailed ? ClockIcon : CheckCircleIcon;
  const statusColor = isFree
    ? 'text-gray-600 bg-gray-100'
    : paymentFailed
    ? 'text-yellow-600 bg-yellow-100'
    : 'text-green-600 bg-green-100';
  const statusLabel = isFree
    ? 'Tin'
    : paymentFailed
    ? 'Payment failed'
    : subscription.cancelAtPeriodEnd
    ? 'Ending'
    : subscription.status === 'trialing'
    ? 'Trial'
    : 'Active';

  return (
    <div className="bg-white overflow-hidden shadow rounded-none">
      <div className="px-4 py-5 sm:p-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg leading-6 font-medium text-gray-900">
            Current Subscription
          </h3>
          <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${statusColor}`}>
            <StatusIcon className="w-4 h-4 mr-1" />
            {statusLabel}
          </span>
        </div>

        {isFree ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <dt className="text-sm font-medium text-gray-500">Plan</dt>
              <dd className="mt-1 text-2xl font-semibold text-gray-900">Tin</dd>
              <dd className="mt-1 text-sm text-gray-600">
                {freeSince ? `On Tin since ${fmtDate(freeSince)}.` : 'No paid subscription.'}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-sm font-medium text-gray-500">What you can do</dt>
              <dd className="mt-1 text-sm text-gray-700">
                View your items and items shared with you, and rename, mark and publish them.
                Subscribe to create, copy, share and edit items.
              </dd>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <dt className="text-sm font-medium text-gray-500">Plan</dt>
              <dd className="mt-1 text-2xl font-semibold text-gray-900">{plan.name}</dd>
              <dd className="mt-1 text-sm text-gray-600">
                {plan.monthlyUnits.toLocaleString()} items per month
              </dd>
            </div>

            <div>
              <dt className="text-sm font-medium text-gray-500">Billing</dt>
              <dd className="mt-1 text-2xl font-semibold text-gray-900">
                ${currentPrice}
                <span className="text-sm text-gray-500 ml-1">
                  / {subscription.interval === 'annual' ? 'year' : 'month'}
                </span>
              </dd>
              <dd className="mt-1 text-sm text-gray-600">
                {subscription.interval === 'annual' ? 'Billed annually' : 'Billed monthly'}
              </dd>
            </div>

            <div>
              <dt className="text-sm font-medium text-gray-500">{subscription.cancelAtPeriodEnd ? 'Ends' : 'Renewal Date'}</dt>
              <dd className="mt-1 text-2xl font-semibold text-gray-900">
                {periodEnd ? fmtDate(periodEnd) : '—'}
              </dd>
              <dd className="mt-1 text-sm text-gray-600">
                {!periodEnd
                  ? 'No renewal date set'
                  : subscription.cancelAtPeriodEnd
                  ? 'Then your account moves to Tin'
                  : subscription.status === 'trialing'
                  ? 'First payment due'
                  : 'Next payment due'}
              </dd>
            </div>
          </div>
        )}

        {!isFree && subscription.cancelAtPeriodEnd && (
          <div className="mt-6 p-4 bg-yellow-50 rounded-none">
            <p className="text-sm text-yellow-800">
              Your plan ends{periodEnd ? ` on ${fmtDate(periodEnd)}` : ' at the end of the current billing period'}, then your account moves to Tin.
            </p>
            <button
              onClick={handleResumeSubscription}
              disabled={cancelling}
              className="mt-2 inline-flex items-center px-4 py-2 border border-transparent shadow-sm text-sm font-medium rounded-none text-white bg-gray-600 hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-gray-500"
            >
              {cancelling ? 'Processing...' : 'Resume Subscription'}
            </button>
          </div>
        )}

        {paymentFailed && (
          <div className="mt-6 p-4 bg-red-50 rounded-none">
            <p className="text-sm text-red-800">
              Your last payment failed. Update your card on the Payment Methods tab to keep your plan.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
