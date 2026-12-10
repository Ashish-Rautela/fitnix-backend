/**
 * Health check Lambda handler for API Gateway HTTP API (v2).
 * @param {import('aws-lambda').APIGatewayProxyEventV2} event
 */
export const handler = async (event) => ({
  statusCode: 200,
  headers: {
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    status: 'ok',
    service: 'deadlift-backend',
    stage: process.env.STAGE || 'prod',
    timestamp: new Date().toISOString(),
    requestId: event?.requestContext?.requestId ?? null,
  }),
});
