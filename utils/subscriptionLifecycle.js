/**
 * Shared subscription lifecycle helpers:
 * - Free plan permission downgrade
 * - Sub-user deactivation on expiry/deletion
 * - Period-end cancellation (keeping access until end_date, syncing Stripe if applicable)
 * - Fetching active cancellation state for a user
 */

async function applyFreePlanPermissionsToUser(mysqlConnection, userId) {
  console.log(`🔄 Applying FREE plan permissions to user ${userId}`);

  const [[freePlan]] = await mysqlConnection.execute(
    `SELECT id FROM plans WHERE slug = 'free-account' LIMIT 1`
  );
  if (!freePlan) throw new Error('Free plan not found');

  const [features] = await mysqlConnection.execute(
    `SELECT
        f.name,
        f.category,
        pt.name AS permission_type,
        pf.custom_value
     FROM plan_features pf
     JOIN features f ON pf.feature_id = f.id
     JOIN permission_types pt ON pf.permission_type_id = pt.id
     WHERE pf.plan_id = ? AND f.is_active = TRUE`,
    [freePlan.id]
  );

  const permissions = {};

  for (const f of features) {
    if (!permissions[f.category]) {
      permissions[f.category] = {};
    }

    if (f.permission_type === 'custom' && f.custom_value !== null) {
      permissions[f.category][f.name] = {
        type: 'custom',
        limit: Number(f.custom_value),
        used: 0
      };
    } else {
      permissions[f.category][f.name] = f.permission_type;
    }
  }

  await mysqlConnection.execute(
    `UPDATE users
     SET
       plan_status = 'expired',
       role = 'free_user',
       plan_permissions = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [JSON.stringify(permissions), userId]
  );

  console.log('✅ Free plan permissions applied');
  return permissions;
}

async function deactivateSubUsersForParent(mysqlConnection, userId) {
  try {
    const [deactivateResult] = await mysqlConnection.execute(
      `UPDATE users
       SET is_active = FALSE, updated_at = NOW()
       WHERE parent_user_id = ? AND user_type = 'sub_user' AND is_active = TRUE`,
      [userId]
    );

    if (deactivateResult.affectedRows > 0) {
      await mysqlConnection.execute(
        `UPDATE users SET active_sub_users_count = 0, updated_at = NOW() WHERE id = ?`,
        [userId]
      );
      console.log(`✅ Deactivated ${deactivateResult.affectedRows} sub-users for parent user ${userId}`);
    }

    return deactivateResult.affectedRows;
  } catch (err) {
    console.warn(`⚠️ Failed to deactivate sub-users for user ${userId}:`, err.message);
    return 0;
  }
}

async function getActiveCancellationState(mysqlConnection, userId) {
  let cancelAtPeriodEnd = false;
  let canceledAt = null;
  let stripeSubscriptionId = null;

  try {
    const [[activeSub]] = await mysqlConnection.execute(
      `SELECT id, payment_id, cancel_at_period_end, canceled_at, end_date
       FROM subscriptions
       WHERE user_id = ? AND status = 'active'
       ORDER BY id DESC
       LIMIT 1`,
      [userId]
    );

    if (activeSub) {
      if (activeSub.cancel_at_period_end) cancelAtPeriodEnd = true;
      if (activeSub.canceled_at) canceledAt = activeSub.canceled_at;
      if (activeSub.payment_id && String(activeSub.payment_id).startsWith('sub_')) {
        stripeSubscriptionId = activeSub.payment_id;
      }
    }
  } catch (err) {
    console.warn('⚠️ Could not read subscriptions cancellation state:', err.message);
  }

  try {
    const [[stripeSub]] = await mysqlConnection.execute(
      `SELECT stripe_subscription_id, cancel_at_period_end, canceled_at
       FROM stripe_subscriptions
       WHERE user_id = ? AND status IN ('active', 'trialing')
       ORDER BY id DESC
       LIMIT 1`,
      [userId]
    );

    if (stripeSub) {
      if (stripeSub.cancel_at_period_end) cancelAtPeriodEnd = true;
      if (!canceledAt && stripeSub.canceled_at) canceledAt = stripeSub.canceled_at;
      if (!stripeSubscriptionId) stripeSubscriptionId = stripeSub.stripe_subscription_id;
    }
  } catch (err) {
    console.warn('⚠️ Could not read stripe_subscriptions cancellation state:', err.message);
  }

  return {
    cancelAtPeriodEnd,
    canceledAt,
    stripeSubscriptionId
  };
}

/**
 * Cancel a user's active subscription at period end.
 * - Retains user's active plan & permissions until plan_end_date / end_date.
 * - If a Stripe recurring subscription exists (legacy mode: 'subscription'), sets cancel_at_period_end = true in Stripe.
 * - Marks cancel_at_period_end = 1 and canceled_at = NOW() on subscriptions & stripe_subscriptions.
 */
async function cancelUserSubscriptionAtPeriodEnd({ mysqlConnection, userId, stripe }) {
  const [[user]] = await mysqlConnection.execute(
    `SELECT u.id, u.first_name, u.last_name, u.email, u.current_plan_id,
            u.plan_start_date, u.plan_end_date, u.plan_status,
            p.name AS plan_name, p.billing_cycle
     FROM users u
     LEFT JOIN plans p ON u.current_plan_id = p.id
     WHERE u.id = ?
     LIMIT 1`,
    [userId]
  );

  if (!user) {
    return { notFound: true, reason: 'User not found' };
  }

  const [[activeSub]] = await mysqlConnection.execute(
    `SELECT id, plan_id, payment_id, payment_type, status, start_date, end_date, cancel_at_period_end, canceled_at
     FROM subscriptions
     WHERE user_id = ? AND status = 'active'
     ORDER BY id DESC
     LIMIT 1`,
    [userId]
  );

  const [[stripeSub]] = await mysqlConnection.execute(
    `SELECT id, stripe_subscription_id, stripe_customer_id, status, current_period_end, cancel_at_period_end, canceled_at
     FROM stripe_subscriptions
     WHERE user_id = ? AND status IN ('active', 'trialing')
     ORDER BY id DESC
     LIMIT 1`,
    [userId]
  );

  const hasActivePaidPlan =
    (user.plan_status === 'active' && user.current_plan_id && user.billing_cycle !== 'free') ||
    Boolean(activeSub) ||
    Boolean(stripeSub);

  if (!hasActivePaidPlan) {
    return { notFound: true, reason: 'No active subscription found' };
  }

  const alreadyCancelled = Boolean(activeSub?.cancel_at_period_end || stripeSub?.cancel_at_period_end);

  let effectiveEndDate =
    activeSub?.end_date ||
    user.plan_end_date ||
    stripeSub?.current_period_end ||
    new Date();

  const stripeSubscriptionId =
    stripeSub?.stripe_subscription_id ||
    (activeSub?.payment_id && String(activeSub.payment_id).startsWith('sub_')
      ? activeSub.payment_id
      : null);

  let stripeResult = null;

  if (stripeSubscriptionId && stripe && !alreadyCancelled) {
    try {
      stripeResult = await stripe.subscriptions.update(stripeSubscriptionId, {
        cancel_at_period_end: true
      });

      if (stripeResult?.current_period_end) {
        const stripeEnd = new Date(stripeResult.current_period_end * 1000);
        if (!effectiveEndDate || stripeEnd > new Date(effectiveEndDate)) {
          effectiveEndDate = stripeEnd;
        }
      }
    } catch (stripeErr) {
      // If Stripe subscription is already canceled or deleted, proceed to sync local state
      console.warn(`⚠️ Stripe cancel_at_period_end warning for ${stripeSubscriptionId}:`, stripeErr.message);
    }
  }

  const canceledAt =
    activeSub?.canceled_at ||
    stripeSub?.canceled_at ||
    new Date();

  if (stripeSub) {
    await mysqlConnection.execute(
      `UPDATE stripe_subscriptions
       SET cancel_at_period_end = TRUE,
           canceled_at = COALESCE(canceled_at, NOW()),
           updated_at = NOW()
       WHERE id = ?`,
      [stripeSub.id]
    );
  } else if (stripeSubscriptionId) {
    await mysqlConnection.execute(
      `UPDATE stripe_subscriptions
       SET cancel_at_period_end = TRUE,
           canceled_at = COALESCE(canceled_at, NOW()),
           updated_at = NOW()
       WHERE stripe_subscription_id = ?`,
      [stripeSubscriptionId]
    );
  }

  if (activeSub) {
    await mysqlConnection.execute(
      `UPDATE subscriptions
       SET cancel_at_period_end = 1,
           canceled_at = COALESCE(canceled_at, NOW()),
           updated_at = NOW()
       WHERE id = ?`,
      [activeSub.id]
    );
  } else if (user.current_plan_id && user.plan_status === 'active') {
    await mysqlConnection.execute(
      `INSERT INTO subscriptions
         (user_id, subscription_name, plan_id, payment_type, status, payment_status, start_date, end_date, cancel_at_period_end, canceled_at, created_at, updated_at)
       VALUES (?, ?, ?, 'stripe', 'active', 'completed', ?, ?, 1, NOW(), NOW(), NOW())`,
      [
        userId,
        user.plan_name || null,
        user.current_plan_id,
        user.plan_start_date || new Date(),
        effectiveEndDate
      ]
    );
  }

  return {
    notFound: false,
    alreadyCancelled,
    user,
    planName: user.plan_name || 'Paid Plan',
    activeSub,
    stripeSub,
    stripeSubscriptionId,
    stripeResult,
    effectiveEndDate,
    canceledAt
  };
}

module.exports = {
  applyFreePlanPermissionsToUser,
  deactivateSubUsersForParent,
  getActiveCancellationState,
  cancelUserSubscriptionAtPeriodEnd
};
