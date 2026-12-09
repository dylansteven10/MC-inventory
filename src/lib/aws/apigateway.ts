import {
  APIGatewayClient,
  GetRestApisCommand,
  GetResourcesCommand,
  GetStagesCommand,
  GetUsagePlansCommand,
  GetApiKeysCommand,
} from "@aws-sdk/client-api-gateway";

import { formatAwsTags } from "./tags";

import type { AWSAccount } from "./accounts";

export async function getAWSAPIGatewayInventory(account: AWSAccount) {
  try {
    const credentials = {
      accessKeyId: account.accessKeyId,
      secretAccessKey: account.secretAccessKey,
    };

    const client = new APIGatewayClient({
      region: account.region,
      credentials,
    });

    const inventory: any[] = [];

    // Get usage plans (paginado con position; una sola vez por cuenta —
    // antes se pedía dentro del loop de cada API)
    const usagePlans: any[] = [];
    let plansPosition: string | undefined;
    do {
      const usagePlansData = await client.send(new GetUsagePlansCommand({ position: plansPosition }));
      usagePlans.push(...(usagePlansData.items || []));
      plansPosition = usagePlansData.position;
    } while (plansPosition);

    // Get REST APIs (paginado con position: hasta 500 por página)
    const restApis: any[] = [];
    let apisPosition: string | undefined;
    do {
      const restApisData = await client.send(new GetRestApisCommand({ position: apisPosition }));
      restApis.push(...(restApisData.items || []));
      apisPosition = restApisData.position;
    } while (apisPosition);

    for (const api of restApis) {
      try {
        // Get stages
        const stagesData = await client.send(
          new GetStagesCommand({
            restApiId: api.id,
          }),
        );

        // Get resources (paginado con position)
        const apiResources: any[] = [];
        let resPosition: string | undefined;
        do {
          const resourcesData = await client.send(
            new GetResourcesCommand({
              restApiId: api.id,
              position: resPosition,
            }),
          );
          apiResources.push(...(resourcesData.items || []));
          resPosition = resourcesData.position;
        } while (resPosition);

        inventory.push({
          uniqueKey: `AWS-${account.id}-APIGATEWAY-${api.id}`,
          provider: "AWS",
          accountName: account.name,
          accountId: account.id,
          service: "API Gateway",
          name: api.name || "N/A",
          id: api.id || "N/A",
          host: api.endpointConfiguration?.types?.[0] || "N/A",
          status: "AVAILABLE",
          operatingSystem: api.apiKeySource || "N/A",
          platform: api.endpointConfiguration?.types?.join(", ") || "N/A",
          architecture: api.version || "N/A",
          instanceType: api.binaryMediaTypes?.length?.toString() || "N/A",
          availabilityZone: account.region,
          tags: formatAwsTags(api.tags),
          raw: {
            arn: api.id,
            description: api.description,
            createdDate: api.createdDate,
            version: api.version,
            binaryMediaTypes: api.binaryMediaTypes,
            minimumCompressionSize: api.minimumCompressionSize,
            endpointConfiguration: api.endpointConfiguration,
            policy: api.policy,
            stages: stagesData.item?.map((s: any) => ({
            stageName: s.stageName,
              deploymentId: s.deploymentId,
              description: s.description,
            })),
            resources: {
              total: apiResources.length || 0,
              items: apiResources.map((r) => ({
                id: r.id,
                path: r.path,
                methods: Object.keys(r.resourceMethods || {}),
              })),
            },
            usagePlans: usagePlans.length || 0,
          },
        });
      } catch (err) {
        console.error(`API Gateway error for ${api.id}:`, err);
      }
    }

    // Get API Keys (paginado con position)
    try {
      const apiKeys: any[] = [];
      let keysPosition: string | undefined;
      do {
        const apiKeysData = await client.send(new GetApiKeysCommand({ position: keysPosition }));
        apiKeys.push(...(apiKeysData.items || []));
        keysPosition = apiKeysData.position;
      } while (keysPosition);

      for (const key of apiKeys) {
        const keyDetails = key as any;
        inventory.push({
          uniqueKey: `AWS-${account.id}-APIGATEWAY-KEY-${key.id}`,
          provider: "AWS",
          accountName: account.name,
          accountId: account.id,
          service: "API Gateway",
          name: key.name || "N/A",
          id: key.id || "N/A",
          host: keyDetails.apiId || "N/A",
          status: key.enabled ? "Enabled" : "Disabled",
          operatingSystem: keyDetails.stageKey?.[0] || keyDetails.stageKeys?.[0] || "N/A",
          platform: "API Key",
          architecture: "N/A",
          instanceType: keyDetails.usagePlanKeys?.length?.toString() || "N/A",
          availabilityZone: account.region,
          tags: {},
          raw: {
            description: key.description,
            createdDate: key.createdDate,
            lastUpdated: key.lastUpdatedDate,
            stageKeys: keyDetails.stageKey || keyDetails.stageKeys,
            usagePlanKeys: keyDetails.usagePlanKeys,
          },
        });
      }
    } catch (err) {
      console.error("API Gateway Keys error:", err);
    }

    return inventory;
  } catch (error: any) {
    console.error("AWS API Gateway ERROR:", error?.message || error);
    return [];
  }
}
