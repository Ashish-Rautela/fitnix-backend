import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ERROR_CODES } from '../../../_shared/constants/errors.mjs';
import {
  LEAD_STATUS,
  MEMBER_READ_ROLES,
  MEMBERSHIP_STATUS,
  ROLES,
  STATUS,
} from '../../../_shared/constants/roles.mjs';
import {
  formatMember,
  getAttendanceTableName,
  getDocClient,
  getGymsTableName,
  getLeadsTableName,
  getMembersTableName,
  getStaffTableName,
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

function addDays(dateIso, delta) {
  const d = new Date(`${dateIso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function daysBetween(startIso, endIso) {
  const ms =
    new Date(`${endIso}T00:00:00.000Z`).getTime() -
    new Date(`${startIso}T00:00:00.000Z`).getTime();
  return Math.round(ms / 86400000);
}

function getMonthKey(date, offsetMonths = 0) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offsetMonths, 1));
  return d.toISOString().slice(0, 7);
}

async function queryPartitionPrefix(db, tableName, pk, skPrefix) {
  const items = [];
  let cursor;
  do {
    const res = await db.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': pk,
          ':prefix': skPrefix,
        },
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      })
    );
    items.push(...(res?.Items || []));
    cursor = res?.LastEvaluatedKey;
  } while (cursor);
  return items;
}

async function queryAttendanceWindow(db, tableName, pk, startDate, endDate) {
  const items = [];
  let cursor;
  do {
    const res = await db.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'PK = :pk AND SK BETWEEN :startSk AND :endSk',
        ExpressionAttributeValues: {
          ':pk': pk,
          ':startSk': `ATTENDANCE#${startDate}`,
          ':endSk': `ATTENDANCE#${endDate}~`,
        },
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      })
    );
    items.push(...(res?.Items || []));
    cursor = res?.LastEvaluatedKey;
  } while (cursor);
  return items;
}

