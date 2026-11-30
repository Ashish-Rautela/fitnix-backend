import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { STATUS } from '../../../_shared/constants/roles.mjs';
import {
  formatMember,
  getDocClient,
  getGymCoreTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import { getMemberAuthContext } from '../../../_shared/utils/memberAuth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';

export function createHandler({ docClient, secretsClient } = {}) {
  return withHandler(async (event) => {
    const memberAuth = await getMemberAuthContext(event, { secretsClient });
    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    let memberRes;
    let gymRes;
    try {
      [memberRes, gymRes] = await Promise.all([
        db.send(
          new GetCommand({
            TableName: tableName,
            Key: keys.member(memberAuth.gymId, memberAuth.memberId),
          })
        ),
        db.send(
          new GetCommand({
            TableName: tableName,
            Key: keys.gymProfile(memberAuth.gymId),
          })
        ),
      ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    const member = memberRes?.Item;
    if (!member) {
      throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member profile was not found');
    }
    if (member.status !== STATUS.ACTIVE) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Member account is not active');
    }

    const gym = gymRes?.Item;
    return ok(
      {
        member: formatMember(member),
        gym: gym
          ? {
              gymId: gym.gymId,
              gymName: gym.gymName,
              location: gym.location || null,
            }
          : null,
      },
      'Member profile retrieved successfully'
    );
  });
}

export const handler = createHandler();
