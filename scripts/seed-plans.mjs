import { getDocClient, getPlansTableName } from '../services/_shared/database/dynamo.mjs';
import { seedMissingPlans } from '../services/_shared/utils/billing.mjs';

const plansTableName = process.env.PLANS_TABLE || getPlansTableName();
const seeded = await seedMissingPlans({
  docClient: getDocClient(),
  plansTableName,
});

console.log(
  `Plans seed completed for ${plansTableName}: inserted ${seeded.length} missing plan(s).`
);
