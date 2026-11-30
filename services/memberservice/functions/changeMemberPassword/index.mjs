import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import { STATUS } from '../../../_shared/constants/roles.mjs';
import {
  getDocClient,
  getGymCoreTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import { withHandler } from '../../../_shared/middleware/auth.mjs';
import {
  getMemberAuthContext,
  hashPassword,
  resolveGymDefaultPassword,
  verifyPassword,
} from '../../../_shared/utils/memberAuth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import { parseJsonBody } from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, secretsClient } = {}) {
  return withHandler(async (event) => {
    const memberAuth = await getMemberAuthContext(event, { secretsClient });
    const body = parseJsonBody(event);

    if (typeof body.currentPassword !== 'string' || body.currentPassword.length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'currentPassword is required');
    }
    if (
      typeof body.newPassword !== 'string' ||
      body.newPassword.length < 4 ||
      body.newPassword.length > 128
    ) {
      throw new AppError(
        400,
        ERROR_CODES.WEAK_PASSWORD,
        'newPassword must be between 4 and 128 characters'
      );
    }
    if (body.currentPassword === body.newPassword) {
      throw new AppError(
        400,
        ERROR_CODES.INVALID_INPUT,
        'newPassword must be different from currentPassword'
      );
    }

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();

    let memberRes;
    try {
      memberRes = await db.send(
        new GetCommand({
          TableName: tableName,
          Key: keys.member(memberAuth.gymId, memberAuth.memberId),
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const member = memberRes?.Item;
    if (!member) {
      throw new AppError(404, ERROR_CODES.MEMBER_NOT_FOUND, 'Member was not found');
    }
    if (member.status !== STATUS.ACTIVE) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Member account is not active');
    }

    let currentValid = false;
    if (member.passwordHash) {
      currentValid = verifyPassword(body.currentPassword, member.passwordHash);
    } else {
      const defaultCreds = await resolveGymDefaultPassword({
        docClient: db,
        tableName,
        gymId: memberAuth.gymId,
      });
      if (defaultCreds.passwordHash) {
        currentValid = verifyPassword(body.currentPassword, defaultCreds.passwordHash);
      }
    }

    if (!currentValid) {
      throw new AppError(401, ERROR_CODES.INVALID_CREDENTIALS, 'Current password is incorrect');
    }

    const now = new Date().toISOString();
    const nextHash = hashPassword(body.newPassword);

    try {
      await db.send(
        new UpdateCommand({
          TableName: tableName,
          Key: keys.member(memberAuth.gymId, memberAuth.memberId),
          UpdateExpression:
            'SET passwordHash = :hash, mustChangePassword = :false, passwordUpdatedAt = :now, updatedAt = :now',
          ConditionExpression: 'attribute_exists(PK) AND #st = :active',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: {
            ':hash': nextHash,
            ':false': false,
            ':now': now,
            ':active': STATUS.ACTIVE,
          },
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    return ok(
      {
        changed: true,
        mustChangePassword: false,
      },
      'Password updated successfully'
    );
  });
}

export const handler = createHandler();
