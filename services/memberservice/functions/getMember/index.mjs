import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { MEMBER_READ_ROLES } from '../../../_shared/constants/roles.mjs';
import {
  formatMember,
  formatMembershipRecord,
  getDocClient,
  getMembersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { getPathParam } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const memberId = getPathParam(event, 'memberId');

    const db = docClient || getDocClient();
    const membersTableName = getMembersTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_READ_ROLES,
    });

    let result;
    let historyRes;
    try {
      [result, historyRes] = await Promise.all([
        db.send(
          new GetCommand({
            TableName: membersTableName,
            Key: keys.member(gymId, memberId),
          })
        ),
        db.send(
          new QueryCommand({
            TableName: membersTableName,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {
              ':pk': `GYM#${gymId}`,
              ':prefix': `MEMBERSHIP#${memberId}#`,
            },
            ScanIndexForward: false,
            Limit: 25,
          })
        ),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    if (!result?.Item) {
      throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
    }

    return ok(
      {
        member: formatMember(result.Item),
        membershipHistory: (historyRes?.Items || []).map(formatMembershipRecord),
      },
      'Member retrieved successfully'
    );
  });
}

export const handler = createHandler();
