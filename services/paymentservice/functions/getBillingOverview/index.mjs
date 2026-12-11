import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ENTITY_TYPES, ROLE_LIST, ROLES } from '../../../_shared/constants/roles.mjs';
import {
  formatSaasPayment,
  formatSaasSubscription,
  getDocClient,
  getGymsTableName,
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
    const gymsTableName = getGymsTableName();
    const saasTableName = getSaaSBillingTableName();
    const plansTableName = getPlansTableName();

    const access = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: ROLE_LIST,
      requireActiveSubscription: false,
    });

    let gymRes;
    let paymentsRes;
    let catalog;
    let gatewayConfig = null;
    try {
      [gymRes, paymentsRes, catalog, gatewayConfig] = await Promise.all([
        db.send(
          new GetCommand({
            TableName: gymsTableName,
            Key: keys.gymProfile(gymId),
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
        getRazorpayConfig({ secretsClient }).catch(() => null),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    const gatewayConfigured = Boolean(gatewayConfig);
    const gatewayMode = gatewayConfig
      ? gatewayConfig.keyId.startsWith('rzp_test_')
        ? 'TEST'
        : 'LIVE'
      : null;
    let checkoutMode = 'ORDER';
    if (gatewayConfig) {
      const basicPlan = catalog.find((p) => p.planCode === 'BASIC');
      const usesSub = Boolean(
        basicPlan?.razorpayPlanId ||
          (gatewayConfig.basicPlanId && basicPlan?.priceInr === 499)
      );
      checkoutMode = usesSub ? 'SUBSCRIPTION' : 'ORDER';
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
      gatewayMode,
      checkoutMode,
      plans,
      subscription: formatSaasSubscription(gymRes?.Item),
      payments,
    });
  });
}

export const handler = createHandler();
