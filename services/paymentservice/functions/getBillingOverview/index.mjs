import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ENTITY_TYPES, ROLE_LIST, ROLES } from '../../../_shared/constants/roles.mjs';
import {
  formatSaasPayment,
  formatSaasSubscription,
  getDocClient,
  getGymCoreTableName,
  getPlansTableName,
  getSaaSBillingTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { getPlansCatalog } from '../../../_shared/utils/billing.mjs';
import { getRazorpayConfig } from '../../../_shared/utils/razorpay.mjs';
import { ok } from '../../../_shared/utils/response.mjs';
import { getPathParam } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, secretsClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const db = docClient || getDocClient();
    const coreTableName = getGymCoreTableName();
    const saasTableName = getSaaSBillingTableName();
    const plansTableName = getPlansTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      tableName: coreTableName,
      userId: auth.userId,
      gymId,
      allowedRoles: ROLE_LIST,
      requireActiveSubscription: false,
    });

    let subRes;
    let paymentsRes;
    let catalog;
    try {
      [subRes, paymentsRes, catalog] = await Promise.all([
        db.send(
          new GetCommand({
            TableName: saasTableName,
            Key: keys.saasSubscription(gymId),
          })
        ),
        db.send(
          new QueryCommand({
            TableName: saasTableName,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {
              ':pk': `GYM#${gymId}`,
              ':prefix': 'SAAS_PAYMENT#',
            },
            ScanIndexForward: false,
            Limit: 25,
          })
        ),
        getPlansCatalog({ docClient: db, plansTableName }),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    let gatewayConfigured = false;
    let checkoutMode = 'ORDER';
    try {
      const config = await getRazorpayConfig({ secretsClient });
      gatewayConfigured = true;
      const basicPlan = catalog.find((p) => p.planCode === 'BASIC');
      const usesSub = Boolean(
        basicPlan?.razorpayPlanId ||
          (config.basicPlanId && basicPlan?.priceInr === 499)
      );
      checkoutMode = usesSub ? 'SUBSCRIPTION' : 'ORDER';
    } catch {
      gatewayConfigured = false;
    }

    const plans = catalog.map(({ razorpayPlanId, ...publicFields }) => publicFields);
    const payments = (paymentsRes?.Items || [])
      .filter((item) => item.entityType === ENTITY_TYPES.SAAS_PAYMENT)
      .map(formatSaasPayment);

    return ok({
      gymId,
      role: access.role,
      canManageBilling: access.role === ROLES.OWNER || access.role === ROLES.ADMIN,
      gatewayConfigured,
      checkoutMode,
      plans,
      subscription: formatSaasSubscription(subRes?.Item),
      payments,
    });
  });
}

export const handler = createHandler();