export function computeDashboardMetrics({
  memberItems = [],
  planItems = [],
  membershipItems = [],
  attendanceItems = [],
  staffItems = [],
  leadItems = [],
  gymCurrency = null,
  days = 30,
  now = new Date(),
}) {
  const todayIso = now.toISOString().slice(0, 10);
  const thisMonth = getMonthKey(now, 0);
  const lastMonth = getMonthKey(now, -1);
  const in30DaysIso = addDays(todayIso, 30);
  const trendStartIso = addDays(todayIso, -(days - 1));
  const thirtyDaysAgoIso = addDays(todayIso, -29);

  const formattedMembers = memberItems.map((m) => formatMember(m, now));
  const nonArchivedMembers = formattedMembers.filter((m) => m.status !== STATUS.ARCHIVED);

  let activeMembers = 0;
  let inactiveMembers = 0;
  let archivedMembers = 0;
  let activeMemberships = 0;
  let expiredMemberships = 0;
  let noPlanMemberships = 0;
  let newMembersThisMonth = 0;
  let newMembersLastMonth = 0;
  let estimatedActivePlanValue = 0;

  const expiringIn30Days = [];

  const last6Months = Array.from({ length: 6 }, (_, idx) => getMonthKey(now, idx - 5));
  const growthMap = new Map(
    last6Months.map((month) => [month, { month, newMembers: 0, revenue: 0 }])
  );

  for (const m of formattedMembers) {
    if (m.status === STATUS.ARCHIVED) {
      archivedMembers += 1;
      continue;
    }
    if (m.status === STATUS.ACTIVE) activeMembers += 1;
    else inactiveMembers += 1;

    if (m.membershipStatus === MEMBERSHIP_STATUS.ACTIVE) {
      activeMemberships += 1;
      if (typeof m.planPrice === 'number') {
        estimatedActivePlanValue += m.planPrice;
      }
      if (m.membershipEndDate && m.membershipEndDate >= todayIso && m.membershipEndDate <= in30DaysIso) {
        expiringIn30Days.push({
          memberId: m.memberId,
          fullName: m.fullName,
          phone: m.phone,
          currentPlanName: m.currentPlanName,
          membershipEndDate: m.membershipEndDate,
          daysRemaining: daysBetween(todayIso, m.membershipEndDate),
        });
      }
    } else if (m.membershipStatus === MEMBERSHIP_STATUS.EXPIRED) {
      expiredMemberships += 1;
    } else {
      noPlanMemberships += 1;
    }

    const createdMonth = typeof m.createdAt === 'string' ? m.createdAt.slice(0, 7) : null;
    if (createdMonth === thisMonth) newMembersThisMonth += 1;
    else if (createdMonth === lastMonth) newMembersLastMonth += 1;

    if (createdMonth && growthMap.has(createdMonth)) {
      growthMap.get(createdMonth).newMembers += 1;
    }
  }

  expiringIn30Days.sort((a, b) => a.membershipEndDate.localeCompare(b.membershipEndDate));
  const expiringIn7Days = expiringIn30Days.filter((item) => item.daysRemaining <= 7);
  const expiringIn30DaysCount = expiringIn30Days.length;

  const memberGrowthPercent =
    newMembersLastMonth === 0
      ? newMembersThisMonth > 0
        ? 100
        : 0
      : Number((((newMembersThisMonth - newMembersLastMonth) / newMembersLastMonth) * 100).toFixed(1));

  // Revenue & Plan Breakdown from membership assignment history + plans
  let totalAssignedRevenue = 0;
  let revenueThisMonth = 0;
  let revenueLastMonth = 0;
  const planRevenueMap = new Map();
  const planActiveCountMap = new Map();

  for (const m of nonArchivedMembers) {
    if (m.membershipStatus === MEMBERSHIP_STATUS.ACTIVE && m.currentPlanId) {
      planActiveCountMap.set(m.currentPlanId, (planActiveCountMap.get(m.currentPlanId) || 0) + 1);
    }
  }

  for (const item of membershipItems) {
    const price = typeof item.price === 'number' ? item.price : 0;
    totalAssignedRevenue += price;
    if (item.planId) {
      planRevenueMap.set(item.planId, (planRevenueMap.get(item.planId) || 0) + price);
    }
    const assignedMonth =
      typeof item.startDate === 'string'
        ? item.startDate.slice(0, 7)
        : typeof item.createdAt === 'string'
          ? item.createdAt.slice(0, 7)
          : null;
    if (assignedMonth === thisMonth) revenueThisMonth += price;
    else if (assignedMonth === lastMonth) revenueLastMonth += price;

    if (assignedMonth && growthMap.has(assignedMonth)) {
      growthMap.get(assignedMonth).revenue = Number(
        (growthMap.get(assignedMonth).revenue + price).toFixed(2)
      );
    }
  }

  const primaryCurrency =
    gymCurrency ||
    planItems[0]?.currency ||
    nonArchivedMembers.find((m) => m.currency)?.currency ||
    'INR';

  const planBreakdown = planItems
    .map((p) => ({
      planId: p.planId,
      planName: p.name,
      price: p.price,
      currency: p.currency || primaryCurrency,
      status: p.status || STATUS.ACTIVE,
      activeMembers: planActiveCountMap.get(p.planId) || 0,
      revenue: Number((planRevenueMap.get(p.planId) || 0).toFixed(2)),
    }))
    .sort((a, b) => b.activeMembers - a.activeMembers || b.revenue - a.revenue);

  // Attendance metrics & trend
  const dailyCheckInMap = new Map();
  const activeAttendees30d = new Set();
  let todayCheckIns = 0;
  let periodCheckIns = 0;

  for (const att of attendanceItems) {
    const date = att.date;
    if (!date) continue;
    if (date === todayIso) {
      todayCheckIns += 1;
    }
    if (date >= thirtyDaysAgoIso && date <= todayIso && att.memberId) {
      activeAttendees30d.add(att.memberId);
    }
    if (date >= trendStartIso && date <= todayIso) {
      periodCheckIns += 1;
      dailyCheckInMap.set(date, (dailyCheckInMap.get(date) || 0) + 1);
    }
  }

  const attendanceTrend = [];
  for (let i = 0; i < days; i += 1) {
    const d = addDays(trendStartIso, i);
    attendanceTrend.push({
      date: d,
      checkIns: dailyCheckInMap.get(d) || 0,
    });
  }

  const totalMembers = nonArchivedMembers.length;
  const retentionRate =
    totalMembers === 0
      ? 0
      : Number(((activeMemberships / totalMembers) * 100).toFixed(1));
  const activeAttendanceRate30d =
    totalMembers === 0
      ? 0
      : Number(((activeAttendees30d.size / totalMembers) * 100).toFixed(1));

  // CRM Leads summary
  const leadsByStatus = Object.fromEntries(Object.values(LEAD_STATUS).map((s) => [s, 0]));
  for (const lead of leadItems) {
    const st = lead.status || LEAD_STATUS.NEW;
    leadsByStatus[st] = (leadsByStatus[st] || 0) + 1;
  }
  const totalLeads = leadItems.length;
  const convertedLeads = leadsByStatus[LEAD_STATUS.CONVERTED] || 0;
  const openLeads =
    (leadsByStatus[LEAD_STATUS.NEW] || 0) +
    (leadsByStatus[LEAD_STATUS.CONTACTED] || 0) +
    (leadsByStatus[LEAD_STATUS.TRIAL] || 0);
  const conversionRate =
    totalLeads === 0 ? 0 : Number(((convertedLeads / totalLeads) * 100).toFixed(1));

  // Staff summary
  const activeStaff = staffItems.filter((s) => s.status !== STATUS.ARCHIVED);
  const activeTrainers = activeStaff.filter(
    (s) => s.status === STATUS.ACTIVE && s.role === ROLES.TRAINER
  ).length;
  const linkedStaffAccounts = activeStaff.filter((s) => Boolean(s.linkedUserId)).length;

  return {
    summary: {
      totalMembers,
      activeMembers,
      inactiveMembers,
      archivedMembers,
      activeMemberships,
      expiredMemberships,
      noPlanMemberships,
      newMembersThisMonth,
      newMembersLastMonth,
      memberGrowthPercent,
      retentionRate,
      activeAttendanceRate30d,
      todayCheckIns,
      periodCheckIns,
      avgDailyCheckIns: Number((periodCheckIns / days).toFixed(1)),
    },
    revenue: {
      currency: primaryCurrency,
      totalAssignedRevenue: Number(totalAssignedRevenue.toFixed(2)),
      revenueThisMonth: Number(revenueThisMonth.toFixed(2)),
      revenueLastMonth: Number(revenueLastMonth.toFixed(2)),
      estimatedActivePlanValue: Number(estimatedActivePlanValue.toFixed(2)),
    },
    planBreakdown,
    expiringSoon: {
      expiringIn7Days,
      expiringIn30Days,
      expiringIn30DaysCount,
    },
    crm: {
      totalLeads,
      openLeads,
      convertedLeads,
      lostLeads: leadsByStatus[LEAD_STATUS.LOST] || 0,
      conversionRate,
      byStatus: leadsByStatus,
    },
    staff: {
      totalStaff: activeStaff.length,
      activeTrainers,
      linkedAccounts: linkedStaffAccounts,
    },
    attendanceTrend,
    memberGrowthTrend: [...growthMap.values()],
  };
}

