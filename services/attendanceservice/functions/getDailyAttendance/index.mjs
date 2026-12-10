import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { MEMBER_READ_ROLES } from '../../../_shared/constants/roles.mjs';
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
import { getPathParam, validateIsoDate } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const qs = event?.queryStringParameters || {};

    const db = docClient || getDocClient();
    const attendanceTableName = getAttendanceTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_READ_ROLES,
    });

    const todayIso = new Date().toISOString().slice(0, 10);
    const hasRange = Boolean(qs.startDate || qs.endDate);

    let keyCondition;
    let expressionValues;
    let meta;

    if (hasRange) {
      const startDate = qs.startDate ? validateIsoDate(qs.startDate, 'startDate') : todayIso;
      const endDate = qs.endDate ? validateIsoDate(qs.endDate, 'endDate') : todayIso;
      if (startDate > endDate) {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'startDate cannot be after endDate');
      }
      keyCondition = 'PK = :pk AND SK BETWEEN :startSk AND :endSk';
      expressionValues = {
        ':pk': `GYM#${gymId}`,
        ':startSk': `ATTENDANCE#${startDate}`,
        ':endSk': `ATTENDANCE#${endDate}~`,
      };
      meta = { date: null, startDate, endDate };
    } else {
      const date = qs.date ? validateIsoDate(qs.date, 'date') : todayIso;
      keyCondition = 'PK = :pk AND begins_with(SK, :skPrefix)';
      expressionValues = {
        ':pk': `GYM#${gymId}`,
        ':skPrefix': `ATTENDANCE#${date}`,
      };
      meta = { date, startDate: date, endDate: date };
    }

    const items = [];
    let cursor;
    do {
      let res;
      try {
        res = await db.send(
          new QueryCommand({
            TableName: attendanceTableName,
            KeyConditionExpression: keyCondition,
            ExpressionAttributeValues: expressionValues,
            ...(cursor ? { ExclusiveStartKey: cursor } : {}),
          })
        );
      } catch (err) {
        throw mapDynamoError(err);
      }
      items.push(...(res?.Items || []));
      cursor = res?.LastEvaluatedKey;
    } while (cursor);

    const checkIns = items
      .map(formatAttendance)
      .sort((a, b) => String(b.checkedInAt).localeCompare(String(a.checkedInAt)));

    return ok(
      {
        ...meta,
        checkIns,
        count: checkIns.length,
      },
      'Attendance retrieved successfully'
    );
  });
}

export const handler = createHandler();
