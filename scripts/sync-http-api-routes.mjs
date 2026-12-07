import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SATELLITE_SERVICES = [
  'gymservice',
  'memberservice',
  'staffservice',
  'crmservice',
  'attendanceservice',
  'analyticsservice',
  'paymentservice',
];

const __dirname = dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = resolve(__dirname, '..');

function unwrapScalar(rawValue = '') {
  const withoutTag = String(rawValue)
    .trim()
    .replace(/^!(?:Sub|Ref)\s+/, '')
    .trim();
  if (
    (withoutTag.startsWith('"') && withoutTag.endsWith('"')) ||
    (withoutTag.startsWith("'") && withoutTag.endsWith("'"))
  ) {
    return withoutTag.slice(1, -1);
  }
  return withoutTag;
}

function subStage(value, stage) {
  return String(value).replace(/\$\{Stage\}/g, stage);
}

export function partitionForRegion(region = '') {
  if (region.startsWith('cn-')) return 'aws-cn';
  if (region.startsWith('us-gov-')) return 'aws-us-gov';
  return 'aws';
}

/**
 * Extract Functions, JWT Authorizers, Lambda Integrations, and HTTP API Routes
 * from a satellite service SAM/CloudFormation template.
 */
export function parseSatelliteTemplate(templateSource, stage, serviceName = 'unknown') {
  const resources = new Map();
  let inResources = false;
  let current = null;

  for (const rawLine of String(templateSource).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim() || /^\s*#/.test(line)) continue;

    if (/^\S/.test(line)) {
      inResources = line.trim() === 'Resources:';
      current = null;
      continue;
    }
    if (!inResources) continue;

    const resourceMatch = line.match(/^  ([A-Za-z0-9]+):\s*$/);
    if (resourceMatch) {
      current = { logicalId: resourceMatch[1], type: '', inProperties: false, props: {} };
      resources.set(current.logicalId, current);
      continue;
    }
    if (!current) continue;

    const typeMatch = line.match(/^    Type:\s*(.+)$/);
    if (typeMatch) {
      current.type = typeMatch[1].trim();
      current.inProperties = false;
      continue;
    }
    if (/^    Properties:\s*$/.test(line)) {
      current.inProperties = true;
      continue;
    }
    if (/^    [A-Za-z0-9]/.test(line)) {
      current.inProperties = false;
      continue;
    }

    if (current.inProperties) {
      const propMatch = line.match(/^      ([A-Za-z0-9]+):\s*(.+)$/);
      if (propMatch) {
        current.props[propMatch[1]] = propMatch[2].trim();
      }
    }
  }

  const functions = new Map();
  const authorizers = new Map();
  const integrations = new Map();

  for (const res of resources.values()) {
    if (res.type === 'AWS::Serverless::Function' && res.props.FunctionName) {
      functions.set(res.logicalId, subStage(unwrapScalar(res.props.FunctionName), stage));
    } else if (res.type === 'AWS::ApiGatewayV2::Authorizer') {
      authorizers.set(res.logicalId, {
        logicalId: res.logicalId,
        name: subStage(unwrapScalar(res.props.Name || res.logicalId), stage),
        type: unwrapScalar(res.props.AuthorizerType) || 'JWT',
      });
    } else if (res.type === 'AWS::ApiGatewayV2::Integration') {
      const uriMatch = (res.props.IntegrationUri || '').match(/\$\{([A-Za-z0-9]+)\.Arn\}/);
      if (!uriMatch) {
        throw new Error(
          `${serviceName} integration ${res.logicalId} has unsupported IntegrationUri: ${res.props.IntegrationUri}`
        );
      }
      integrations.set(res.logicalId, {
        logicalId: res.logicalId,
        functionLogicalId: uriMatch[1],
        integrationType: unwrapScalar(res.props.IntegrationType) || 'AWS_PROXY',
        payloadFormatVersion: unwrapScalar(res.props.PayloadFormatVersion) || '2.0',
      });
    }
  }

  const routes = [];
  for (const res of resources.values()) {
    if (res.type !== 'AWS::ApiGatewayV2::Route') continue;

    const routeKey = unwrapScalar(res.props.RouteKey);
    const targetMatch = (res.props.Target || '').match(/integrations\/\$\{([A-Za-z0-9]+)\}/);
    const integration = targetMatch ? integrations.get(targetMatch[1]) : null;
    const functionName = integration ? functions.get(integration.functionLogicalId) : null;
    if (!routeKey || !integration || !functionName) {
      throw new Error(`${serviceName} route ${res.logicalId} references unresolved integration or function.`);
    }

    const authorizationType = unwrapScalar(res.props.AuthorizationType) || 'NONE';
    let authorizerName = null;
    if (authorizationType === 'JWT') {
      const authLogicalId = res.props.AuthorizerId ? unwrapScalar(res.props.AuthorizerId) : '';
      const authorizer = authorizers.get(authLogicalId);
      if (!authorizer) {
        throw new Error(`${serviceName} route ${res.logicalId} references unknown authorizer ${authLogicalId}.`);
      }
      authorizerName = authorizer.name;
    }

    routes.push({
      logicalId: res.logicalId,
      routeKey,
      authorizationType,
      authorizerName,
      functionLogicalId: integration.functionLogicalId,
      functionName,
      integrationType: integration.integrationType,
      payloadFormatVersion: integration.payloadFormatVersion,
    });
  }

  return {
    serviceName,
    authorizers: [...authorizers.values()],
    routes,
  };
}

