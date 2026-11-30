import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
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
import {
  normalizePhoneKey,
  resolveGymDefaultPassword,
  signMemberToken,
  verifyPassword,
} from '../../../_shared/utils/memberAuth.mjs';
import { AppError, ok } from '../../../_shared/utils/response.mjs';
import {
  parseJsonBody,
  validateNonEmptyString,
  validatePhone,
} from '../../../_shared/validation/common.mjs';

export function createHandler({ docClient, secretsClient } = {}) {
  return withHandler(async (event) => {
    const body = parseJsonBody(event);
    const phone = validatePhone(body.phone);
    if (typeof body.password !== 'string' || body.password.length === 0) {
      throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'password is required');
    }

    const selectedGymId =
      body.gymId !== undefined && body.gymId !== null && body.gymId !== ''
        ? validateNonEmptyString(body.gymId, 'gymId', { min: 1, max: 128 })
        : null;

    const db = docClient || getDocClient();
    const tableName = getGymCoreTableName();
    const phoneKey = normalizePhoneKey(phone);

    let result;
    try {
      result = await db.send(
        new QueryCommand({
          TableName: tableName,
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :pk',
          ExpressionAttributeValues: {
            ':pk': `MEMBER_PHONE#${phoneKey}`,
          },
        })
      );
    } catch (err) {
      throw mapDynamoError(err);
    }

    const candidates = (result?.Items || []).filter(
      (item) => item.status === STATUS.ACTIVE && (!selectedGymId || item.gymId === selectedGymId)
    );

    const matchedMembers = [];
    for (const member of candidates) {
      let valid = false;
      if (member.passwordHash) {
        valid = verifyPassword(body.password, member.passwordHash);
      } else {
        // Fallback for members created prior to passwordHash backfill
        const defaultCreds = await resolveGymDefaultPassword({
          docClient: db,
          tableName,
          gymId: member.gymId,
        });
        if (defaultCreds.passwordHash) {
          valid = verifyPassword(body.password, defaultCreds.passwordHash);
        }
      }

      if (valid) {
        matchedMembers.push(member);
      }
    }

    if (matchedMembers.length === 0) {
      throw new AppError(401, ERROR_CODES.INVALID_CREDENTIALS, 'Invalid phone number or password');
    }

    if (matchedMembers.length > 1 && !selectedGymId) {
      const gyms = await Promise.all(
        matchedMembers.map(async (m) => {
          let gymName = null;
          try {
            const gymRes = await db.send(
              new GetCommand({ TableName: tableName, Key: keys.gymProfile(m.gymId) })
            );
            gymName = gymRes?.Item?.gymName || null;
          } catch {
            gymName = null;
          }
          return {
            gymId: m.gymId,
            gymName,
            memberId: m.memberId,
          };
        })
      );

      return ok(
        {
          requiresGymSelection: true,
          gyms,
        },
        'Multiple gyms found for this phone number. Please select a gym.'
      );
    }

    const member = matchedMembers[0];
    const { token, expiresIn } = await signMemberToken(
      {
        memberId: member.memberId,
        gymId: member.gymId,
        phone: member.phone,
      },
      { secretsClient }
    );

    return ok(
      {
        token,
        tokenType: 'Bearer',
        expiresIn,
        mustChangePassword: Boolean(member.mustChangePassword ?? !member.passwordHash),
        member: formatMember(member),
      },
      'Member login successful'
    );
  });
}

export const handler = createHandler();
