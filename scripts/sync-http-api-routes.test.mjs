import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SATELLITE_SERVICES,
  loadSatelliteServiceSpecs,
  partitionForRegion,
  syncHttpApiRoutes,
} from './sync-http-api-routes.mjs';

test('loadSatelliteServiceSpecs parses all 6 satellite SAM templates cleanly', () => {
  const specs = loadSatelliteServiceSpecs('dev');
  assert.deepEqual(
    specs.map((s) => s.serviceName),
    SATELLITE_SERVICES
  );

  const routesByKey = new Map();
  for (const spec of specs) {
    assert.ok(spec.authorizers.length >= 1, `${spec.serviceName} should declare JWT authorizer`);
    assert.ok(spec.routes.length >= 1, `${spec.serviceName} should declare routes`);
    for (const route of spec.routes) {
      routesByKey.set(route.routeKey, route);
    }
  }

  assert.equal(routesByKey.get('GET /gyms/{gymId}')?.authorizationType, 'JWT');
  assert.equal(routesByKey.get('GET /gyms/{gymId}/members')?.authorizationType, 'JWT');
  assert.equal(routesByKey.get('POST /gyms/{gymId}/members/import')?.authorizationType, 'JWT');
  assert.equal(
    routesByKey.get('POST /gyms/{gymId}/members/import')?.authorizerName,
    'fitnix-memberservice-dev-jwt-v2'
  );
  assert.equal(routesByKey.get('POST /member/auth/login')?.authorizationType, 'NONE');
  assert.equal(routesByKey.get('GET /member/me')?.authorizationType, 'NONE');
  assert.equal(routesByKey.get('POST /gyms/{gymId}/staff/import')?.authorizationType, 'JWT');
  assert.equal(
    routesByKey.get('POST /gyms/{gymId}/staff/import')?.authorizerName,
    'fitnix-staffservice-dev-jwt-v2'
  );
  assert.equal(routesByKey.get('GET /staff/invites')?.authorizationType, 'JWT');
  assert.equal(routesByKey.get('GET /gyms/{gymId}/leads')?.authorizationType, 'JWT');
  assert.equal(routesByKey.get('GET /gyms/{gymId}/attendance')?.authorizationType, 'JWT');
  assert.equal(routesByKey.get('GET /attendance/qr/verify')?.authorizationType, 'NONE');
  assert.equal(routesByKey.get('GET /gyms/{gymId}/analytics/dashboard')?.authorizationType, 'JWT');
  assert.equal(routesByKey.get('GET /billing/plans')?.authorizationType, 'NONE');
  assert.equal(routesByKey.get('GET /gyms/{gymId}/billing')?.authorizationType, 'JWT');
  assert.equal(routesByKey.get('POST /gyms/{gymId}/billing/checkout')?.authorizationType, 'JWT');
  assert.equal(routesByKey.get('POST /webhooks/razorpay')?.authorizationType, 'NONE');
  assert.equal(routesByKey.get('GET /gyms/{gymId}/member-payments')?.authorizationType, 'JWT');
});

function createMockAwsClient(initialState = {}) {
  let seq = 1;
  const authorizers = structuredClone(initialState.authorizers || []);
  const integrations = structuredClone(initialState.integrations || []);
  const routes = structuredClone(initialState.routes || []);
  const calls = [];
  const stacks = initialState.stacks || null;

  return {
    calls,
    authorizers,
    integrations,
    routes,
    getAuthorizers() {
      return structuredClone(authorizers);
    },
    getIntegrations() {
      return structuredClone(integrations);
    },
    getRoutes() {
      return structuredClone(routes);
    },
    listStackLambdaFunctions(stackName) {
      if (stacks && !stacks.has(stackName)) return null;
      return (stacks && stacks.get(stackName)) || new Map();
    },
    createAuthorizer({ name, issuer, audience }) {
      const created = {
        AuthorizerId: `auth-${seq++}`,
        Name: name,
        AuthorizerType: 'JWT',
        IdentitySource: ['$request.header.Authorization'],
        JwtConfiguration: { Issuer: issuer, Audience: [...audience] },
      };
      authorizers.push(created);
      calls.push({ op: 'createAuthorizer', name });
      return structuredClone(created);
    },
    updateAuthorizer({ authorizerId, issuer, audience }) {
      const existing = authorizers.find((a) => a.AuthorizerId === authorizerId);
      existing.AuthorizerType = 'JWT';
      existing.IdentitySource = ['$request.header.Authorization'];
      existing.JwtConfiguration = { Issuer: issuer, Audience: [...audience] };
      calls.push({ op: 'updateAuthorizer', authorizerId });
      return structuredClone(existing);
    },
    createIntegration({ integrationType, integrationUri, payloadFormatVersion }) {
      const created = {
        IntegrationId: `int-${seq++}`,
        IntegrationType: integrationType,
        IntegrationUri: integrationUri,
        PayloadFormatVersion: payloadFormatVersion,
      };
      integrations.push(created);
      calls.push({ op: 'createIntegration', integrationUri });
      return structuredClone(created);
    },
    createRoute({ routeKey, target, authorizationType, authorizerId }) {
      const created = {
        RouteId: `route-${seq++}`,
        RouteKey: routeKey,
        Target: target,
        AuthorizationType: authorizationType,
        ...(authorizerId ? { AuthorizerId: authorizerId } : {}),
      };
      routes.push(created);
      calls.push({ op: 'createRoute', routeKey, authorizationType });
      return structuredClone(created);
    },
    updateRoute({ routeId, target, authorizationType, authorizerId }) {
      const existing = routes.find((r) => r.RouteId === routeId);
      existing.Target = target;
      existing.AuthorizationType = authorizationType;
      if (authorizerId) existing.AuthorizerId = authorizerId;
      else delete existing.AuthorizerId;
      calls.push({ op: 'updateRoute', routeId, routeKey: existing.RouteKey });
      return structuredClone(existing);
    },
  };
}

