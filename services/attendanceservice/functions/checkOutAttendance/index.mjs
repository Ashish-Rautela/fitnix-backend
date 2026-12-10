import { QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { MEMBER_WRITE_ROLES } from '../../../_shared/constants/roles.mjs';
import {
  formatAttendance,
  getAttendanceTableName,
  getDocClient,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  getPathParam,
  parseJsonBody,
  validateIsoDate,
  validateNonEmptyString,
  validateOptionalString,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const attendanceTableName = getAttendanceTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
    });

    const memberId = validateNonEmptyString(body.memberId, 'memberId', { min: 1, max: 128 });
    const now = new Date().toISOString();
    const dateIso =
      body.date !== undefined && body.date !== null && body.date !== ''
        ? validateIsoDate(body.date, 'date')
        : now.slice(0, 10);
    const checkInId = validateOptionalString(body.checkInId, 'checkInId', { min: 1, max: 128 });

    let queryRes;
    try {
      queryRes = await db.send(
        new QueryCommand({
          TableName: attendanceTableName,
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :gpk AND begins_with(GSI1SK, :datePrefix)',
          ExpressionAttributeValues: {
            ':gpk': `MEMBER_ATTENDANCE#${gymId}#${memberId}`,
            ':datePrefix': dateIso,
          },
          ScanIndexForward: false,
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const candidates = queryRes?.Items || [];
    if (candidates.length === 0) {
      throw new AppError(
        404,
        ERROR_CODES.INVALID_INPUT,
        'No check-in record found for this member on the specified date'
      );
    }

    const target = checkInId
      ? candidates.find((item) => item.checkInId === checkInId)
      : candidates.find((item) => !item.checkedOutAt) || candidates[0];

    if (!target) {
      throw new AppError(404, ERROR_CODES.INVALID_INPUT, 'Specified check-in record was not found');
    }
    if (target.checkedOutAt) {
      throw new AppError(409, ERROR_CODES.ALREADY_CHECKED_IN, 'Member has already checked out');
    }

    let updatedRes;
    try {
      updatedRes = await db.send(
        new UpdateCommand({
          TableName: attendanceTableName,
          Key: { PK: target.PK, SK: target.SK },
          UpdateExpression: 'SET checkedOutAt = :now, checkedOutBy = :uid',
          ConditionExpression: 'attribute_exists(PK) AND attribute_not_exists(checkedOutAt)',
          ExpressionAttributeValues: {
            ':now': now,
            ':uid': auth.userId,
          },
          ReturnValues: 'ALL_NEW',
        })
      );
    } catch (err) {
      if ((err?.name || err?.__type) === 'ConditionalCheckFailedException') {
        throw new AppError(409, ERROR_CODES.ALREADY_CHECKED_IN, 'Member has already checked out');
      }
      throw mapDynamoError(err);
    }

    return ok({ checkIn: formatAttendance(updatedRes.Attributes) }, 'Member checked out successfully');
  });
}

export const handler = createHandler();
