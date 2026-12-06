import { DeleteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { LEAD_STATUS, MEMBER_ADMIN_ROLES } from '../../../_shared/constants/roles.mjs';
import {
  formatLead,
  getDocClient,
  getGymCoreTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { logger } from '../../../_shared/utils/logger.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const leadId = getPathParam(event, 'leadId');

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    await authorizeGymAccess({
      docClient: db,
      tableName,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_ADMIN_ROLES,
    });

    let existingRes;
    try {
      existingRes = await db.send(
        new GetCommand({ TableName: tableName, Key: keys.lead(gymId, leadId) })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const existing = existingRes?.Item;
    if (!existing) {
      throw new AppError(404, ERROR_CODES.LEAD_NOT_FOUND, 'Lead was not found');
    }
    if (existing.status === LEAD_STATUS.CONVERTED) {
      throw new AppError(
        400,
        ERROR_CODES.LEAD_ALREADY_CONVERTED,
        'Cannot delete a lead that has already been converted'
      );
    }

    try {
      await db.send(
        new DeleteCommand({
          TableName: tableName,
          Key: keys.lead(gymId, leadId),
          ConditionExpression: 'attribute_exists(PK) AND #st <> :converted',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ':converted': LEAD_STATUS.CONVERTED },
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    logger.info('Lead deleted', { gymId, leadId, deletedBy: auth.userId });

    return ok({ lead: formatLead(existing) }, 'Lead deleted successfully');
  });
}

export const handler = createHandler();