test('syncHttpApiRoutes restores wiped cross-stack routes and is idempotent on repeat run', () => {
  const serviceSpecs = loadSatelliteServiceSpecs('dev');
  const mockAws = createMockAwsClient({
    routes: [
      { RouteId: 'id-1', RouteKey: 'GET /health', AuthorizationType: 'NONE', Target: 'integrations/id-int-1' },
      { RouteId: 'id-2', RouteKey: 'GET /auth/me', AuthorizationType: 'JWT', Target: 'integrations/id-int-2' },
    ],
  });

  const firstSummary = syncHttpApiRoutes({
    apiId: 'wrmbify3dc',
    stage: 'dev',
    region: 'ap-south-1',
    accountId: '123456789012',
    userPoolId: 'ap-south-1_POOL',
    userPoolClientId: 'client-123',
    serviceSpecs,
    awsClient: mockAws,
  });

  const expectedAuthorizers = new Set(
    serviceSpecs.flatMap((s) => s.authorizers.map((a) => a.name))
  ).size;
  assert.equal(firstSummary.createdAuthorizers, expectedAuthorizers);
  assert.equal(firstSummary.createdRoutes, firstSummary.totalDesiredRoutes);
  assert.equal(firstSummary.updatedRoutes, 0);

  // Verify shared integrations are reused across routes (e.g., GET/POST /gyms/{gymId}/attendance/qr)
  const getQrRoute = mockAws.routes.find((r) => r.RouteKey === 'GET /gyms/{gymId}/attendance/qr');
  const postQrRoute = mockAws.routes.find((r) => r.RouteKey === 'POST /gyms/{gymId}/attendance/qr');
  assert.ok(getQrRoute && postQrRoute);
  assert.equal(getQrRoute.Target, postQrRoute.Target);

  // Verify public member route stays NONE while staff/dashboard stays JWT
  const memberLogin = mockAws.routes.find((r) => r.RouteKey === 'POST /member/auth/login');
  const dashboard = mockAws.routes.find((r) => r.RouteKey === 'GET /gyms/{gymId}/analytics/dashboard');
  assert.equal(memberLogin?.AuthorizationType, 'NONE');
  assert.equal(memberLogin?.AuthorizerId, undefined);
  assert.equal(dashboard?.AuthorizationType, 'JWT');
  assert.ok(dashboard?.AuthorizerId);

  // Second run must perform zero mutations
  mockAws.calls.length = 0;
  const secondSummary = syncHttpApiRoutes({
    apiId: 'wrmbify3dc',
    stage: 'dev',
    region: 'ap-south-1',
    accountId: '123456789012',
    userPoolId: 'ap-south-1_POOL',
    userPoolClientId: 'client-123',
    serviceSpecs,
    awsClient: mockAws,
  });

  assert.equal(mockAws.calls.length, 0);
  assert.equal(secondSummary.createdRoutes, 0);
  assert.equal(secondSummary.updatedRoutes, 0);
});

test('syncHttpApiRoutes heals stale target/authorizer drift and skips undeployed stacks', () => {
  const analyticsSpec = loadSatelliteServiceSpecs('dev').filter((s) => s.serviceName === 'analyticsservice');
  const stacks = new Map([
    [
      'fitnix-analyticsservice-dev',
      new Map([['GetDashboardAnalyticsFunction', 'fitnix-analytics-dev-customPhysicalName']]),
    ],
  ]);

  const mockAws = createMockAwsClient({
    stacks,
    authorizers: [
      {
        AuthorizerId: 'auth-existing',
        Name: 'fitnix-analyticsservice-dev-jwt',
        AuthorizerType: 'JWT',
        IdentitySource: ['$request.header.Authorization'],
        JwtConfiguration: {
          Issuer: 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_POOL',
          Audience: ['stale-client'],
        },
      },
    ],
    routes: [
      {
        RouteId: 'route-stale',
        RouteKey: 'GET /gyms/{gymId}/analytics/dashboard',
        AuthorizationType: 'JWT',
        AuthorizerId: 'auth-existing',
        Target: 'integrations/deleted-integration-id',
      },
    ],
  });

  const missingSpec = [
    ...analyticsSpec,
    ...loadSatelliteServiceSpecs('dev').filter((s) => s.serviceName === 'gymservice'),
  ];

  const summary = syncHttpApiRoutes({
    apiId: 'wrmbify3dc',
    stage: 'dev',
    region: 'ap-south-1',
    accountId: '123456789012',
    userPoolId: 'ap-south-1_POOL',
    userPoolClientId: 'new-client',
    serviceSpecs: missingSpec,
    awsClient: mockAws,
  });

  assert.equal(summary.updatedAuthorizers, 1);
  assert.equal(summary.createdIntegrations, 1);
  assert.equal(summary.updatedRoutes, 1);
  assert.deepEqual(summary.skippedServices, ['gymservice']);
  assert.ok(
    mockAws.integrations[0].IntegrationUri.endsWith(
      ':function:fitnix-analytics-dev-customPhysicalName/invocations'
    )
  );
  assert.equal(mockAws.routes[0].Target, `integrations/${mockAws.integrations[0].IntegrationId}`);
  assert.equal(partitionForRegion('cn-north-1'), 'aws-cn');
});
