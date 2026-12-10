import { randomUUID } from 'node:crypto';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { MEMBER_WRITE_ROLES } from '../../../_shared/constants/roles.mjs';
import {
  formatMember,
  getDocClient,
  getGymsTableName,
  getMembersTableName,
  keys,
  mapDynamoError,
} from '../../../_shared/database/dynamo.mjs';
import {
  authorizeGymAccess,
  getAuthContext,
  withHandler,
} from '../../../_shared/middleware/auth.mjs';
import { resolveGymDefaultPassword } from '../../../_shared/utils/memberAuth.mjs';
import { created } from '../../../_shared/utils/response.mjs';
import { getPathParam, parseJsonBody } from '../../../_shared/validation/common.mjs';
import {
  buildMemberPersistenceItems,
  persistMemberRecord,
  validateMemberCreateInput,
} from '../_memberRecord.mjs';

export function createHandler({ docClient, generateId = randomUUID } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const body = parseJsonBody(event);

    const db = docClient || getDocClient();
    const membersTableName = getMembersTableName();
    const gymsTableName = getGymsTableName();

    const membership = await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_WRITE_ROLES,
    });

    const now = new Date().toISOString();
    const input = validateMemberCreateInput(body, {
      callerRole: membership.role,
      todayIso: now.slice(0, 10),
    });

    const defaultCredsPromise = resolveGymDefaultPassword({
      docClient: db,
      gymsTableName,
      gymId,
    });
    const planPromise = input.planId
      ? db
          .send(
            new GetCommand({
              TableName: membersTableName,
              Key: keys.plan(gymId, input.planId),
            })
          )
          .catch((err) => {
            throw mapDynamoError(err);
          })
      : Promise.resolve(null);

    const [defaultCreds, planRes] = await Promise.all([defaultCredsPromise, planPromise]);
    const { memberItem, membershipItem } = buildMemberPersistenceItems({
      gymId,
      authUserId: auth.userId,
      input,
      plan: planRes?.Item || null,
      defaultCreds,
      now,
      generateId,
    });

    await persistMemberRecord({ db, membersTableName, memberItem, membershipItem });

    return created({ member: formatMember(memberItem) }, 'Member created successfully');
  });
}

export const handler = createHandler();
