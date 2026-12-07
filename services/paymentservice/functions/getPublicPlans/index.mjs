import { getDocClient, getPlansTableName } from '../../../_shared/database/dynamo.mjs';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { getPlansCatalog } from '../../../_shared/utils/billing.mjs';
import { ok } from '../../../_shared/utils/response.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async () => {
    const db = docClient || getDocClient();
    const plansTableName = getPlansTableName();
    const catalog = await getPlansCatalog({ docClient: db, plansTableName });
    const plans = catalog.map(({ razorpayPlanId, ...publicFields }) => publicFields);

    return ok({ plans }, 'Subscription plans retrieved successfully');
  });
}

export const handler = createHandler();