export function createHandler({ docClient, getNow = () => new Date() } = {}) {
  return withHandler(async (event) => {
    const auth = getAuthContext(event);
    const gymId = getPathParam(event, 'gymId');
    const qs = event?.queryStringParameters || {};

    let days = 30;
    if (qs.days !== undefined) {
      const parsedDays = Number(qs.days);
      if (!Number.isInteger(parsedDays) || parsedDays < 7 || parsedDays > 90) {
        throw new AppError(400, ERROR_CODES.INVALID_INPUT, 'days must be an integer between 7 and 90');
      }
      days = parsedDays;
    }

    const db = docClient || getDocClient();
    const gymsTableName = getGymsTableName();
    const membersTableName = getMembersTableName();
    const attendanceTableName = getAttendanceTableName();
    const staffTableName = getStaffTableName();
    const leadsTableName = getLeadsTableName();

    await authorizeGymAccess({
      docClient: db,
      userId: auth.userId,
      gymId,
      allowedRoles: MEMBER_READ_ROLES,
    });

    const now = getNow();
    const todayIso = now.toISOString().slice(0, 10);
    const windowDays = Math.max(days, 30);
    const attendanceStartIso = addDays(todayIso, -(windowDays - 1));
    const pk = `GYM#${gymId}`;

    let memberItems;
    let planItems;
    let membershipItems;
    let attendanceItems;
    let staffItems;
    let leadItems;
    let gymSettingsRes;
    try {
      [memberItems, planItems, membershipItems, attendanceItems, staffItems, leadItems, gymSettingsRes] =
        await Promise.all([
          queryPartitionPrefix(db, membersTableName, pk, 'MEMBER#'),
          queryPartitionPrefix(db, membersTableName, pk, 'PLAN#'),
          queryPartitionPrefix(db, membersTableName, pk, 'MEMBERSHIP#'),
          queryAttendanceWindow(db, attendanceTableName, pk, attendanceStartIso, todayIso),
          queryPartitionPrefix(db, staffTableName, pk, 'STAFF#'),
          queryPartitionPrefix(db, leadsTableName, pk, 'LEAD#'),
          db
            .send(new GetCommand({ TableName: gymsTableName, Key: keys.gymSettings(gymId) }))
            .catch(() => null),
        ]);
    } catch (err) {
      throw mapDynamoError(err);
    }

    const gymCurrency =
      typeof gymSettingsRes?.Item?.currency === 'string' && gymSettingsRes.Item.currency.trim()
        ? gymSettingsRes.Item.currency.trim().toUpperCase()
        : null;

    const analytics = computeDashboardMetrics({
      memberItems,
      planItems,
      membershipItems,
      attendanceItems,
      staffItems,
      leadItems,
      gymCurrency,
      days,
      now,
    });

    return ok(
      {
        gymId,
        days,
        ...analytics,
      },
      'Dashboard analytics retrieved successfully'
    );
  });
}

export const handler = createHandler();