export function loadSatelliteServiceSpecs(stage, backendRoot = BACKEND_ROOT) {
  const seenRoutes = new Map();
  return SATELLITE_SERVICES.map((serviceName) => {
    const templatePath = resolve(backendRoot, 'services', serviceName, 'template.yaml');
    const spec = parseSatelliteTemplate(readFileSync(templatePath, 'utf8'), stage, serviceName);
    for (const route of spec.routes) {
      const priorService = seenRoutes.get(route.routeKey);
      if (priorService) {
        throw new Error(`Duplicate routeKey "${route.routeKey}" in ${priorService} and ${serviceName}`);
      }
      seenRoutes.set(route.routeKey, serviceName);
    }
    return spec;
  });
}

function sameAudience(actual, expected) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((item, index) => actual[index] === item)
  );
}

/**
 * Reconcile satellite microservice authorizers, integrations, and routes on the
 * shared HTTP API so OpenAPI updates on identityservice never leave 404 gaps.
 */
export function syncHttpApiRoutes({
  apiId,
  stage,
  region,
  accountId,
  userPoolId,
  userPoolClientId,
  serviceSpecs,
  awsClient,
}) {
  const partition = partitionForRegion(region);
  const expectedIssuer = `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
  const expectedAudience = [userPoolClientId];

  const existingAuthorizers = awsClient.getAuthorizers(apiId);
  const existingIntegrations = awsClient.getIntegrations(apiId);
  const existingRoutes = awsClient.getRoutes(apiId);

  const authorizersByName = new Map(existingAuthorizers.map((a) => [a.Name, a]));
  const authorizersById = new Map(existingAuthorizers.map((a) => [a.AuthorizerId, a]));
  const integrationsById = new Map(existingIntegrations.map((i) => [i.IntegrationId, i]));
  const routesByKey = new Map(existingRoutes.map((r) => [r.RouteKey, r]));

  const summary = {
    createdAuthorizers: 0,
    updatedAuthorizers: 0,
    createdIntegrations: 0,
    createdRoutes: 0,
    updatedRoutes: 0,
    skippedServices: [],
    totalDesiredRoutes: 0,
  };

  const ensureAuthorizer = (name) => {
    const current = authorizersByName.get(name);
    if (!current) {
      const created = awsClient.createAuthorizer({
        apiId,
        name,
        issuer: expectedIssuer,
        audience: expectedAudience,
      });
      authorizersByName.set(created.Name, created);
      authorizersById.set(created.AuthorizerId, created);
      summary.createdAuthorizers += 1;
      return created;
    }

    const drifted =
      current.AuthorizerType !== 'JWT' ||
      current.JwtConfiguration?.Issuer !== expectedIssuer ||
      !sameAudience(current.JwtConfiguration?.Audience, expectedAudience) ||
      !sameAudience(current.IdentitySource, ['$request.header.Authorization']);
    if (drifted) {
      const updated = awsClient.updateAuthorizer({
        apiId,
        authorizerId: current.AuthorizerId,
        issuer: expectedIssuer,
        audience: expectedAudience,
      });
      authorizersByName.set(updated.Name, updated);
      authorizersById.set(updated.AuthorizerId, updated);
      summary.updatedAuthorizers += 1;
      return updated;
    }
    return current;
  };

  const ensureIntegration = (functionName, route) => {
    const functionArn = `arn:${partition}:lambda:${region}:${accountId}:function:${functionName}`;
    const expectedUri = `arn:${partition}:apigateway:${region}:lambda:path/2015-03-31/functions/${functionArn}/invocations`;

    const existing = existingIntegrations.find(
      (i) =>
        i.IntegrationType === route.integrationType &&
        (i.PayloadFormatVersion || '2.0') === route.payloadFormatVersion &&
        (i.IntegrationUri === expectedUri || i.IntegrationUri === functionArn)
    );
    if (existing) return existing;

    const created = awsClient.createIntegration({
      apiId,
      integrationType: route.integrationType,
      integrationUri: expectedUri,
      payloadFormatVersion: route.payloadFormatVersion,
    });
    existingIntegrations.push(created);
    integrationsById.set(created.IntegrationId, created);
    summary.createdIntegrations += 1;
    return created;
  };

  for (const spec of serviceSpecs) {
    const stackName = `fitnix-${spec.serviceName}-${stage}`;
    const stackFunctions = awsClient.listStackLambdaFunctions(stackName);
    if (!stackFunctions) {
      summary.skippedServices.push(spec.serviceName);
      continue;
    }

    const ensuredAuthIds = new Map();
    for (const auth of spec.authorizers) {
      ensuredAuthIds.set(auth.name, ensureAuthorizer(auth.name).AuthorizerId);
    }

    for (const route of spec.routes) {
      summary.totalDesiredRoutes += 1;
      const physicalFunctionName = stackFunctions.get(route.functionLogicalId) || route.functionName;
      const integration = ensureIntegration(physicalFunctionName, route);
      const expectedTarget = `integrations/${integration.IntegrationId}`;
      const expectedAuthType = route.authorizationType === 'JWT' ? 'JWT' : 'NONE';
      const expectedAuthorizerId =
        expectedAuthType === 'JWT' ? ensuredAuthIds.get(route.authorizerName) : undefined;

      const existingRoute = routesByKey.get(route.routeKey);
      if (!existingRoute) {
        const created = awsClient.createRoute({
          apiId,
          routeKey: route.routeKey,
          target: expectedTarget,
          authorizationType: expectedAuthType,
          authorizerId: expectedAuthorizerId,
        });
        routesByKey.set(created.RouteKey, created);
        summary.createdRoutes += 1;
        continue;
      }

      const currentAuthType = existingRoute.AuthorizationType || 'NONE';
      const targetOk =
        existingRoute.Target === expectedTarget && integrationsById.has(integration.IntegrationId);
      const authOk =
        currentAuthType === expectedAuthType &&
        (expectedAuthType !== 'JWT' ||
          (existingRoute.AuthorizerId === expectedAuthorizerId &&
            authorizersById.has(expectedAuthorizerId)));

      if (!targetOk || !authOk) {
        const updated = awsClient.updateRoute({
          apiId,
          routeId: existingRoute.RouteId,
          target: expectedTarget,
          authorizationType: expectedAuthType,
          authorizerId: expectedAuthorizerId,
        });
        routesByKey.set(updated.RouteKey, updated);
        summary.updatedRoutes += 1;
      }
    }
  }

  return summary;
}

function runAwsJson(args, region) {
  const stdout = execFileSync('aws', [...args, '--region', region, '--output', 'json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(stdout || '{}');
}

export function createCliAwsClient({ region }) {
  return {
    getAuthorizers(apiId) {
      return runAwsJson(['apigatewayv2', 'get-authorizers', '--api-id', apiId], region).Items || [];
    },
    getIntegrations(apiId) {
      return runAwsJson(['apigatewayv2', 'get-integrations', '--api-id', apiId], region).Items || [];
    },
    getRoutes(apiId) {
      return runAwsJson(['apigatewayv2', 'get-routes', '--api-id', apiId], region).Items || [];
    },
    createAuthorizer({ apiId, name, issuer, audience }) {
      return runAwsJson(
        [
          'apigatewayv2',
          'create-authorizer',
          '--api-id',
          apiId,
          '--name',
          name,
          '--authorizer-type',
          'JWT',
          '--identity-source',
          '$request.header.Authorization',
          '--jwt-configuration',
          JSON.stringify({ Issuer: issuer, Audience: audience }),
        ],
        region
      );
    },
    updateAuthorizer({ apiId, authorizerId, issuer, audience }) {
      return runAwsJson(
        [
          'apigatewayv2',
          'update-authorizer',
          '--api-id',
          apiId,
          '--authorizer-id',
          authorizerId,
          '--authorizer-type',
          'JWT',
          '--identity-source',
          '$request.header.Authorization',
          '--jwt-configuration',
          JSON.stringify({ Issuer: issuer, Audience: audience }),
        ],
        region
      );
    },
    createIntegration({ apiId, integrationType, integrationUri, payloadFormatVersion }) {
      return runAwsJson(
        [
          'apigatewayv2',
          'create-integration',
          '--api-id',
          apiId,
          '--integration-type',
          integrationType,
          '--integration-uri',
          integrationUri,
          '--payload-format-version',
          payloadFormatVersion,
        ],
        region
      );
    },
    createRoute({ apiId, routeKey, target, authorizationType, authorizerId }) {
      const args = [
        'apigatewayv2',
        'create-route',
        '--api-id',
        apiId,
        '--route-key',
        routeKey,
        '--target',
        target,
        '--authorization-type',
        authorizationType,
      ];
      if (authorizationType === 'JWT' && authorizerId) {
        args.push('--authorizer-id', authorizerId);
      }
      return runAwsJson(args, region);
    },
    updateRoute({ apiId, routeId, target, authorizationType, authorizerId }) {
      const args = [
        'apigatewayv2',
        'update-route',
        '--api-id',
        apiId,
        '--route-id',
        routeId,
        '--target',
        target,
        '--authorization-type',
        authorizationType,
      ];
      if (authorizationType === 'JWT' && authorizerId) {
        args.push('--authorizer-id', authorizerId);
      }
      return runAwsJson(args, region);
    },
    listStackLambdaFunctions(stackName) {
      try {
        const res = runAwsJson(['cloudformation', 'list-stack-resources', '--stack-name', stackName], region);
        const map = new Map();
        for (const item of res.StackResourceSummaries || []) {
          if (item.ResourceType === 'AWS::Lambda::Function' && item.LogicalResourceId && item.PhysicalResourceId) {
            map.set(item.LogicalResourceId, item.PhysicalResourceId);
          }
        }
        return map;
      } catch (err) {
        const stderr = String(err?.stderr || err?.message || '');
        if (/does not exist/i.test(stderr)) {
          return null;
        }
        throw err;
      }
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const apiId = process.env.HTTP_API_ID;
  const stage = process.env.DEPLOY_STAGE;
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  const userPoolId = process.env.USER_POOL_ID;
  const userPoolClientId = process.env.USER_POOL_CLIENT_ID;

  if (!apiId || !stage || !region || !userPoolId || !userPoolClientId) {
    throw new Error('Missing required env vars: HTTP_API_ID, DEPLOY_STAGE, AWS_REGION, USER_POOL_ID, USER_POOL_CLIENT_ID');
  }

  const accountId =
    process.env.AWS_ACCOUNT_ID ||
    execFileSync('aws', ['sts', 'get-caller-identity', '--region', region, '--query', 'Account', '--output', 'text'], {
      encoding: 'utf8',
    }).trim();

  const summary = syncHttpApiRoutes({
    apiId,
    stage,
    region,
    accountId,
    userPoolId,
    userPoolClientId,
    serviceSpecs: loadSatelliteServiceSpecs(stage),
    awsClient: createCliAwsClient({ region }),
  });

  console.log('HTTP API route sync summary:', JSON.stringify(summary));
}
